// D1 的 Bot 进程。由 server.ts 用 child_process.fork 启动，可以被 UI 上的按钮 kill -9。
//
// 它做的事和真实的 Sider Bot 一样：
//   收飞书 webhook → 消息入库 → 回 200 → 模型思考 → 调工具 → 回复发到飞书 → 到点发提醒
// 每次 commit 落盘、每个关键动作，都写进 events.jsonl（同步写，kill -9 也不会丢已写的行），UI 读它来画时间线。
//
// 想单独调试这个进程：见 DEBUG.md。
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
	type Storage,
	type SubmissionId,
} from "../../../src/index.ts";
import { openNodeSqliteStorage } from "../../../src/storage/sqlite/node.ts";
import { describeWrite, entryText } from "../../lab/show.ts";

const context = BACKGROUND_CONTEXT;
const DATA = process.env.D1_DATA!;
const dbPath = join(DATA, "bot.sqlite");
const eventsPath = join(DATA, "events.jsonl");
const feishuPath = join(DATA, "feishu.json");
const crashPath = join(DATA, "crash.json");
const pid = process.pid;

// ═══════════════════════ 事件日志：UI 的时间线就是它 ═══════════════════════

function emit(kind: string, text: string, extra: Record<string, unknown> = {}) {
	appendFileSync(eventsPath, `${JSON.stringify({ t: Date.now(), pid, kind, text, ...extra })}\n`);
}

/** UI 上勾选的崩溃点。经过一次就失效（一次性），然后 kill -9。 */
function crashIf(point: string, where: string) {
	const crash = existsSync(crashPath) ? JSON.parse(readFileSync(crashPath, "utf8")) : { armed: [] };
	if (!crash.armed.includes(point)) return;
	crash.armed = crash.armed.filter((p: string) => p !== point);
	writeFileSync(crashPath, JSON.stringify(crash));
	emit("crash", `在「${where}」被 kill -9`, { point });
	process.kill(pid, "SIGKILL");
}

/** 包一层 Storage：每个落盘的 commit 原样记进日志。 */
function logged(inner: Storage): Storage {
	return new Proxy(inner, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
			return async (batches: readonly (readonly any[])[], receive: (index: number, seq: number) => void, ctx: unknown) => {
				const seqs: number[] = [];
				const result = await (value as Function).call(
					target,
					batches,
					(index: number, seq: number) => {
						seqs[index] = seq;
						receive(index, seq);
					},
					ctx,
				);
				batches.forEach((batch, index) => {
					const writes = batch.map((write) => {
						let line: string;
						try {
							line = describeWrite(write);
						} catch {
							line = `${write.type}`;
						}
						const match = /^\[(\w+)\]\s+(.*)$/.exec(line);
						return { table: match?.[1] ?? write.type, text: match?.[2] ?? line, raw: write };
					});
					emit("commit", `${batch.length} 条写入`, { seq: seqs[index], group: batches.length, writes });
				});
				return result;
			};
		},
	});
}

// ═══════════════════════ 模拟的飞书 ═══════════════════════

function feishuSend(text: string, uuid: string) {
	const feishu = existsSync(feishuPath) ? JSON.parse(readFileSync(feishuPath, "utf8")) : { sent: [] };
	if (feishu.sent.some((m: { uuid: string }) => m.uuid === uuid)) {
		emit("feishu-dup", `飞书：uuid=${uuid} 已经发过，忽略`, { uuid });
		return;
	}
	feishu.sent.push({ uuid, text, t: Date.now() });
	writeFileSync(feishuPath, JSON.stringify(feishu));
	emit("feishu-send", text, { uuid });
}

// ═══════════════════════ Bot 的状态、任务、工具 ═══════════════════════

/** 待投递的回复。和用户消息在同一个 commit 里写入。 */
const Outbound = defineDoc<{ pending: number[] }>({
	checkpointWhen: () => false,
	kind: "bot.outbound",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ pending: [] }),
});

const Reminder = defineTask<{ text: string; at: number }, { phase: "wait" } | { phase: "deliver" }, null>({
	name: "bot.reminder",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		// 🔍 断点 R1：这一步结束后进程就不再持有这个任务了。去 UI 的 tasks 表看它的 until。
		wait: (task, runtime, ctx) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, ctx),
		deliver: async (task, runtime, ctx) => {
			emit("reminder", `提醒任务 #${task.id} 醒了，晚了 ${Date.now() - task.input.at} ms`);
			feishuSend(`🔔 ${task.input.text}`, `reminder-${task.id}`);
			crashIf("after-reminder", "提醒已发出、还没记下完成");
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
	parameters: obj({ city: str() }),
	replay: "safe", // 只读，可以重跑。改成 "unsafe" 试试（D1 变式 1）
	execute: async (args) => {
		emit("tool", `get_weather 请求天气 API（${args.city}），需要 3 秒`);
		crashIf("weather", "天气 API 请求中");
		await new Promise((resolve) => setTimeout(resolve, 3000));
		emit("tool", `天气 API 返回：小雨 18–22°C`);
		return { output: [{ type: "text", text: "light rain, 18-22°C" }] };
	},
});

const setReminder = defineTool({
	name: "set_reminder",
	description: "Remind the user later",
	parameters: obj({ text: str(), seconds: num() }),
	execute: async (args, api, ctx) => {
		const at = Math.ceil((Date.now() + args.seconds * 1000) / 1000) * 1000;
		const id = await api.commit(
			(tx) => tx.createTask(Reminder, { text: args.text, at }, { ownership: { kind: "conversation" } }),
			ctx,
		);
		emit("tool", `set_reminder 创建提醒任务 #${id}，${new Date(at).toTimeString().slice(0, 8)} 触发`);
		return { output: [{ type: "text", text: `reminder #${id} at ${new Date(at).toTimeString().slice(0, 8)}` }] };
	},
});

// 假模型：每次只看对话记录决定下一步，和真实模型一样。思考 2 秒，方便你在这期间 kill。
const faux = fauxProvider();
function decide(messages: any[]) {
	let start = messages.length - 1;
	while (start >= 0 && messages[start].role !== "user") start--;
	const user = messages[start];
	const text: string = typeof user?.content === "string" ? user.content : (user?.content ?? []).map((c: any) => c.text ?? "").join("");
	const results = messages.slice(start + 1).filter((m) => m.role === "toolResult");
	const weather = results.find((m) => m.toolName === "get_weather");
	const reminder = results.find((m) => m.toolName === "set_reminder");
	const wantsWeather = /天气|下雨/.test(text);
	const wantsReminder = /提醒/.test(text);
	if (wantsWeather && !weather) return fauxAssistantMessage(fauxToolCall("get_weather", { city: "上海" }), { stopReason: "toolUse" });
	if (wantsReminder && !reminder) {
		const seconds = Number(/(\d+)\s*秒/.exec(text)?.[1] ?? 20);
		const what = /提醒我(.+)$/.exec(text)?.[1]?.trim() || "记得带伞 ☂️";
		return fauxAssistantMessage(fauxToolCall("set_reminder", { text: what, seconds }), { stopReason: "toolUse" });
	}
	const parts: string[] = [];
	if (weather) parts.push("明天上海有小雨，18–22°C。");
	if (reminder) parts.push(`好的，${String(reminder.content?.[0]?.text ?? "").replace(/reminder #\d+ at /, "")} 提醒你。`);
	if (parts.length === 0) parts.push(`收到：「${text}」`);
	return fauxAssistantMessage(parts.join(""));
}
faux.setResponses(
	Array.from({ length: 500 }, () => async (transcript: any) => {
		emit("model", `模型思考中（2 秒），它能看到 ${transcript.messages.length} 条消息`);
		crashIf("model", "模型请求进行中");
		await new Promise((resolve) => setTimeout(resolve, 2000));
		const message = decide(transcript.messages);
		emit("model", `模型回答：${entryText({ model: [message] })}`);
		return message;
	}),
);
const models = createModels();
models.setProvider(faux.provider);
const registry = createRegistry();
registry.install(defineExtension({ name: "bot", tools: [getWeather, setReminder], tasks: [Reminder] }));

// ═══════════════════════ 启动 ═══════════════════════

emit("start", `Bot 进程启动，打开 bot.sqlite`);
// 🔍 断点 B1：Harness.open() 里会做「恢复」。在 src/harness/scheduler.ts:509 下断点，看哪些任务被改回 pending。
const harness = await Harness.open(logged(await openNodeSqliteStorage(dbPath)), { models, registry }, context);
const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
emit("ready", `Harness.open() 完成，调用 resume()`);
harness.resume();

/** 飞书推来一条消息。 */
async function onWebhook(messageId: string, text: string) {
	emit("webhook", `收到 webhook ${messageId}「${text}」`, { messageId });
	// 🔍 断点 B2：一个 commit 里同时做 admit（消息 + submission + 生成任务）和「待投递」。
	//    重发的 webhook 会在 src/harness/submissions.ts:230 被认出来，看 existing 的值。
	const id = await harness.commit(async (tx) => {
		const id = await root.admit(tx, { type: "input", content: text, requestId: messageId });
		const outbound = await tx.doc(Outbound, root.id);
		if (!outbound.pending.includes(id)) outbound.pending.push(id);
		crashIf("inside-commit", "commit 回调里、还没落盘");
		return id;
	}, context);
	emit("admitted", `submission #${id} 已在数据库里`, { messageId, submission: id });
	crashIf("before-ack", "消息已入库、还没回 200");
	process.send?.({ type: "ack", messageId });
	emit("ack", `给飞书回 200：${messageId}`, { messageId });
	void deliver(id);
}

const delivering = new Set<number>();
/** 把一个 submission 的回答发到飞书。每次启动也会把「待投递」里剩下的都补发一遍。 */
async function deliver(id: number) {
	if (delivering.has(id)) return;
	delivering.add(id);
	try {
		const submission = await harness.submission(id as SubmissionId, context);
		const settled = await submission!.wait(context);
		let text = "（没有回答）";
		if (settled.status === "done" && settled.type === "input") {
			const page = await root.entries({}, 200, undefined, context);
			text = entryText(page.items.find((entry) => entry.id === settled.answer));
		}
		feishuSend(text, `reply-${id}`);
		crashIf("after-reply", "回复已发出、还没从待投递划掉");
		await harness.commit(async (tx) => {
			const outbound = await tx.doc(Outbound, root.id);
			outbound.pending = outbound.pending.filter((pending) => pending !== id);
		}, context);
		emit("delivered", `已从待投递划掉 #${id}`);
	} finally {
		delivering.delete(id);
	}
}

const pending = (await harness.snapshot(Outbound, root.id, context))?.pending ?? [];
if (pending.length > 0) emit("info", `启动检查：待投递里还有 ${JSON.stringify(pending)}，补发`);
for (const id of pending) void deliver(id);

process.on("message", (message: any) => {
	if (message?.type === "webhook") void onWebhook(message.messageId, message.text).catch((error) => emit("error", String(error)));
});
process.send?.({ type: "ready" });
