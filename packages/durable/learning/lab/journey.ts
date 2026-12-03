// 一条消息的完整旅程：从飞书 webhook 进来，到 Bot 回复、设提醒、提醒送达，中间被 kill -9 五次。
//
// 在 packages/durable 目录下运行：
//   node --conditions=source --experimental-strip-types --no-warnings learning/lab/journey.ts
//   加 --no-pause 可以一口气跑完，不用每步按回车
//
// 结构：本文件既是「导演」（父进程），也是「Bot 服务」（子进程）。
// 导演依次启动 6 个 Bot 进程，每个进程跑到预定位置就被 kill -9（第 6 个正常退出）。
// 每个进程死后，导演直接用 SQL 打开数据库文件，打印磁盘上现在真正有什么。
//
// 不需要 API key：模型是 faux（假模型），它看最后一条消息决定下一步做什么，所以重启多少次行为都一样。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { num, obj, str } from "@earendil-works/pi-schema";
import {
	createRegistry,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	Harness,
	type SubmissionId,
	type TaskId,
} from "../../src/index.ts";
import { openNodeSqliteStorage } from "../../src/storage/sqlite/node.ts";
import { clock, dumpDatabase, entryText, log, watchStorage } from "./show.ts";

const context = BACKGROUND_CONTEXT;
const dir = join(tmpdir(), "pi-durable-journey");
const dbPath = join(dir, "bot.sqlite");
const feishuPath = join(dir, "feishu.json"); // 模拟的飞书：用户在群里看到的消息
const notesPath = join(dir, "notes.json"); // 导演的笔记：进程之间传递提醒任务 ID

// 用户在飞书群里发的那条消息。message_id 是飞书给的，重发时不变。
const WEBHOOK = { message_id: "om_7f3a9c", chat_id: "oc_team", text: "@Sider Bot 明天上海会下雨吗？要是下雨，下午提醒我带伞" };
const REMIND_AFTER_SECONDS = 8; // 演示里把「下午」缩短成 8 秒后

// ═══════════════════════ 模拟的飞书 ═══════════════════════

type Feishu = { sent: { uuid: string; text: string; at: string }[] };
const readFeishu = (): Feishu => (existsSync(feishuPath) ? JSON.parse(readFileSync(feishuPath, "utf8")) : { sent: [] });
/** 飞书发消息接口：支持 uuid 去重，同一个 uuid 只发一次。 */
function feishuSend(text: string, uuid: string) {
	const feishu = readFeishu();
	if (feishu.sent.some((message) => message.uuid === uuid)) {
		console.log(`   📵 飞书：uuid=${uuid} 已经发过了，这次请求被忽略（用户不会看到重复消息）`);
		return;
	}
	feishu.sent.push({ uuid, text, at: clock(Date.now()) });
	writeFileSync(feishuPath, JSON.stringify(feishu, null, 2));
	console.log(`   📤 飞书：群里出现一条 Bot 消息「${text}」`);
}
const notes = (): Record<string, any> => (existsSync(notesPath) ? JSON.parse(readFileSync(notesPath, "utf8")) : {});
const saveNotes = (value: Record<string, any>) => writeFileSync(notesPath, JSON.stringify({ ...notes(), ...value }));

// ═══════════════════════ Bot：一个文档、一个任务、两个工具 ═══════════════════════

const CRASH = process.env.CRASH ?? "";
const P = `[进程 ${process.pid}]`;
const say = (text: string) => console.log(`   ${P} ${text}`);
function crashIf(point: string, where: string) {
	if (CRASH !== point) return;
	console.log(`\n   💀 ${P} 在「${where}」被 kill -9。不 close、不清理，内存里的一切都没了。`);
	process.kill(process.pid, "SIGKILL");
}

/** 待投递的回复：哪些 submission 的回答还没发到飞书。和用户消息在同一个 commit 里写入。 */
const Outbound = defineDoc<{ pending: { submission: number; chatId: string }[] }>({
	checkpointWhen: () => false,
	kind: "bot.outbound",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ pending: [] }),
});

/** 提醒任务：phase wait 睡到时间；phase deliver 发飞书、标记完成。 */
const Reminder = defineTask<{ text: string; at: number; chatId: string }, { phase: "wait" } | { phase: "deliver" }, null>({
	name: "bot.reminder",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: (task, runtime, ctx) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, ctx),
		deliver: async (task, runtime, ctx) => {
			const late = Date.now() - task.input.at;
			say(`⏰ 提醒任务 #${task.id} 醒了：原定 ${clock(task.input.at)}，现在 ${clock(Date.now())}（${late < 1000 ? `晚了 ${late} ms` : `晚了 ${(late / 1000).toFixed(1)} 秒，停机期间错过的提醒在重启后补发`}）`);
			feishuSend(`🔔 ${task.input.text}`, `reminder-${task.id}`); // 任务 ID 当去重键：重跑多少次都一样
			crashIf("after-reminder-sent", "提醒已经发到飞书，但「已完成」还没写进数据库");
			await runtime.commit(async (tx) => {
				await tx.appendEntry(task.conversationId, { kind: "bot.reminder-sent", data: task.input.text });
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, ctx);
		},
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

const getWeather = defineTool({
	name: "get_weather",
	description: "Weather forecast",
	parameters: obj({ city: str(), date: str() }),
	// 查天气是只读的，重复调用没有副作用，所以声明 safe：崩溃后可以重跑。
	// 不声明的话（默认 unsafe），崩溃后不会重跑，模型会收到一个 interrupted 错误结果。
	replay: "safe",
	execute: async (args) => {
		say(`🌐 get_weather 开始请求天气 API（${args.city} ${args.date}），要 1 秒……`);
		crashIf("during-weather", "天气 API 请求发出去了、还没返回");
		await new Promise((resolve) => setTimeout(resolve, 1000));
		say(`🌐 天气 API 返回：小雨 18–22°C`);
		return { output: [{ type: "text", text: "light rain, 18-22°C" }] };
	},
});

const setReminder = defineTool({
	name: "set_reminder",
	description: "Remind the user later",
	parameters: obj({ text: str(), seconds: num() }),
	execute: async (args, api, ctx) => {
		const at = Math.ceil((Date.now() + args.seconds * 1000) / 1000) * 1000; // 取整到秒，好看一点
		const id = await api.commit(
			(tx) => tx.createTask(Reminder, { text: args.text, at, chatId: WEBHOOK.chat_id }, { ownership: { kind: "conversation" } }),
			ctx,
		);
		saveNotes({ reminderId: id });
		say(`⏲️  set_reminder 创建了提醒任务 #${id}，${clock(at)} 触发`);
		return { output: [{ type: "text", text: `reminder at ${clock(at).slice(0, 8)}` }] };
	},
});

// 假模型：看对话的最后一条消息决定下一步。真实模型也是这样：每次都根据完整的对话记录重新决定。
const faux = fauxProvider();
const decide = (transcript: { messages: any[] }) => {
	const last = transcript.messages.at(-1);
	if (last?.role === "toolResult" && last.toolName === "get_weather")
		return fauxAssistantMessage(fauxToolCall("set_reminder", { text: "记得带伞 ☂️", seconds: REMIND_AFTER_SECONDS }), { stopReason: "toolUse" });
	if (last?.role === "toolResult" && last.toolName === "set_reminder") {
		const time = String(last.content?.[0]?.text ?? "").replace("reminder at ", "");
		return fauxAssistantMessage(`明天上海有小雨，18–22°C。我会在 ${time} 提醒你带伞。`);
	}
	return fauxAssistantMessage(fauxToolCall("get_weather", { city: "上海", date: "明天" }), { stopReason: "toolUse" });
};
faux.setResponses(Array.from({ length: 20 }, () => (transcript: any) => {
	say(`🧠 调用模型（模型只看对话记录，最后一条是 ${transcript.messages.at(-1)?.role}）`);
	return decide(transcript);
}));
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
registry.install(defineExtension({ name: "bot", tools: [getWeather, setReminder], tasks: [Reminder] }));

// ═══════════════════════ Bot 的两个入口：收 webhook、投递回复 ═══════════════════════

/** 飞书推来一条消息。用户消息、submission、生成任务、「待投递」记录在同一个 commit 里写入。 */
async function onWebhook(harness: Harness) {
	say(`📥 收到飞书 webhook：message_id=${WEBHOOK.message_id}「${WEBHOOK.text}」`);
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	const id = await harness.commit(async (tx) => {
		const id = await root.admit(tx, { type: "input", content: WEBHOOK.text, requestId: WEBHOOK.message_id });
		const outbound = await tx.doc(Outbound, root.id);
		if (!outbound.pending.some((item) => item.submission === id)) outbound.pending.push({ submission: id, chatId: WEBHOOK.chat_id });
		return id;
	}, context);
	say(`📥 submission #${id} 已经在数据库里了`);
	crashIf("before-ack", "消息已入库、还没给飞书回 200");
	say(`📥 给飞书回 HTTP 200。飞书从此不会再重发这条消息`);
}

/** 把已经回答、但还没发到飞书的回复发出去。每次启动都跑一遍，所以崩溃后会补发。 */
async function deliverReplies(harness: Harness) {
	const root = await harness.root(context);
	const outbound = await harness.snapshot(Outbound, root.id, context);
	for (const item of outbound?.pending ?? []) {
		say(`📮 待投递列表里有 submission #${item.submission}，等它的回答`);
		const submission = await harness.submission(item.submission as SubmissionId, context);
		const settled = await submission!.wait(context);
		if (settled.status !== "done" || settled.type !== "input") continue;
		const page = await root.entries({}, 50, undefined, context);
		const answer = page.items.find((entry) => entry.id === settled.answer);
		feishuSend(entryText(answer), `reply-${item.submission}`); // submission ID 当去重键
		crashIf("after-reply-sent", "回复已经发到飞书，但还没从「待投递」里划掉");
		await harness.commit(async (tx) => {
			const draft = await tx.doc(Outbound, root.id);
			draft.pending = draft.pending.filter((pending) => pending.submission !== item.submission);
		}, context);
		say(`📮 已从待投递列表划掉 #${item.submission}`);
	}
}

async function bot() {
	const step = process.env.STEP!;
	console.log(`\n   ▶️  ${P} 启动，打开 ${dbPath}`);
	const harness = await Harness.open(watchStorage(await openNodeSqliteStorage(dbPath), "      "), { models, registry }, context);
	say(`Harness.open() 完成，调用 resume()：数据库里没做完的任务，从它们的 checkpoint 接着跑`);
	harness.resume();
	if (step === "1" || step === "2") await onWebhook(harness);
	if (step === "2") await new Promise(() => {}); // 等着被 get_weather 里的 kill 打断
	if (step === "3" || step === "4") await deliverReplies(harness);
	if (step === "4") {
		say(`😴 现在没有任何任务在跑。提醒任务在数据库里睡着，这个进程什么都不用做`);
		await new Promise((resolve) => setTimeout(resolve, 2000));
		crashIf("during-sleep", "提醒还没到点，进程却因为发版被杀");
	}
	if (step === "5" || step === "6") await harness.waitForTask(notes().reminderId as TaskId, context);
	await harness.close(context);
	say(`正常关闭`);
}

// ═══════════════════════ 导演：依次启动 6 个 Bot 进程 ═══════════════════════

const ACTS: { title: string; story: string[]; crash: string; review: string[] }[] = [
	{
		title: "第 1 幕：消息到达，入库后立刻崩溃",
		story: ["飞书把用户消息推给 Bot。Bot 在一个 commit 里把消息写进数据库，然后……还没来得及回 200 就被杀了。"],
		crash: "before-ack",
		review: [
			"一次 commit 写了 5 样东西：用户消息（entries）、submission（placed）、pi.generation 任务（pending）、pi.live、bot.outbound。它们在同一个 SQLite 事务里，不存在「消息记了、任务没建」的情况。",
			"模型一次都没调用过，但消息已经安全了。磁盘上的 pi.generation 是 pending：下一个进程会接着跑它。",
			"飞书没收到 200，过一会儿会重发同一条 webhook。",
		],
	},
	{
		title: "第 2 幕：飞书重发 webhook；查天气时又崩溃",
		story: ["新进程启动。飞书重发了同一条消息（message_id 不变）。之后模型决定查天气，天气 API 请求发出去后，进程又被杀了。"],
		crash: "during-weather",
		review: [
			"重发的 webhook 没有产生任何写入：admit 按 requestId 认出了同一个 submission，「待投递」里也已经有它。数据库里仍然只有一个 submission。",
			"webhook 前后出现的「#9 pi.generation → running」不是 webhook 写的，是 resume() 开始跑上一个进程留下的 pending 任务。它上次还没开始跑，所以不需要「恢复」，直接开始。",
			"pi.generation 让模型回答，模型要调用 get_weather：generation 变成 waiting（等工具），同一个 commit 创建了 pi.tool 任务。",
			"pi.tool 的 checkpoint 停在 execute，带着参数。进程死时它是 running。下一个进程打开时会把它当作「被崩溃打断」。",
		],
	},
	{
		title: "第 3 幕：重启后工具重跑、模型回答、设提醒；回复发出后崩溃",
		story: ["新进程什么都没收到，只是打开数据库、resume()。看它自己把活干完，然后在发出回复、还没记账时被杀。"],
		crash: "after-reply-sent",
		review: [
			"打开数据库后的第一个写入：把上次死在 running 的任务改回 pending，并记 restarts=1。这就是「恢复」。",
			"get_weather 声明了 replay: \"safe\"，所以从 execute 重新跑了一遍。没声明的工具不会重跑，模型会收到 interrupted 错误。",
			"模型看到「小雨」，调用 set_reminder；提醒任务进入 sleeping，「睡到几点」写进了 tasks 表。之后模型给出最终回答，submission 变成 done。",
			"回复发到了飞书，但 bot.outbound 里还留着这条：磁盘上记录的是「还没投递」。",
		],
	},
	{
		title: "第 4 幕：补发回复；提醒还没到点时进程被杀",
		story: ["新进程启动，发现「待投递」里有一条，于是再发一次。然后无事可做，等着，直到被发版杀掉。"],
		crash: "during-sleep",
		review: [
			"补发用的是同一个 uuid（reply-<submission ID>），飞书认出是重复的，用户只看到一条回复。",
			"这是我们自己写的「投递」逻辑，durable 不管消息怎么发到飞书。它只保证：回答在数据库里，「待投递」也在数据库里。",
			"进程被杀时什么都没在跑。提醒任务在 tasks 表里是 sleeping，until 是触发时间。没有内存定时器，也就没有东西会丢。",
		],
	},
	{
		title: "第 5 幕：提醒到点，发出后崩溃",
		story: ["新进程启动。提醒到点了，它把提醒发到飞书，然后在记下「已完成」之前被杀。"],
		crash: "after-reminder-sent",
		review: [
			"提醒照原定时间醒来。如果你在上一步按回车前停了很久，它会「晚了 N 秒」：停机期间到点的提醒，重启后立刻补发。",
			"飞书已经发了，但磁盘上提醒任务还是 running、checkpoint 停在 deliver。phase 没做完，下一个进程会从 deliver 开头重跑。",
		],
	},
	{
		title: "第 6 幕：最后一次重启，一切收尾",
		story: ["新进程启动，提醒任务从 deliver 开头重跑。这次没有人杀它。"],
		crash: "",
		review: [
			"deliver 重跑，又调了一次飞书，但用的是同一个 uuid（reminder-<任务 ID>），被去重。用户只看到一条提醒。",
			"所有任务都是 terminal，bot.outbound 是空的。中间死了 5 次，用户看到的是：1 条回复、1 条提醒，不多不少。",
		],
	},
];

async function director() {
	const pause = !process.argv.includes("--no-pause") && process.stdin.isTTY;
	const wait = async () => {
		if (!pause) return;
		const rl = createInterface({ input: process.stdin, output: process.stdout });
		await rl.question("\n   ⏎ 按回车继续……");
		rl.close();
	};
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });

	console.log(`\n用户在飞书群里发了一句：「${WEBHOOK.text}」`);
	console.log(`接下来 6 个 Bot 进程接力处理它，前 5 个都会被 kill -9。`);
	console.log(`\n怎么看：💾 是一次 commit，下面缩进的每行是一条写入，[方括号] 是它进的 SQLite 表。`);
	console.log(`        ✅ 是存储确认写进去了。📦 是进程死后，直接用 SQL 读出来的数据库内容。`);
	await wait();

	for (const [index, act] of ACTS.entries()) {
		console.log(`\n${"═".repeat(78)}\n  ${act.title}\n${"═".repeat(78)}`);
		for (const line of act.story) console.log(`  ${line}`);
		const result = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), "--bot"], {
			stdio: "inherit",
			env: { ...process.env, STEP: String(index + 1), CRASH: act.crash },
		});
		const ended = result.signal === "SIGKILL" ? "被 kill -9" : `退出码 ${result.status}`;
		dumpDatabase(dbPath, `进程${ended}了，磁盘上有什么`);
		console.log(`\n   📌 回看：`);
		for (const line of act.review) console.log(`      • ${line}`);
		await wait();
	}

	console.log(`\n${"═".repeat(78)}\n  结局：用户在飞书群里看到的\n${"═".repeat(78)}`);
	for (const message of readFeishu().sent) console.log(`   ${message.at}  Sider Bot：${message.text}`);
	console.log(`\n   数据库文件留在 ${dbPath}，可以用 sqlite3 打开自己查。`);
}

if (process.argv.includes("--bot")) await bot();
else await director();
