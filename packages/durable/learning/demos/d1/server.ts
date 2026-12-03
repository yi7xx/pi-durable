// D1 演示：带 UI 的 Sider Bot 崩溃恢复实验台。
//
// 在 packages/durable 目录下运行：
//   node --conditions=source --experimental-strip-types --no-warnings learning/demos/d1/server.ts
// 然后打开 http://localhost:4100
//
// 结构（两个进程）：
//   server.ts（本文件，监督进程）：网页 UI、模拟飞书、读数据库给 UI 看、启动/kill Bot。它自己永远不死。
//   bot.ts（Bot 进程）：真正跑 pi-durable 的进程。UI 上点 kill -9，杀的就是它。
//
// 数据在系统临时目录的 pi-durable-d1/ 下（见下方 DATA）。每次启动 server.ts 都会清空重来。
import { type ChildProcess, fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, openSync, readSync, closeSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 4100);
const DATA = process.env.D1_DATA ?? join(tmpdir(), "pi-durable-d1");
const dbPath = join(DATA, "bot.sqlite");
const eventsPath = join(DATA, "events.jsonl");
const feishuPath = join(DATA, "feishu.json");
const crashPath = join(DATA, "crash.json");

// ═══════════════════════ 状态 ═══════════════════════

type Webhook = { messageId: string; text: string; t: number; acked: boolean; sends: number };
const state = {
	bot: { status: "stopped" as "stopped" | "starting" | "running", pid: undefined as number | undefined },
	autoRestart: true,
	inspect: "off" as "off" | "inspect" | "inspect-brk",
	webhooks: [] as Webhook[],
	nextMessage: 1,
};
let child: ChildProcess | undefined;
let restartTimer: NodeJS.Timeout | undefined;
const stopping = new WeakSet<ChildProcess>();

const readJson = (path: string, fallback: any) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback);
const armed = (): string[] => readJson(crashPath, { armed: [] }).armed;

/** 监督进程自己的事件（飞书重发、进程退出），和 Bot 的事件写进同一个时间线。 */
function note(kind: string, text: string, extra: Record<string, unknown> = {}) {
	writeFileSync(eventsPath, `${JSON.stringify({ t: Date.now(), pid: 0, kind, text, ...extra })}\n`, { flag: "a" });
}

function reset() {
	stopBot();
	rmSync(DATA, { recursive: true, force: true });
	mkdirSync(DATA, { recursive: true });
	writeFileSync(crashPath, JSON.stringify({ armed: [] }));
	writeFileSync(eventsPath, "");
	state.webhooks = [];
	state.nextMessage = 1;
	eventsOffset = 0;
	events.length = 0;
	closeDb();
}

// ═══════════════════════ Bot 进程管理 ═══════════════════════

function startBot() {
	if (child !== undefined) return;
	clearTimeout(restartTimer);
	const execArgv = ["--conditions=source", "--experimental-strip-types", "--no-warnings"];
	if (state.inspect === "inspect") execArgv.push("--inspect=9230");
	if (state.inspect === "inspect-brk") execArgv.push("--inspect-brk=9230");
	state.bot = { status: "starting", pid: undefined };
	const proc = fork(join(here, "bot.ts"), [], { execArgv, env: { ...process.env, D1_DATA: DATA }, stdio: "inherit" });
	child = proc;
	state.bot.pid = proc.pid;
	proc.on("message", (message: any) => {
		if (message.type === "ready") {
			state.bot.status = "running";
			// 真实的飞书：没收到 200 的 webhook，会一直重发，直到收到为止。
			for (const webhook of state.webhooks.filter((w) => !w.acked)) {
				note("feishu-retry", `飞书：${webhook.messageId} 一直没收到 200，重发 webhook`, { messageId: webhook.messageId });
				sendWebhook(webhook);
			}
		}
		if (message.type === "ack") {
			const webhook = state.webhooks.find((w) => w.messageId === message.messageId);
			if (webhook) webhook.acked = true;
		}
		broadcast();
	});
	proc.on("exit", (code, signal) => {
		if (stopping.has(proc)) return; // 清空重来时由我们自己停掉的，不算崩溃
		if (child === proc) child = undefined;
		state.bot = { status: "stopped", pid: undefined };
		note("exit", signal === "SIGKILL" ? `进程 ${proc.pid} 被 kill -9` : `进程 ${proc.pid} 退出（${signal ?? code}）`, { exitPid: proc.pid });
		if (state.autoRestart && signal === "SIGKILL") {
			note("info", `自动重启：1.5 秒后拉起新的 Bot 进程（就像 systemd / k8s）`);
			restartTimer = setTimeout(startBot, 1500);
		}
		broadcast();
	});
	broadcast();
}

function stopBot() {
	clearTimeout(restartTimer);
	if (child !== undefined) {
		const proc = child;
		child = undefined;
		stopping.add(proc);
		proc.kill("SIGKILL");
	}
}

function sendWebhook(webhook: Webhook) {
	webhook.sends++;
	if (state.bot.status !== "running" || child === undefined) return;
	child.send({ type: "webhook", messageId: webhook.messageId, text: webhook.text });
}

// ═══════════════════════ 读数据库：不经过 durable，直接 SQL ═══════════════════════

let db: DatabaseSync | undefined;
let lastVersion = -1;
let snapshot: unknown = null;
function closeDb() {
	db?.close();
	db = undefined;
	lastVersion = -1;
	snapshot = null;
}
function readDb(): boolean {
	if (!existsSync(dbPath)) return false;
	try {
		db ??= new DatabaseSync(dbPath, { readOnly: true });
		const version = (db.prepare("PRAGMA data_version").get() as any).data_version;
		const tables = (db.prepare("select name from sqlite_master where type='table'").all() as any[]).map((t) => t.name);
		if (!tables.includes("tasks")) return false;
		const counts = (db.prepare("select next_seq from durable_metadata").get() as any)?.next_seq;
		const key = `${version}:${counts}`;
		if (key === String(lastVersion)) return false;
		lastVersion = key as any;
		const all = (sql: string) => db!.prepare(sql).all() as any[];
		const parse = (row: any) => ({ ...row, record: JSON.parse(row.record) });
		snapshot = {
			submissions: all("select id, conversation_id, request_id, status, record from submissions order by id").map(parse),
			tasks: all("select id, kind, status, record from tasks order by id").map(parse),
			entries: all("select id, conversation_id, commit_seq, record from entries order by id").map(parse),
			documents: all("select id, kind, scope_kind, owner_id from documents order by id").map((doc) => ({
				...doc,
				revisions: all(`select seq, kind, version, content from document_revisions where document_id = ${doc.id} order by seq`).map(
					(rev) => ({ ...rev, content: JSON.parse(rev.content) }),
				),
			})),
			meta: all("select next_id, next_seq from durable_metadata")[0],
		};
		return true;
	} catch {
		closeDb();
		return false;
	}
}

// ═══════════════════════ 读事件日志 ═══════════════════════

const events: any[] = [];
let eventsOffset = 0;
function readEvents(): any[] {
	if (!existsSync(eventsPath)) return [];
	const size = statSync(eventsPath).size;
	if (size <= eventsOffset) return [];
	const fd = openSync(eventsPath, "r");
	const buffer = Buffer.alloc(size - eventsOffset);
	readSync(fd, buffer, 0, buffer.length, eventsOffset);
	closeSync(fd);
	const text = buffer.toString("utf8");
	const end = text.lastIndexOf("\n");
	if (end < 0) return [];
	eventsOffset += Buffer.byteLength(text.slice(0, end + 1));
	const fresh = text
		.slice(0, end)
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line));
	events.push(...fresh);
	return fresh;
}

// ═══════════════════════ UI 推送（SSE） ═══════════════════════

const clients = new Set<ServerResponse>();
function publicState() {
	return {
		bot: state.bot,
		autoRestart: state.autoRestart,
		inspect: state.inspect,
		armed: armed(),
		webhooks: state.webhooks,
		feishu: readJson(feishuPath, { sent: [] }).sent,
	};
}
function push(res: ServerResponse, type: string, data: unknown) {
	res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
}
function broadcast() {
	for (const res of clients) push(res, "state", publicState());
}
setInterval(() => {
	const fresh = readEvents();
	if (fresh.length > 0) {
		for (const res of clients) push(res, "events", fresh);
		broadcast();
	}
	if (readDb()) for (const res of clients) push(res, "db", snapshot);
}, 150);

// ═══════════════════════ HTTP ═══════════════════════

const body = async (req: any): Promise<any> => {
	let text = "";
	for await (const chunk of req) text += chunk;
	return text ? JSON.parse(text) : {};
};

createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	if (url.pathname === "/") {
		res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
		res.end(readFileSync(join(here, "ui.html")));
		return;
	}
	if (url.pathname === "/events") {
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
		clients.add(res);
		req.on("close", () => clients.delete(res));
		push(res, "init", events);
		push(res, "state", publicState());
		if (snapshot) push(res, "db", snapshot);
		return;
	}
	if (req.method === "POST") {
		const input = await body(req);
		switch (url.pathname) {
			case "/api/send": {
				const webhook: Webhook = { messageId: `om_${String(state.nextMessage++).padStart(3, "0")}`, text: String(input.text), t: Date.now(), acked: false, sends: 0 };
				state.webhooks.push(webhook);
				note("user", `用户在群里发：「${webhook.text}」→ 飞书推送 webhook ${webhook.messageId}`, { messageId: webhook.messageId });
				if (state.bot.status !== "running") note("info", `Bot 现在不在线。飞书会在 Bot 恢复后重发这条 webhook`);
				sendWebhook(webhook);
				break;
			}
			case "/api/resend": {
				const webhook = state.webhooks.find((w) => w.messageId === input.messageId);
				if (webhook) {
					note("feishu-retry", `飞书：重发 webhook ${webhook.messageId}（模拟网络抖动导致的重复推送）`, { messageId: webhook.messageId });
					sendWebhook(webhook);
				}
				break;
			}
			case "/api/kill":
				if (child) {
					note("info", `你按下了 kill -9`);
					child.kill("SIGKILL");
				}
				break;
			case "/api/start":
				startBot();
				break;
			case "/api/arm": {
				const crash = readJson(crashPath, { armed: [] });
				crash.armed = input.on ? [...new Set([...crash.armed, input.point])] : crash.armed.filter((p: string) => p !== input.point);
				writeFileSync(crashPath, JSON.stringify(crash));
				break;
			}
			case "/api/settings":
				if (typeof input.autoRestart === "boolean") state.autoRestart = input.autoRestart;
				if (input.inspect) state.inspect = input.inspect;
				break;
			case "/api/reset":
				reset();
				for (const res of clients) push(res, "reset", {});
				startBot();
				break;
		}
		broadcast();
		res.writeHead(200, { "content-type": "application/json" });
		res.end("{}");
		return;
	}
	res.writeHead(404);
	res.end();
}).listen(PORT, () => {
	console.log(`\n  D1 实验台已启动：http://localhost:${PORT}`);
	console.log(`  数据目录：${DATA}\n`);
});

reset();
startBot();
