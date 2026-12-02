// D1 崩溃实验室：用真实的进程崩溃（process.exit）观察 pi-durable 怎么恢复。
//
// 在 packages/durable 目录下运行：
//   node --conditions=source --experimental-strip-types learning/day1/crash-lab.ts <实验名>
//
// 实验名：
//   naive      扣款后、提交前崩溃一次。先预测：会重复扣款吗？
//   fixed      【你来实现】修好 naive，让"外部扣款"恰好发生一次
//   crashloop  每次进入 phase 都崩溃。先预测：会无限重启吗？最后是什么结局？
//   sleepy     在 phase 中间 await 一个 3 秒的内存定时器，期间崩溃一次。先预测：总共等了多久？
//   sleepy-fixed 【你来实现】用 sleepUntil 改写 sleepy，让截止时间在重启后保持不变
//
// 结构：父进程（orchestrator）反复拉起子进程（worker），直到子进程正常退出。
// 子进程打开同一个 SQLite 文件，任务崩溃后由下一个子进程接着跑。
// "外部服务"用一个 JSON 文件模拟（ledger），它和 SQLite 是两个系统，就像真实的支付网关。
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask, Harness, type TaskId } from "../../src/index.ts";
import { openNodeSqliteStorage } from "../../src/storage/sqlite/node.ts";

const context = BACKGROUND_CONTEXT;
const experiment = process.argv[2] ?? "naive";
const dir = join(tmpdir(), `pi-durable-crash-lab-${experiment}`);
const dbPath = join(dir, "session.sqlite");
const ledgerPath = join(dir, "ledger.json"); // 模拟的外部系统
const statePath = join(dir, "lab.json"); // 实验控制信息：任务 ID、已崩溃次数

// ---------- 模拟的外部系统 ----------
type Ledger = { charges: { key: string; amount: number; at: number }[]; log: string[] };
const readLedger = (): Ledger =>
	existsSync(ledgerPath) ? JSON.parse(readFileSync(ledgerPath, "utf8")) : { charges: [], log: [] };
const writeLedger = (ledger: Ledger) => writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2));
/** 一个"不幂等"的支付网关：每调一次就扣一次钱。 */
const chargeCard = (amount: number, key: string) => {
	const ledger = readLedger();
	ledger.charges.push({ key, amount, at: Date.now() });
	writeLedger(ledger);
};
const log = (line: string) => {
	const ledger = readLedger();
	ledger.log.push(`${new Date().toISOString().slice(11, 23)} ${line}`);
	writeLedger(ledger);
	console.log(`  [worker ${process.pid}] ${line}`);
};

// ---------- 崩溃控制 ----------
type LabState = { taskId?: string; crashes: number };
const readLab = (): LabState => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { crashes: 0 });
const writeLab = (state: LabState) => writeFileSync(statePath, JSON.stringify(state));
/** 在这里模拟进程被 kill -9 / OOM / 部署时被杀：不清理、不 close，直接退出。 */
const crashHere = (where: string, times: number) => {
	const lab = readLab();
	if (lab.crashes >= times) return;
	writeLab({ ...lab, crashes: lab.crashes + 1 });
	log(`💥 在「${where}」崩溃（第 ${lab.crashes + 1} 次）`);
	process.exit(1);
};

const abort = (_task: unknown, runtime: any, ctx: typeof context) =>
	runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx);

// ---------- 实验 1：naive ----------
const NaivePayment = defineTask<{ amount: number }, { phase: "charge" }, string>({
	name: "lab.naive-payment",
	version: 1,
	initial: () => ({ phase: "charge" }),
	phases: {
		charge: async (task, runtime, ctx) => {
			log("进入 charge phase，调用支付网关");
			chargeCard(task.input.amount, `naive-${task.id}`);
			crashHere("扣款之后、提交之前", 1);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: "paid" } }), ctx);
		},
	},
	abort,
});

// ---------- 实验 2：fixed（你来实现） ----------
// 目标：同样在"扣款之后、提交之前"崩溃一次，但 ledger 里只有 1 笔扣款。
// 约束：不许修改 chargeCard 的行为来"假装"幂等之外的手段——
//       真实网关通常支持幂等键（Idempotency-Key），你可以把 chargeCard 改成按 key 去重，
//       但 key 从哪里来、什么时候持久化，才是这道题的核心。
// 线索：spec §5.2 Effect sandwich；test/examples/11-tasks.ts、12-recovery.ts；runtime.memo
const FixedPayment = defineTask<{ amount: number }, { phase: "charge" }, string>({
	name: "lab.fixed-payment",
	version: 1,
	initial: () => ({ phase: "charge" }),
	phases: {
		charge: async () => {
			throw new Error("TODO(你)：实现 fixed 实验。提示：至少需要两个 phase。");
		},
	},
	abort,
});

// ---------- 实验 3：crashloop ----------
const CrashLoop = defineTask<null, { phase: "boom" }, string>({
	name: "lab.crashloop",
	version: 1,
	initial: () => ({ phase: "boom" }),
	phases: {
		boom: async (task) => {
			log(`进入 boom phase，restarts=${task.restarts ?? 0}`);
			crashHere("boom phase", Number.POSITIVE_INFINITY);
		},
	},
	abort,
});

// ---------- 实验 4：sleepy ----------
const Sleepy = defineTask<null, { phase: "wait" }, string>({
	name: "lab.sleepy",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		wait: async (task, runtime, ctx) => {
			const deadline = runtime.now() + 3000;
			log(`进入 wait phase，计算出的截止时间 = ${new Date(deadline).toISOString().slice(11, 23)}`);
			setTimeout(() => crashHere("等待途中", 1), 1500);
			await new Promise((r) => setTimeout(r, 3000)); // ❌ phase 中间的内存等待
			log("等待结束");
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: "woke" } }), ctx);
		},
	},
	abort,
});

// ---------- 实验 5：sleepy-fixed（你来实现） ----------
// 目标：同样在等待途中崩溃一次，但"真正醒来的时间"仍然≈第一次进入时 +3 秒。
// 线索：spec §5.6；README「Sleeping and Waking Up」；12-recovery.ts 的 sleepUntil
const SleepyFixed = defineTask<null, { phase: "start" }, string>({
	name: "lab.sleepy-fixed",
	version: 1,
	initial: () => ({ phase: "start" }),
	phases: {
		start: async () => {
			throw new Error("TODO(你)：实现 sleepy-fixed 实验。提示：截止时间要放进 checkpoint。");
		},
	},
	abort,
});

const experiments = {
	naive: { task: NaivePayment, input: { amount: 42 } },
	fixed: { task: FixedPayment, input: { amount: 42 } },
	crashloop: { task: CrashLoop, input: null },
	sleepy: { task: Sleepy, input: null },
	"sleepy-fixed": { task: SleepyFixed, input: null },
} as const;

// ---------- worker：打开 Harness，创建或继续任务，等它结束 ----------
async function worker() {
	const spec = experiments[experiment as keyof typeof experiments];
	const registry = createRegistry();
	registry.install(defineExtension({ name: "crash-lab", tasks: [spec.task as any] }));
	const harness = await Harness.open(await openNodeSqliteStorage(dbPath), { models: createModels(), registry }, context);
	let { taskId } = readLab();
	if (taskId === undefined) {
		const root = await harness.root(context);
		taskId = await root.commit(
			(tx) => tx.createTask(spec.task as any, spec.input as any, { ownership: { kind: "conversation" } }),
			context,
		);
		writeLab({ ...readLab(), taskId });
		log(`创建任务 ${taskId}`);
	} else {
		const record = await harness.getTask(taskId as TaskId<unknown>, context);
		log(`重新打开，任务状态 = ${JSON.stringify(record?.state)}`);
	}
	const settled = await harness.waitForTask(taskId as TaskId<unknown>, context);
	log(`任务结束：${JSON.stringify(settled.state.outcome)}`);
	await harness.close(context);
}

// ---------- orchestrator ----------
function orchestrate() {
	if (!(experiment in experiments)) {
		console.error(`未知实验：${experiment}。可选：${Object.keys(experiments).join(", ")}`);
		process.exit(2);
	}
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	console.log(`▶ 实验 ${experiment}，数据目录 ${dir}`);
	const started = Date.now();
	for (let run = 1; run <= 10; run++) {
		console.log(`— 第 ${run} 次启动进程 —`);
		const child = spawnSync(
			process.execPath,
			["--conditions=source", "--experimental-strip-types", "--no-warnings", fileURLToPath(import.meta.url), experiment],
			{ stdio: "inherit", env: { ...process.env, CRASH_LAB_WORKER: "1" } },
		);
		if (child.status === 0) break;
	}
	const ledger = readLedger();
	console.log(`\n■ 结果：外部扣款 ${ledger.charges.length} 笔；总耗时 ${Date.now() - started} ms`);
	console.log("  请把「预测」和「结果」写进 learning/answers/day1.md");
}

if (process.env.CRASH_LAB_WORKER === "1") await worker();
else orchestrate();
