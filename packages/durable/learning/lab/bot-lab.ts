// Sider Bot 实验室：用一个迷你聊天机器人，把 pi-durable 每一步写进数据库的东西全部打印出来。
//
// 在 packages/durable 目录下运行：
//   node --conditions=source --experimental-strip-types --no-warnings learning/lab/bot-lab.ts <场景号>
//
//   1  一条消息的一生          submit 之后，数据库里依次写了什么
//   2  平台重发了同一条消息     requestId 去重
//   3  写到一半出错了          commit 的原子性和回滚              （不变量 1、8 前半）
//   4  Bot 的记忆              document 可以改、entry 不能改、draft 会作废（不变量 5、6）
//   5  提醒 + 进程被杀          sleep 存在数据库里，重启后照常触发    （不变量 3）
//   6  提醒发了两次？          副作用写在哪里：naive vs 幂等键       （不变量 4）
//   7  磁盘坏了               存储故障让整个 Session 报废          （不变量 8 后半）
//
// 不需要 API key：用 pi-ai 的 faux（假）模型，提前写好它要回答什么。
// 运行时看到的每一行 💾，都是真正交给存储（Storage）的一条写入，没有经过任何加工。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	MemoryStorage,
	type Storage,
	type TaskId,
} from "../../src/index.ts";
import { openNodeSqliteStorage } from "../../src/storage/sqlite/node.ts";

const context = BACKGROUND_CONTEXT;
const scene = process.argv[2] ?? "1";
const step = process.argv[3]; // 子进程用：同一个场景分几个进程跑
const dir = join(tmpdir(), "pi-durable-bot-lab");
const dbPath = join(dir, "bot.sqlite");
const outboxPath = join(dir, "feishu-outbox.json"); // 模拟的聊天平台：Bot 发出去的消息都在这里
const labPath = join(dir, "lab.json"); // 实验自己的记事本：在进程之间传递 ID

// ═══════════════════════ 打印工具：把每次写盘翻译成人话 ═══════════════════════

const DOC_NAMES: Record<string, string> = {
	"pi.live": "正在进行的运行",
	"pi.inbox": "排队的消息",
	"pi.usage": "花费统计",
	"pi.provider": "模型会话标识",
	"pi.agent": "用哪个模型和工具",
	"bot.memory": "Bot 的用户记忆",
};
const docKinds = new Map<number, string>(); // 文档 ID → 种类，用来把 "文档 #3" 翻译成 "pi.inbox"
const short = (value: unknown, max = 110) => {
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
	return text.length > max ? `${text.slice(0, max)}…` : text;
};
const entryText = (entry: any): string => {
	const message = entry.model?.[0];
	if (entry.kind === "pi.system") return "系统提示词 / 可用工具发生变化时才写";
	if (message === undefined) return short(entry.data);
	if (typeof message.content === "string") return message.content;
	return (message.content ?? [])
		.map((part: any) =>
			part.type === "text" ? part.text : part.type === "toolCall" ? `[调用工具 ${part.name} ${short(part.arguments)}]` : `[${part.type}]`,
		)
		.join(" ");
};
const TASK_STATUS: Record<string, string> = {
	pending: "等待执行",
	running: "执行中",
	sleeping: "睡眠中",
	waiting: "等待其他任务",
	completing: "收尾中",
	terminal: "已结束",
};
const describeWrite = (write: any): string => {
	switch (write.type) {
		case "conversation":
			return `🆕 新建对话 #${write.value.id}`;
		case "entry":
			return `💬 追加 entry #${write.value.id}  ${write.value.kind}  「${short(entryText(write.value), 60)}」`;
		case "submission": {
			const s = write.value;
			const status = { placed: "已放进对话", queued: "排队中", done: "已回答", unanswered: "未回答" }[s.status as string] ?? s.status;
			return `📨 submission #${s.id}  状态=${s.status}（${status}）${s.requestId ? `  requestId=${s.requestId}` : ""}`;
		}
		case "task": {
			const t = write.value;
			const state = t.state;
			let detail = `checkpoint=${short(state.checkpoint, 70)}`;
			if (state.status === "sleeping") detail = `睡到 ${clock(state.until)}  醒来后 checkpoint=${short(state.checkpoint, 50)}`;
			if (state.status === "terminal") detail = `结局=${short(state.outcome, 70)}`;
			const memos = t.memos && Object.keys(t.memos).length > 0 ? `  memos=${short(t.memos, 50)}` : "";
			return `⚙️  task #${t.id}  ${t.kind}  ${state.status}（${TASK_STATUS[state.status] ?? ""}）  ${detail}${memos}`;
		}
		case "document.create": {
			docKinds.set(write.record.id, write.record.kind);
			return `📄 新建文档 #${write.record.id}  ${write.record.kind}（${DOC_NAMES[write.record.kind] ?? "自定义"}）= ${short(write.content.value, 60)}`;
		}
		case "document.change": {
			const kind = docKinds.get(write.id);
			const content = write.content;
			const shown = content.kind === "base" ? `整体替换为 ${short(content.value, 70)}` : `增量修改 ${short(content.ops ?? content, 70)}`;
			const name = kind === undefined ? "（上一个进程创建的文档）" : `${kind}（${DOC_NAMES[kind] ?? "自定义"}）`;
			return `📝 修改文档 #${write.id}  ${name}  ${shown}`;
		}
		default:
			return `${write.type} ${short(write, 80)}`;
	}
};
const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

/** 包一层 Storage：每次 Session 把 commit 交给存储时，原样打印出来。还能模拟磁盘故障。 */
const control = { failNext: false, quiet: false };
let commitCount = 0;
function watchStorage(inner: Storage): Storage {
	return new Proxy(inner, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
			return async (batches: readonly (readonly unknown[])[], receive: (index: number, seq: number) => void, ctx: unknown) => {
				if (control.failNext) {
					control.failNext = false;
					console.log(`      💥 存储报错：磁盘满了（模拟）`);
					throw new Error("disk full (simulated)");
				}
				if (!control.quiet) {
					const merged = batches.length > 1 ? `   ← ${batches.length} 个 commit 合并成一次写盘（group commit）` : "";
					for (const batch of batches) {
						commitCount++;
						console.log(`      💾 写盘 commit #${commitCount}，${batch.length} 条写入，要么全成功要么全失败${merged}`);
						for (const write of batch) {
							// 打印出错绝不能影响写盘：commit 里任何异常都会让 Session 报废（见场景 7）
							let line: string;
							try {
								line = describeWrite(write);
							} catch {
								line = short(write, 120);
							}
							console.log(`         ${line}`);
						}
					}
				}
				const result = await (value as Function).call(target, batches, receive, ctx);
				if (!control.quiet) console.log(`      ✅ 落盘完成。之后才「发布」：界面和 watch 从这一刻起才能看到它`);
				return result;
			};
		},
	});
}

const say = (text: string) => console.log(`\n👉 ${text}`);
const note = (text: string) => console.log(`   💡 ${text}`);
const title = (text: string) => console.log(`\n${"═".repeat(70)}\n  ${text}\n${"═".repeat(70)}`);
const lesson = (lines: string[]) => {
	console.log(`\n📌 这个场景说明了：`);
	for (const line of lines) console.log(`   • ${line}`);
	console.log();
};

// ═══════════════════════ 迷你 Sider Bot：一个记忆文档、一个提醒任务、一个工具 ═══════════════════════

/** Bot 对每个对话记住的东西。document 是可以修改的 JSON，和对话记录存在一起。 */
const Memory = defineDoc<{ facts: string[]; tone: string }>({
	checkpointWhen: () => false,
	kind: "bot.memory",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ facts: [], tone: "友好" }),
});

// 模拟的聊天平台（比如飞书）。它和 SQLite 是两个系统：Bot 在这里发的消息，数据库回滚不了。
type Outbox = { messages: { text: string; uuid?: string; at: string }[] };
const readOutbox = (): Outbox => (existsSync(outboxPath) ? JSON.parse(readFileSync(outboxPath, "utf8")) : { messages: [] });
const sendToChat = (text: string, uuid?: string) => {
	const outbox = readOutbox();
	// 很多平台的发消息接口支持去重键（例如飞书的 uuid 参数）：同一个键只发一次。
	if (uuid !== undefined && outbox.messages.some((m) => m.uuid === uuid)) {
		console.log(`      📵 聊天平台：uuid=${uuid} 已经发过，忽略这次重复请求`);
		return;
	}
	outbox.messages.push({ text, uuid, at: clock(Date.now()) });
	writeFileSync(outboxPath, JSON.stringify(outbox, null, 2));
	console.log(`      📤 聊天平台收到并发出消息：「${text}」`);
};
const lab = (): Record<string, any> => (existsSync(labPath) ? JSON.parse(readFileSync(labPath, "utf8")) : {});
const saveLab = (value: Record<string, any>) => writeFileSync(labPath, JSON.stringify({ ...lab(), ...value }));

/** 模拟进程被 kill -9：不清理、不 close，直接死掉。 */
const killSelf = (where: string) => {
	console.log(`\n      💀 进程 ${process.pid} 在「${where}」被 kill -9（模拟部署重启 / OOM）`);
	process.kill(process.pid, "SIGKILL");
};

/** 提醒任务：phase "wait" 睡到时间，phase "deliver" 发消息。 */
type ReminderInput = { text: string; at: number; style: "naive" | "idempotent"; crashAfterSend: boolean };
const Reminder = defineTask<ReminderInput, { phase: "wait" } | { phase: "deliver" }, null>({
	name: "bot.reminder",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		// 睡眠写进数据库就结束这个 phase，进程可以去干别的，甚至死掉。
		wait: (task, runtime, ctx) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, ctx),
		deliver: async (task, runtime, ctx) => {
			const late = Date.now() - task.input.at;
			console.log(`      ⏰ 进程 ${process.pid}：提醒任务 #${task.id} 醒了（原定 ${clock(task.input.at)}，晚了 ${late} ms），开始执行 deliver`);
			const text = `🔔 提醒：${task.input.text}`;
			if (task.input.style === "naive") sendToChat(text);
			else sendToChat(text, `reminder-${task.id}`); // 用任务 ID 当去重键：重跑多少次都是同一个键
			if (task.input.crashAfterSend && lab().crashed !== true) {
				saveLab({ crashed: true });
				killSelf("消息已发出、但「已完成」还没写进数据库");
			}
			await runtime.commit(async (tx) => {
				await tx.appendEntry(task.conversationId, { kind: "bot.reminder-sent", data: text });
				return { status: "terminal", outcome: { status: "completed", result: null } };
			}, ctx);
		},
	},
	abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

/** 模型可以调用的工具：设一个提醒。它在一次 commit 里创建提醒任务。 */
const setReminder = defineTool({
	name: "set_reminder",
	description: "Remind the user after some seconds",
	parameters: obj({ text: str(), seconds: num() }),
	execute: async (args, api, ctx) => {
		const style = (lab().style ?? "idempotent") as ReminderInput["style"];
		const at = Date.now() + args.seconds * 1000;
		const id = await api.commit(
			(tx) =>
				tx.createTask(Reminder, { text: args.text, at, style, crashAfterSend: lab().crashAfterSend === true }, {
					ownership: { kind: "conversation" },
				}),
			ctx,
		);
		saveLab({ reminderId: id, at });
		return { output: [{ type: "text", text: `reminder ${id} set for ${clock(at)}` }] };
	},
});

const registry = createRegistry();
registry.install(defineExtension({ name: "bot", tools: [setReminder], tasks: [Reminder] }));
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
const agent = { model: { provider: "faux", modelId: "faux-1" } };

const openHarness = async (storage: Storage) => Harness.open(watchStorage(storage), { models, registry }, context);
const openSqlite = async () => openHarness(await openNodeSqliteStorage(dbPath));
const fresh = () => {
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
};
/** 把同一个场景的下一步放进一个全新的进程里跑，就像服务器重启。 */
const runProcess = (nextStep: string) => {
	const result = spawnSync(
		process.execPath,
		[...process.execArgv, fileURLToPath(import.meta.url), scene, nextStep],
		{ stdio: "inherit" },
	);
	return result.signal ?? result.status;
};
const showTranscript = async (harness: Harness, label = "对话记录（模型能看到的内容）") => {
	const root = await harness.root(context);
	const page = await root.entries({}, 50, undefined, context);
	console.log(`\n   📜 ${label}：`);
	for (const entry of [...page.items].reverse()) console.log(`      #${entry.id} ${entry.kind}  「${short(entryText(entry), 70)}」`);
};

// ═══════════════════════ 场景 ═══════════════════════

async function scene1() {
	title("场景 1：一条消息的一生");
	note("每行 💾 是一次 commit 交给存储的内容；✅ 是存储确认保存好了；👀 是 watch（相当于聊天界面）看到的变化。");
	note("场景 1–4 用内存存储（MemoryStorage），场景 5–7 用真正的 SQLite 文件。两者的提交规则完全一样。");
	faux.setResponses([fauxAssistantMessage("你好！我是 Sider Bot，有什么可以帮你？")]);
	const harness = await openHarness(new MemoryStorage());

	say("Bot 启动，拿到根对话 root()。第一次调用会创建对话和 5 个内置文档：");
	const root = await harness.root(context, { agent });

	const seen = new Set<number>();
	const watch = await root.watch(context);
	watch.start(async (call) => {
		if (call.kind !== "value") return;
		for (const entry of call.value.entries ?? []) {
			if (seen.has(entry.id)) continue;
			seen.add(entry.id);
			console.log(`      👀 界面看到新 entry #${entry.id} ${entry.kind}（此时它已经在磁盘上了）`);
		}
	});

	say("用户发来「你好」。submit() 把它交给对话：");
	const submission = await root.submit({ type: "input", content: "你好", requestId: "feishu-msg-001" }, context);
	note(`submit() 返回了 submission #${submission.id}。注意上面：用户消息、submission、生成任务被放在【同一个】commit 里。`);
	note("这时模型还没开始回答，submit 只负责「先记下来」。");

	say("wait() 等它回答。后台的 pi.generation 任务开始一步步跑，每走一步都存一次档：");
	const settled = await submission.wait(context);
	note(`wait() 的结果：status=${settled.status}`);
	await new Promise((resolve) => setTimeout(resolve, 20));
	await watch.stop();
	await showTranscript(harness);
	await harness.close(context);
	lesson([
		"submit 先把消息写进数据库，再开始干活。写进去之后进程死掉，消息也不会丢。",
		"pi.generation 任务的 checkpoint 依次是 prepare → request → 结束，每一步都写盘。崩溃后从最后一个 checkpoint 接着跑。",
		"最后一个 commit 同时写了：模型回答、submission 改为 done、任务结束、清空 pi.live、更新花费。要么全写进去，要么都没写（不变量 1）。",
		"👀 总是出现在对应的 💾 之后：界面只会看到已经落盘的东西（不变量 2、3）。",
	]);
}

async function scene2() {
	title("场景 2：平台重发了同一条消息");
	faux.setResponses([fauxAssistantMessage("好的，收到。")]);
	const harness = await openHarness(new MemoryStorage());
	const root = await harness.root(context, { agent });
	control.quiet = true;
	const first = await root.submit({ type: "input", content: "帮我总结一下", requestId: "feishu-msg-042" }, context);
	await first.wait(context);
	control.quiet = false;
	note(`（已经处理过一次 requestId=feishu-msg-042 的消息，submission #${first.id}，写盘日志略）`);

	say("飞书没收到我们的 200 响应，过了 3 秒又把同一条消息推了一次。我们用同一个 requestId 再 submit：");
	const again = await root.submit({ type: "input", content: "帮我总结一下", requestId: "feishu-msg-042" }, context);
	note(`第二次 submit 返回 submission #${again.id}，和第一次${again.id === first.id ? "【是同一个】" : "不同"}。`);
	note("上面没有任何 💾：重复的消息在写入前就被认出来了，没有新 entry，也没有新的模型调用。");

	say("如果平台给的消息 ID 不稳定（每次重发都变），我们换一个 requestId 试试：");
	faux.setResponses([fauxAssistantMessage("好的，收到。")]);
	const other = await root.submit({ type: "input", content: "帮我总结一下", requestId: "feishu-msg-042-retry" }, context);
	await other.wait(context);
	await showTranscript(harness);
	await harness.close(context);
	lesson([
		"去重靠 requestId，并且只在同一个对话里有效。",
		"requestId 必须是「同一条消息每次重发都一样」的值，比如平台的 message_id。用随机数或时间戳就等于没去重，Bot 会回答两次。",
		"这是我们接入层要保证的，durable 只负责「同一个 requestId 只处理一次」。",
	]);
}

async function scene3() {
	title("场景 3：写到一半出错了");
	const harness = await openHarness(new MemoryStorage());
	const root = await harness.root(context, { agent });

	say("一次 commit 里做两件事：记一条笔记 entry，并更新记忆。中途抛出异常：");
	try {
		await root.commit(async (tx) => {
			await tx.appendEntry(root.id, { kind: "bot.note", data: "用户喜欢简短回答" });
			console.log("      ✏️  回调里：已经 appendEntry 了一条笔记");
			(await tx.doc(Memory, root.id)).facts.push("喜欢简短回答");
			console.log("      ✏️  回调里：已经把记忆改了");
			throw new Error("校验失败：这个用户被禁言了");
		}, context);
	} catch (error) {
		console.log(`      ❌ commit 抛出：${(error as Error).message}`);
	}
	note("上面没有 💾：回调抛错，这次 commit 根本没有交给存储。");
	console.log(`      记忆现在是：${JSON.stringify(await harness.snapshot(Memory, root.id, context)) ?? "undefined（从没创建过）"}`);
	await showTranscript(harness);

	say("同样两件事，这次不抛错：");
	await root.commit(async (tx) => {
		await tx.appendEntry(root.id, { kind: "bot.note", data: "用户喜欢简短回答" });
		(await tx.doc(Memory, root.id)).facts.push("喜欢简短回答");
	}, context);
	console.log(`      记忆现在是：${JSON.stringify(await harness.snapshot(Memory, root.id, context))}`);
	await showTranscript(harness);
	note("注意新 entry 的编号不是紧接着上一个：失败的那次 commit 已经领走了几个 ID，领走的 ID 永远不会再分配（不变量 5）。");
	await harness.close(context);
	lesson([
		"一次 commit 里的所有写入是一个整体：要么全部写进去，要么一条都不写（不变量 1）。",
		"回调里抛错只是「这次 commit 作废」，Harness 还能正常用（不变量 8 的最后一句：准备阶段的失败正常回滚）。",
		"所以「检查 + 写入」放进同一个 commit，就不会出现「笔记记了，记忆没改」的半截状态。",
	]);
}

async function scene4() {
	title("场景 4：Bot 的记忆");
	const harness = await openHarness(new MemoryStorage());
	const root = await harness.root(context, { agent });

	say("第一次记住一件事。document 第一次写入时会被创建：");
	await root.commit(async (tx) => {
		(await tx.doc(Memory, root.id)).facts.push("在上海工作");
	}, context);
	say("之后修改它。document 是可以改的，存储里记的是这次改了哪里：");
	await root.commit(async (tx) => {
		const memory = await tx.doc(Memory, root.id);
		memory.facts.push("下周三要出差");
		memory.tone = "简洁";
	}, context);
	console.log(`      记忆现在是：${JSON.stringify(await harness.snapshot(Memory, root.id, context))}`);
	note("entry 没有「修改」这个操作，只能追加。想纠正一条 entry，只能再追加一条新的（不变量 5）。");

	say("错误用法 1：把 draft 带出回调，等一会儿再改（AI 写代码时常见）：");
	let leaked: { facts: string[] } | undefined;
	await root.commit(async (tx) => {
		leaked = await tx.doc(Memory, root.id);
	}, context);
	try {
		leaked!.facts.push("回调结束后才写的");
		console.log("      ⚠️  没有报错");
	} catch (error) {
		console.log(`      ❌ 报错：${(error as Error).message}`);
	}
	console.log(`      记忆现在是：${JSON.stringify(await harness.snapshot(Memory, root.id, context))}  ← 没有被改`);

	say("错误用法 2：把一个对象放进 draft，之后再改原对象：");
	const fact = { text: "喜欢咖啡" };
	await root.commit(async (tx) => {
		(await tx.doc(Memory, root.id)).facts.push(fact.text);
		const memory = (await tx.doc(Memory, root.id)) as any;
		memory.extra = fact;
	}, context);
	fact.text = "改成喜欢茶";
	console.log(`      原对象已经改成：${JSON.stringify(fact)}`);
	console.log(`      记忆里存的是：${JSON.stringify((await harness.snapshot(Memory, root.id, context) as any).extra)}  ← 放进去时就复制了一份`);

	say("错误用法 3：放进不是严格 JSON 的值（Date、undefined、NaN）：");
	for (const [label, value] of [["new Date()", new Date()], ["undefined", undefined], ["NaN", Number.NaN]] as const) {
		try {
			await root.commit(async (tx) => {
				((await tx.doc(Memory, root.id)) as any).bad = value;
			}, context);
			const stored = (await harness.snapshot(Memory, root.id, context)) as any;
			console.log(
				"bad" in stored
					? `      ⚠️  ${label}：没有报错，存进去的是 ${JSON.stringify(stored.bad)}`
					: `      ⚠️  ${label}：没有报错，但这个字段根本没存下来（静默丢失，比报错更危险）`,
			);
		} catch (error) {
			console.log(`      ❌ ${label}：${short((error as Error).message, 90)}`);
		}
	}
	await harness.close(context);
	lesson([
		"entry 是只能追加的历史记录，document 是可以修改的当前状态。用户记忆、配置这类东西放 document。",
		"draft 只在回调执行期间有效，回调一结束就作废（不变量 6）。异步回调、setTimeout 里改 draft 都是错的。",
		"放进 draft 的值会被复制，而且必须是严格 JSON。时间请存成数字（Date.now()）。",
	]);
}

async function scene5() {
	if (step === undefined) {
		title("场景 5：设了提醒，然后进程被杀");
		fresh();
		saveLab({ style: "idempotent", crashAfterSend: false });
		note("这个场景用 SQLite 文件，分两个进程跑：第一个进程设完提醒就被 kill -9，第二个进程是重启后的新 Bot。");
		runProcess("before");
		say("第一个进程已经死了。现在启动一个全新的进程，打开同一个数据库文件：");
		runProcess("after");
		console.log(`\n   📤 聊天平台最终收到的消息：${JSON.stringify(readOutbox().messages.map((m) => m.text))}`);
		lesson([
			"提醒不是内存里的 setTimeout，而是一个睡眠中的任务，「几点醒」写在数据库里。所以进程死了也不丢，重启后照原定时间触发。",
			"睡眠期间这个任务不占用任何进程，所以 Bot 可以同时挂着成千上万个提醒。",
			"新进程什么都不用做，打开数据库、resume() 就接着跑了。我们要做的只是：进程死了要有人把它拉起来。",
		]);
		return;
	}
	if (step === "before") {
		console.log(`\n   ▶️  进程 ${process.pid} 启动`);
		faux.setResponses([
			fauxAssistantMessage(fauxToolCall("set_reminder", { text: "喝水", seconds: 3 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("好的，3 秒后提醒你喝水。"),
		]);
		const harness = await openSqlite();
		const root = await harness.root(context, { agent });
		say("用户说「3 秒后提醒我喝水」。模型决定调用 set_reminder 工具：");
		const submission = await root.submit({ type: "input", content: "3 秒后提醒我喝水", requestId: "feishu-msg-100" }, context);
		await submission.wait(context);
		note("上面这一长串是任务之间的接力，按 task 编号看：");
		note("  pi.generation #9 调模型 → 模型要调工具 → #9 进入 waiting，同一个 commit 创建 pi.tool #12");
		note("  pi.tool #12 执行 set_reminder → 工具用一次 commit 创建 bot.reminder #13 → 工具结果写成 entry");
		note("  bot.reminder #13 马上进入 sleeping，「睡到几点」写进了数据库，然后不再占用进程");
		note("  #9 结束，接力给新的 pi.generation #15 → 模型给出最终回复，submission 变成 done");
		await showTranscript(harness);
		killSelf(`提醒还有约 ${Math.round((lab().at - Date.now()) / 1000)} 秒触发时`);
	}
	if (step === "after") {
		console.log(`\n   ▶️  新进程 ${process.pid} 启动，打开 ${dbPath}`);
		const harness = await openSqlite();
		const reminderId = lab().reminderId as TaskId;
		const record = await harness.getTask(reminderId, context);
		console.log(`      🔎 从数据库读出提醒任务 #${reminderId}：状态=${record?.state.status}，睡到 ${clock((record?.state as any).until)}`);
		say("调用 resume()，然后等着：");
		harness.resume();
		await harness.waitForTask(reminderId, context);
		await showTranscript(harness);
		await harness.close(context);
	}
}

async function scene6() {
	if (step === undefined) {
		title("场景 6：提醒发了两次？");
		note("提醒任务的 deliver 阶段：① 调聊天平台发消息 ② commit「已完成」。如果进程正好死在 ① 和 ② 之间呢？");
		for (const style of ["naive", "idempotent"] as const) {
			console.log(`\n${"─".repeat(70)}\n  写法：${style === "naive" ? "naive，直接发消息" : "idempotent，带去重键发消息"}\n${"─".repeat(70)}`);
			fresh();
			saveLab({ style, crashAfterSend: true });
			runProcess("setup");
			say("等提醒触发：");
			runProcess("run");
			say("重启。注意新进程一打开数据库就先写了一次：把上次死掉时还在 running 的任务改回 pending，这就是「恢复」：");
			runProcess("run");
			const messages = readOutbox().messages;
			console.log(`\n   📤 用户在群里一共看到 ${messages.length} 条提醒：${JSON.stringify(messages.map((m) => m.text))}`);
		}
		lesson([
			"phase 是重启后从头重跑的单位。deliver 里「发消息」已经做了、「已完成」还没写盘，重启就会再发一次（naive 写法）。",
			"数据库回滚不了已经发出去的消息：外部副作用在 commit 事务之外（不变量 4），durable 没办法替你撤回。",
			"解决办法是让外部系统认得「这是同一次」：用任务 ID 这类重跑时不变的值当去重键。重跑可以，重复生效不行。",
			"审查 AI 写的代码时，看到 phase 里调外部接口，就要问：这里崩了重跑会怎样？",
		]);
		return;
	}
	faux.setResponses([
		fauxAssistantMessage(fauxToolCall("set_reminder", { text: "交周报", seconds: 1 }), { stopReason: "toolUse" }),
		fauxAssistantMessage("好的。"),
	]);
	if (step === "run") console.log(`\n   ▶️  进程 ${process.pid} 启动，打开数据库`);
	const harness = await openSqlite();
	control.quiet = true;
	if (step === "setup") {
		const root = await harness.root(context, { agent });
		await (await root.submit({ type: "input", content: "1 秒后提醒我交周报", requestId: "feishu-msg-200" }, context)).wait(context);
		console.log(`   （进程 ${process.pid}：已设好 1 秒后的提醒，提醒任务 #${lab().reminderId}）`);
		await harness.close(context);
		return;
	}
	control.quiet = false;
	harness.resume();
	await harness.waitForTask(lab().reminderId as TaskId, context);
	await harness.close(context);
}

async function scene7() {
	if (step === undefined) {
		title("场景 7：磁盘坏了");
		fresh();
		runProcess("break");
		say("换一个新进程，重新打开同一个数据库：");
		runProcess("reopen");
		lesson([
			"回调里抛错（场景 3）只作废那一次 commit；存储报错则让整个 Session 报废，之后所有调用都失败（不变量 8）。",
			"报废之后不要试图「重试这次 commit」，要关掉、重新 Harness.open()。重新打开时以磁盘上的真实内容为准，已经落盘的都还在。",
			"durable 不会替你重启：Sider Bot 需要自己监控 Session 失败（onReport 的 storage_failed，或调用报错），然后重新打开。这是要写进「自建部分」的。",
		]);
		return;
	}
	console.log(`\n   ▶️  进程 ${process.pid} 启动`);
	const harness = await openSqlite();
	const root = await harness.root(context, { agent });
	if (step === "break") {
		say("先正常记一条：");
		await root.commit(async (tx) => {
			(await tx.doc(Memory, root.id)).facts.push("故障前记住的事");
		}, context);
		say("磁盘满了，下一次写盘失败：");
		control.failNext = true;
		try {
			await root.commit(async (tx) => {
				(await tx.doc(Memory, root.id)).facts.push("故障时想记的事");
			}, context);
		} catch (error) {
			console.log(`      ❌ commit 失败：${(error as Error).message}`);
		}
		say("磁盘恢复了。同一个 Harness 再写一次试试：");
		try {
			await root.commit(async (tx) => {
				(await tx.doc(Memory, root.id)).facts.push("故障后想记的事");
			}, context);
			console.log("      ⚠️  成功了");
		} catch (error) {
			console.log(`      ❌ 还是失败：${short((error as Error).message, 100)}`);
		}
		try {
			await harness.snapshot(Memory, root.id, context);
			console.log("      读取还能用");
		} catch (error) {
			console.log(`      ❌ 连读都失败：${short((error as Error).message, 100)}`);
		}
		note("这个 Harness 已经报废了。真实的 Bot 这时应该关掉它、重新打开。");
		return;
	}
	if (step === "reopen") {
		console.log(`      记忆现在是：${JSON.stringify(await harness.snapshot(Memory, root.id, context))}`);
		note("故障前写成功的还在；写失败的那条没有。重新打开后又能正常写了：");
		await root.commit(async (tx) => {
			(await tx.doc(Memory, root.id)).facts.push("重新打开后记住的事");
		}, context);
		console.log(`      记忆现在是：${JSON.stringify(await harness.snapshot(Memory, root.id, context))}`);
		await harness.close(context);
	}
}

const scenes: Record<string, () => Promise<void>> = { "1": scene1, "2": scene2, "3": scene3, "4": scene4, "5": scene5, "6": scene6, "7": scene7 };
if (scenes[scene] === undefined) {
	console.log("用法：bot-lab.ts <1-7>");
} else {
	await scenes[scene]!();
}
