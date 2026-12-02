// D2：Sider Bot 最小模拟器——一个"永远在线"的聊天机器人骨架。
//
// 在 packages/durable 目录下运行：
//   node --conditions=source --experimental-strip-types learning/day2/sider-bot-sim.ts
//   node --conditions=source --experimental-strip-types learning/day2/sider-bot-sim.ts --crash   # 回答途中崩溃，再重启
//
// 模拟的世界：
//   - 聊天平台（Telegram/Slack/X 之类）会把消息以 webhook 推给我们，每条消息有平台侧唯一 ID，
//     而且平台会"至少一次"投递——同一条消息可能推两次。
//   - 一个 thread（私聊/群聊/帖子）对应 bot 里的一个 conversation。
//   - 用户会在 bot 思考时连发消息。
//
// 骨架已经能跑。今天的任务是读懂它，然后完成文件末尾的 TODO（见 learning/day2/README.md 的「动手」部分）。
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	type ConversationId,
	createRegistry,
	defineDoc,
	defineExtension,
	defineTool,
	Harness,
	section,
} from "../../src/index.ts";
import { openNodeSqliteStorage } from "../../src/storage/sqlite/node.ts";

const context = BACKGROUND_CONTEXT;
const crash = process.argv.includes("--crash");
const dbPath = join(tmpdir(), "sider-bot-sim.sqlite");
if (!process.env.SIDER_BOT_SECOND_RUN && existsSync(dbPath)) rmSync(dbPath);

// ---------- 假模型：回显最后一条用户消息；第一次回答可以人为放慢 ----------
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);
let slowFirst = true;
faux.setResponses(
	Array.from({ length: 50 }, () => async (ctx: { messages: { role: string; content: unknown }[] }) => {
		if (slowFirst) {
			slowFirst = false;
			await new Promise((r) => setTimeout(r, 300));
			if (crash && !process.env.SIDER_BOT_SECOND_RUN) {
				console.log("💥 模型回答途中进程崩溃");
				process.exit(1);
			}
		}
		const users = ctx.messages.filter((m) => m.role === "user");
		const last = users.at(-1)?.content;
		const text = typeof last === "string" ? last : JSON.stringify(last);
		return fauxAssistantMessage(`[bot] 收到（共看到 ${users.length} 条用户消息），最后一条：${text}`);
	}),
);

// ---------- Bot 的持久状态：thread → conversation 映射（Session 级文档） ----------
const Threads = defineDoc<{ map: Record<string, string> }>({
	kind: "siderbot.threads",
	version: 1,
	scope: "session",
	initial: () => ({ map: {} }),
	checkpointWhen: ({ deltasSinceBase }) => deltasSinceBase >= 100,
});

// ---------- Bot 的能力：人设 + 一个工具 ----------
const BotPersona = defineExtension({
	name: "siderbot.persona",
	sections: [section("persona", () => "你是 Sider Bot，一个永远在线、简洁友好的助手。", { tag: false })],
	tools: [
		defineTool({
			name: "now",
			description: "返回当前时间",
			parameters: obj({ tz: str() }),
			execute: async () => ({ output: [{ type: "text", text: new Date().toISOString() }] }),
		}),
	],
});
const registry = createRegistry();
registry.install(BotPersona);
const MODEL = { provider: "faux", modelId: "faux-1" } as const;

const harness = await Harness.open(await openNodeSqliteStorage(dbPath), { models, registry }, context);
harness.resume(); // 继续上一个进程没跑完的工作（Day 1 学过）

/** 找到或创建 thread 对应的 conversation。 */
async function conversationFor(threadId: string): Promise<ConversationId> {
	const existing = (await harness.snapshot(Threads, context))?.map[threadId];
	if (existing !== undefined) return existing as ConversationId;
	// 思考题 D2-Q7：这里是"先查再建"，两个 commit。崩溃或并发时会出什么问题？
	const created = await harness.createConversation(
		{
			ownership: { kind: "ownerless" },
			agent: { model: MODEL, extensions: [BotPersona] },
			init: async (tx, id) => {
				(await tx.doc(Threads)).map[threadId] = id;
			},
		},
		context,
	);
	return created.id;
}

/** 平台 webhook 入口：一条消息进来。 */
type PlatformMessage = { messageId: string; threadId: string; user: string; text: string };
async function onPlatformMessage(msg: PlatformMessage) {
	const conversation = (await harness.conversation(await conversationFor(msg.threadId), context))!;
	const submission = await conversation.submit(
		{
			type: "input",
			content: `${msg.user}: ${msg.text}`,
			// TODO(你) D2-1：平台重复投递时，怎样保证只回答一次？（提示：README「Persist and Resume」）
			// TODO(你) D2-2：bot 正忙时，这条消息应该 steer 还是 followUp？写下你给 Sider Bot 定的规则并实现。
			entry: { kind: "chat.message", data: { user: msg.user, text: msg.text, messageId: msg.messageId } },
		},
		context,
	);
	return submission;
}

// ---------- 模拟一段真实流量 ----------
if (!process.env.SIDER_BOT_SECOND_RUN) {
	const a = await onPlatformMessage({ messageId: "m1", threadId: "dm-alice", user: "alice", text: "你好，今天几号？" });
	// bot 还在思考时，alice 又发了一条；同时平台把 m1 重复推送了一次
	const b = await onPlatformMessage({ messageId: "m2", threadId: "dm-alice", user: "alice", text: "顺便说下我在上海" });
	const dup = await onPlatformMessage({ messageId: "m1", threadId: "dm-alice", user: "alice", text: "你好，今天几号？" });
	const c = await onPlatformMessage({ messageId: "m3", threadId: "group-dev", user: "bob", text: "大家好" });
	for (const [name, s] of [["m1", a], ["m2", b], ["m1(重复)", dup], ["m3", c]] as const) {
		const r = await s.wait(context);
		console.log(`${name} →`, r.status, r.status === "unanswered" ? r.reason : "");
	}
} else {
	console.log("♻️ 第二次启动：不提交新消息，只看上次没回答完的会怎样");
	for (const thread of ["dm-alice"]) {
		const id = (await harness.snapshot(Threads, context))?.map[thread];
		if (id) await (await harness.conversation(id as ConversationId, context))!.waitForIdle(context);
	}
}

// ---------- 打印每个 thread 的记录 ----------
const threads = (await harness.snapshot(Threads, context))?.map ?? {};
for (const [thread, id] of Object.entries(threads)) {
	const conversation = (await harness.conversation(id as ConversationId, context))!;
	const page = await conversation.entries({}, 50, undefined, context);
	console.log(`\n# ${thread}（conversation ${id}）`);
	for (const e of [...page.items].reverse()) {
		const m = e.model?.[0] as { role?: string; content?: unknown } | undefined;
		const content = Array.isArray(m?.content)
			? m.content.map((p: { text?: string }) => p.text ?? "").join("")
			: (m?.content ?? "");
		console.log(`  ${e.kind.padEnd(18)} ${String(content).slice(0, 80)}`);
	}
}
console.log("\n用量：", JSON.stringify(await harness.usage(context)));
await harness.close(context);

// ======================= 今天的 TODO =======================
// D2-1  requestId 去重：重复的 m1 不应产生第二次回答。
// D2-2  忙碌策略：定义并实现 Sider Bot 的 steer / followUp 规则（例如"同一用户 10 秒内连发 → steer"）。
// D2-3  崩溃恢复：运行 `--crash`，再用 SIDER_BOT_SECOND_RUN=1 重跑一次，m1 最终被回答了吗？回答了几次？
// D2-4  conversationFor 的竞态：同一个新 thread 的两条消息同时到达，会建出两个 conversation 吗？怎么修？
// D2-5  （选做）加一个后台子 Agent 工具 "research"，参考 test/examples/22-subagent-background.ts。
