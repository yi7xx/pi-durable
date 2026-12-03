// journey.ts 用的打印工具：
//   watchStorage()  包住 Storage，把每次 commit 交给存储的写入翻译成人话打印出来
//   dumpDatabase()  直接用 SQL 读 SQLite 文件，打印每张表里现在有什么
import { DatabaseSync } from "node:sqlite";
import type { Storage } from "../../src/index.ts";

export const clock = (ms: number) => {
	const date = new Date(ms);
	return `${date.toTimeString().slice(0, 8)}.${String(date.getMilliseconds()).padStart(3, "0")}`;
};
export const short = (value: unknown, max = 100) => {
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
	return text.length > max ? `${text.slice(0, max)}…` : text;
};

const DOC_NAMES: Record<string, string> = {
	"pi.live": "正在进行的运行",
	"pi.inbox": "排队的消息",
	"pi.usage": "花费统计",
	"pi.provider": "模型会话标识",
	"pi.agent": "模型和工具配置",
	"bot.outbound": "待投递的回复",
};
const TASK_STATUS: Record<string, string> = {
	pending: "等待执行",
	running: "执行中",
	sleeping: "睡眠中",
	waiting: "等子任务",
	completing: "收尾中",
	terminal: "已结束",
};
const SUBMISSION_STATUS: Record<string, string> = { queued: "排队中", placed: "已放进对话", done: "已回答", unanswered: "未回答" };

export const entryText = (entry: any): string => {
	if (entry.kind === "pi.system") return "（系统提示词 / 工具列表）";
	const message = entry.model?.[0];
	if (message === undefined) return short(entry.data);
	if (typeof message.content === "string") return message.content;
	return (message.content ?? [])
		.map((part: any) =>
			part.type === "text"
				? part.text
				: part.type === "toolCall"
					? `[调用工具 ${part.name}(${short(part.arguments, 60)})]`
					: `[${part.type}]`,
		)
		.join(" ");
};

const docKinds = new Map<number, string>();
const docName = (id: number) => {
	const kind = docKinds.get(id);
	return kind === undefined ? `文档 #${id}` : `文档 #${id} ${kind}（${DOC_NAMES[kind] ?? "自定义"}）`;
};

/** 一条写入（StorageWrite）对应 SQLite 里的哪张表、做了什么。 */
export function describeWrite(write: any): string {
	switch (write.type) {
		case "conversation":
			return `[conversations]       新建对话 #${write.value.id}`;
		case "entry":
			return `[entries]             追加 #${write.value.id} ${write.value.kind}「${short(entryText(write.value), 50)}」`;
		case "submission": {
			const s = write.value;
			return `[submissions]         #${s.id} → ${s.status}（${SUBMISSION_STATUS[s.status] ?? ""}）${s.requestId ? ` requestId=${s.requestId}` : ""}`;
		}
		case "task": {
			const t = write.value;
			const state = t.state;
			let detail = `checkpoint=${short(state.checkpoint, 60)}`;
			if (state.status === "sleeping") detail = `睡到 ${clock(state.until)}，醒来走 ${short(state.checkpoint, 40)}`;
			if (state.status === "waiting") detail = `等任务 ${JSON.stringify(state.on)}，之后走 ${short(state.checkpoint, 40)}`;
			if (state.status === "terminal") detail = `结局=${short(state.outcome, 60)}`;
			const restarts = t.restarts ? `  ⚠️ 被崩溃打断 ${t.restarts} 次` : "";
			return `[tasks]               #${t.id} ${t.kind} → ${state.status}（${TASK_STATUS[state.status] ?? ""}）${detail}${restarts}`;
		}
		case "document.create":
			docKinds.set(write.record.id, write.record.kind);
			return `[documents]           新建${docName(write.record.id)} = ${short(write.content.value, 60)}`;
		case "document.change": {
			const content = write.content;
			const shown = content.kind === "base" ? `整份写入 ${short(content.value, 60)}` : `增量 ${short(content.ops ?? content, 60)}`;
			return `[document_revisions]  ${docName(write.id)} ${shown}`;
		}
		default:
			return `${write.type} ${short(write, 80)}`;
	}
}

export const log = {
	quiet: false,
	commits: 0,
};

/** 包一层 Storage：每次 Session 把 commit 交给存储时，原样打印出来。 */
export function watchStorage(inner: Storage, label: string): Storage {
	return new Proxy(inner, {
		get(target, property) {
			const value = Reflect.get(target, property, target);
			if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
			return async (batches: readonly (readonly unknown[])[], receive: (index: number, seq: number) => void, ctx: unknown) => {
				if (!log.quiet) {
					const merged = batches.length > 1 ? `（${batches.length} 个 commit 合并成一次写盘：group commit）` : "";
					for (const batch of batches) {
						log.commits++;
						console.log(`   ${label} 💾 commit：${batch.length} 条写入，同一个 SQLite 事务${merged}`);
						for (const write of batch) {
							let line: string;
							try {
								line = describeWrite(write);
							} catch {
								line = short(write, 120); // 打印出错绝不能影响写盘
							}
							console.log(`         ${line}`);
						}
					}
				}
				const result = await (value as Function).call(target, batches, receive, ctx);
				if (!log.quiet) console.log(`         ✅ 已落盘`);
				return result;
			};
		},
	});
}

/** 不经过 durable，直接用 SQL 读数据库文件：这才是磁盘上真正有的东西。 */
export function dumpDatabase(path: string, title: string) {
	const db = new DatabaseSync(path, { readOnly: true });
	const all = (sql: string) => db.prepare(sql).all() as any[];
	const parse = (text: string) => JSON.parse(text);
	console.log(`\n   ┌─ 📦 ${title}：直接用 SQL 查 ${path.split("/").pop()} ─────────────`);

	console.log(`   │ submissions（每次投递一行）`);
	for (const row of all("select id, request_id, status, record from submissions order by id"))
		console.log(`   │   #${row.id}  request_id=${row.request_id}  status=${row.status}  answer=${parse(row.record).answer ?? "-"}`);

	console.log(`   │ tasks（每个任务一行，record 里是完整状态和存档）`);
	for (const row of all("select id, kind, status, record from tasks order by id")) {
		const record = parse(row.record);
		const state = record.state;
		let detail = state.checkpoint !== undefined ? `checkpoint=${short(state.checkpoint, 50)}` : `outcome=${short(state.outcome, 50)}`;
		if (state.status === "sleeping") detail += ` until=${clock(state.until)}`;
		const restarts = record.restarts ? ` restarts=${record.restarts}` : "";
		console.log(`   │   #${row.id}  ${row.kind.padEnd(14)} ${row.status.padEnd(9)} ${detail}${restarts}`);
	}

	console.log(`   │ entries（对话记录，只追加不修改；commit_seq = 哪次 commit 写的）`);
	for (const row of all("select id, commit_seq, record from entries order by id")) {
		const entry = parse(row.record);
		console.log(`   │   #${String(row.id).padEnd(3)} seq=${String(row.commit_seq).padEnd(3)} ${entry.kind.padEnd(15)}「${short(entryText(entry), 50)}」`);
	}

	console.log(`   │ documents + document_revisions（文档 = 一个 base + 后续增量）`);
	for (const doc of all("select id, kind from documents where kind not in ('pi.provider', 'pi.agent', 'pi.usage') order by id")) {
		const revisions = all(`select seq, kind, content from document_revisions where document_id = ${doc.id} order by seq`);
		const latest = revisions.at(-1);
		const shown = latest === undefined ? "（还没有内容）" : `最新一版 seq=${latest.seq} ${latest.kind}: ${short(latest.content, 60)}`;
		console.log(`   │   #${doc.id} ${doc.kind.padEnd(13)} 共 ${revisions.length} 版，${shown}`);
	}

	const meta = all("select next_id, next_seq from durable_metadata")[0];
	console.log(`   │ durable_metadata：下一个 ID=${meta?.next_id}，下一个 commit 序号=${meta?.next_seq}`);
	console.log(`   └────────────────────────────────────────────────────────────`);
	db.close();
}
