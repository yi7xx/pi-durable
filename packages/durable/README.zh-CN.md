# @earendil-works/pi-durable

> **实验性。** API 可能在版本之间变更，且不会事先通知。

一个支持持久化的智能体运行框架。对话、模型轮次、工具调用和应用自有状态都会先提交到存储，再对外显示。进程在轮次中途退出后，重新打开存储即可从中断处继续。如果退出时有模型请求正在进行，该请求会计为一次失败尝试并重试。若它反复导致进程退出，重试最终会停止。详见[持久化与恢复](#持久化与恢复)。

模型访问由 [`@earendil-works/pi-ai`](../ai/README.md) 提供，文档状态由 `@earendil-works/chord` 管理。

## 目录

- [安装](#安装)
- [快速开始](#快速开始)
- [基本概念](#基本概念)
- [持久化与恢复](#持久化与恢复)
- [扩展](#扩展)
- [工具](#工具)
- [代码模式](#代码模式)
- [系统提示词](#系统提示词)
- [按对话配置智能体](#按对话配置智能体)
- [设置](#设置)
- [环境](#环境)
- [重新加载](#重新加载)
- [订阅对话](#订阅对话)
- [繁忙的对话](#繁忙的对话)
- [重置与交接](#重置与交接)
- [压缩](#压缩)
- [钩子](#钩子)
- [创建其他对话和分叉](#创建其他对话和分叉)
- [中止和子智能体](#中止和子智能体)
- [子任务](#子任务)
- [任务图](#任务图)
- [自定义状态](#自定义状态)
- [用量与成本](#用量与成本)
- [存储](#存储)
- [错误](#错误)
- [示例](#示例)
- [设计文档](#设计文档)

## 安装

```bash
npm install @earendil-works/pi-durable @earendil-works/pi-ai @earendil-works/chord
```

## 快速开始

```typescript
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { AssistantEntry, createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";

const context = BACKGROUND_CONTEXT;

const models = createModels();
models.setProvider(openaiProvider()); // reads OPENAI_API_KEY

const harness = await Harness.open(new MemoryStorage(), { models, registry: createRegistry() }, context);
const root = await harness.root(context, { agent: { model: { provider: "openai", modelId: "gpt-6-sol" } } });

const submission = await root.submit({ type: "input", content: "What is the capital of France?" }, context);
const settled = await submission.wait(context);
if (settled.status === "done" && settled.type === "input") {
	const answer = await root.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
	console.log(answer?.model?.[0]);
}
await harness.close(context);
```

这段代码依次打开会话层、提交输入并读取回答。

- `Harness.open()` 在指定的存储后端上打开一个会话层（Session）。`MemoryStorage` 将所有数据保存在内存中。
- `root()` 返回根对话，首次调用时按指定的智能体配置创建。对话记录由不可变的条目组成。
- `submit()` 持久化受理输入并返回一个 `Submission`。内置生成任务调用模型，并将回答追加到对话记录。
- `wait()` 在输入得到回答（`done`）或处理失败（`unanswered`，附带原因）时返回。

每次异步调用都接收一个 Chord `Context`，其中携带取消信号和当前的 `TelemetrySpan`。`BACKGROUND_CONTEXT` 不会取消，且使用空操作 span。根适配器由 Harness 持有，`Context` 里不保存适配器。取消等待只会结束这次等待，相关工作会继续进行。

`HarnessOptions.identity` 决定模型请求向提供商声明的应用身份，类型为 pi-ai 的 `ClientIdentity`。它在 `DEFAULT_HARNESS_IDENTITY` 的基础上合并，默认值为 `{ attribution: PI_ATTRIBUTION }`，会在 OpenRouter、NVIDIA NIM 和 OpenCode 的归属标识请求头中使用 pi 作为名称。生成、压缩、钩子和工具都会使用这个身份，优先于宿主创建 `Models` 时配置的身份。可以传入自己的应用标识，例如 `{ attribution: { name: "my-app", url: "https://my-app.example" } }`，或传入 `{ attribution: null }` 省略归属标识。

`HarnessOptions.telemetry` 接收由宿主持有的 `@earendil-works/pi-telemetry` 的 `TelemetryContext`，可选用 `propagation`（追踪上下文传播）和 `metrics`（指标）能力。省略时，遥测为空操作。从包根入口导出的 `DURABLE_TELEMETRY_SCHEMA` 记录了带类型的 span、事件和指标。属性仅包含 ID 与控制元数据，消息、参数和结果通过相应 ID 在对话记录中查找。

- `pi.durable.submit` 覆盖公开的提交调用及其提交操作。对于 `admit(tx, draft)`，它只覆盖受理过程，此时 `result` 要等调用方的提交写入存储后才确定，提交事件会发送到该提交的上下文。每条输入都会开始一条新的根追踪，并链接到调用方当前的 span。写入操作则在调用方的 span 下创建子 span。重复使用 `requestId` 会保留原有的提交请求和追踪载体。压缩写入等内部受理操作直接在其阶段 span 上发出事件，无需创建 submit span。
- `pi.durable.phase` 覆盖每个任务的一次运行或中止阶段，包括该阶段提交决策的操作。下一阶段、持久化等待和重启都在这个 span 的范围之外。它的属性标识任务、阶段、尝试次数（如有）、`resumed` 和结果。工具阶段还标识工具及其调用。嵌套任务和后台压缩继承创建它们的阶段上下文，模型请求也使用该上下文。钩子本身不创建 span。
- 阶段失败时，span 标记为错误，并记录固定类别（`task_faulted`、`task_failed` 或 `task_orphaned`）和最多 500 字符的结果诊断消息。对于孤立任务，消息是其成为孤立任务的原因。诊断可能含有调用方提供的内容，遥测不会另行记录错误详情或异常名称。`aborted` 结果维持 `ok` 状态，包括因关闭或取消而中断的情况。
- 每份 `onReport` 报告也会在当前 span 上发出一个 `pi.durable.report` 事件。没有当前 span 时，空操作 span 会丢弃该事件，系统也不会另外创建根 span。事件仅记录 `type`（报告的 `kind`）、可选的固定 `reason`、`extension` 和 `task.id`。`pi.durable.reports` 只按 `type` 统计所有报告，包括没有 span 的报告。时钟故障的报告没有阶段上下文。`onReport` 回调照常执行。
- 条目提交后发出 `pi.durable.entry`，提交请求确定结果后发出 `pi.durable.submission`。运行阶段的变更提交后发出 `pi.durable.checkpoint`。嵌套调用直接使用已存储的结果时，发出 `pi.durable.replay`。
- 追踪上下文传播会把可选的不透明 `trace` 载体写入提交请求和任务的 JSON，无需迁移存储。阶段 span 从所属任务提取已存储的载体。载体缺失或无法识别时，从适配器的根 span 开始。省略 `TaskOptions.trace` 时，任务继承创建方的载体。也可以显式传入载体覆盖它，或传入 `"root"` 从适配器根开始，且无需存储载体。一次运行若由多条排队输入启动，会使用首条输入的追踪，其首次执行的阶段 span 通过任务不可变的 `links` 链接到其余输入。引导消息沿用正在运行的追踪，其 submit span 链接到该次运行已存储的载体。任务重新打开后首次执行时，在同一追踪内标记 `resumed: true`。
- 指标包括 `pi.durable.phase.duration`（以毫秒计，按任务、阶段和结果区分）和 `pi.durable.tasks.active`（活跃任务数，按任务名称区分），均不记录条目 ID。Harness 关闭时会清除它对应的活跃计数。

## 基本概念

- **Harness** 持有一个已打开的存储，并在其上运行智能体。所有变更都经过同一条原子提交队列，提交写入存储后才对外可见。
- **对话（Conversation）** 是一份对话记录。`root()` 首次调用时创建根对话，也可以创建更多对话或从已有对话分叉。`Conversation` 句柄本身不保存状态，请用 `id` 比较句柄。
- **条目（Entry）** 是对话记录中的一条不可变记录，例如用户消息（`pi.user`）、模型响应（`pi.assistant`）、工具结果（`pi.tool-result`）、系统提示词变更（`pi.system`）、重置（`pi.reset`）或自定义类型。模型看到的是从最近一次重置开始的条目。
- **提交（Commit）** 是一次原子写入。`conversation.commit((tx) => ...)` 可以同时追加条目、修改文档和创建任务，这些变更会作为一个整体写入，失败时全部回滚。
- **文档（Document）** 是与对话记录一同存储的带类型 JSON 状态，通过提交修改。内置文档保存各对话的智能体配置（`pi.agent`）、面向提供商的会话标识（`pi.provider`）、正在执行的生成与工具任务（`pi.live`）、排队的提交请求（`pi.inbox`）和用量费用（`pi.usage`）。
- **任务（Task）** 是一个持久化状态机，每一步都保存检查点，进程重启后可从最近的检查点继续。任务由所属对话或另一个任务拥有。Harness 通过内置任务生成回答。`pi.generation` 调用模型，拥有并等待对应的 `pi.tool` 任务，然后将本次运行交给下一个生成任务。
- **提交请求（Submission）** 是交给对话处理的用户输入或待写入的条目，可等待其处理结果。
- **轮次与运行（Turn and run）** 中，一个轮次包括一次模型响应及其工具调用，一次运行包括从收到输入到给出最终回答的全部轮次。运行期间，对话处于忙碌状态。
- **扩展（Extension）** 是一组有名称的工具、系统提示词片段、钩子、包装器和任务。
- **注册表（Registry）** 记录当前进程安装的扩展。Harness 运行期间可以更改注册表，新工作使用更新后的内容。
- **智能体（Agent）** 配置决定对话如何运行，包括模型、思考级别、选用的扩展、工具、指令和工作目录。每个对话在 `pi.agent` 中按名称保存配置，并在每次使用时根据注册表解析。

一条输入从提交到得到回答，会产生以下条目和任务。

```text
submit(input) → pi.user
  pi.generation → pi.system (only if the prompt or tools changed), pi.assistant (tool calls)
    pi.tool × n → pi.tool-result × n   (owned by the generation, which waits for them)
  pi.generation → pi.assistant (answer) → submission done
```

## 持久化与恢复

使用 SQLite 或 JSONL 存储可以让对话跨进程重启保留。

```typescript
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

const harness = await Harness.open(await openNodeSqliteStorage("./session.sqlite"), { models, registry }, context);
const root = await harness.root(context); // the same root as last time
harness.resume(); // continue any run the last process left unfinished
```

因崩溃或关闭而中断的工作会保持待处理状态。`resume()` 启动任务调度器，提交或等待也会启动调度器。如果某个进程只负责显示另一个进程驱动的 Session，请用 `readOnly: true` 打开。此时打开操作不会恢复任务，写入、`resume()` 及任何可能执行任务的调用都会以 `ReadOnlySession` 拒绝。这个选项作用于 Harness。如果使用 JSONL，也要用 `openNodeJsonlStorage(directory, context, { readOnly: true })` 打开底层存储，因为以可写模式打开时会修复写入方可能仍在追加的文件。SQLite 按常规方式打开即可，其文件锁允许它与写入方安全共存。详见[存储](#存储)。

每个对话的 `pi.provider` 都持久化保存一个专属 UUIDv7，转发给 pi-ai 作为 `sessionId`，供提供商维护提示词缓存和会话亲和性。重新打开、重试、重置、压缩和切换模型时，标识都会保留。子对话和分叉会得到新标识。旧版创建的对话会在首次生成或压缩请求前获得并持久化这个标识。

使用相同的 `requestId` 重试会返回已有的提交请求，避免重复提交。

```typescript
const submission = await root.submit({ type: "input", content: "Hello", requestId: "greeting-1" }, context);
// After a restart: the same request ID finds the same submission.
const again = await root.submit({ type: "input", content: "Hello", requestId: "greeting-1" }, context);
// again.id === submission.id
```

通过 `harness.submission(id)` 可以按 ID 重新取得提交请求，例如在重启后等待它的结果。

### 休眠与唤醒

任务需要等到指定时间时，会结束当前阶段并进入休眠。休眠状态会写入存储，因此无需维持执行实例，也能跨重启保留。Harness 时钟到达 `until` 时，任务从检查点恢复。

```typescript
const Reminder = defineTask<{ text: string; at: number }, { phase: "wait" } | { phase: "deliver" }, null>({
	name: "app.reminder",
	version: 1,
	initial: () => ({ phase: "wait" }),
	phases: {
		// Resolves once the sleep is stored; the phase ends there.
		wait: (task, runtime, context) => runtime.sleepUntil(task.input.at, { phase: "deliver" }, context),
		deliver: async (task, runtime, context) => {
			await notify(task.input.text);
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});
```

重启后，任务会从中断阶段的开头重新执行，因此休眠要在阶段结束时发生。等待后的工作放到下一阶段，所需数据放到检查点。从 `runtime.commit()` 返回 `{ status: "sleeping", until, checkpoint }` 同样可以进入休眠，并且与其他写入一同提交。设置 `signals` 后也可以由信号唤醒，此时 `until` 可省略。内置任务的重试退避和延迟响应轮询也使用同一套休眠机制。详见[信号](#信号)。

Session、调度器及其任务通过 `setTimer`（默认 `setTimeout`）设置计时器，通过 `now`（默认 `Date.now`）读取时间。若要让 Harness 使用模拟时钟，请同时传入这两个函数。Node.js 环境、文件监听器、图像工作线程和 pi-images 处理器实例各自管理计时器。休眠截止时间以 `now` 为基准保存，所以打开同一个存储的所有进程都必须使用同一时钟。调度器运行时，会用计时器恢复到期的休眠任务，并在等待期间保持 Node.js 进程存活。

Cloudflare Durable Object 等运行实例可能被平台回收，宿主需自行负责唤醒。设置 `onWake` 后，Harness 不为休眠任务设置计时器。每当 `harness.wake()` 的结果改变，它就通知宿主。`active` 表示有任务可立即运行或正在运行，`at` 表示最早的休眠到期时间。宿主应确保闹钟已设置，并在触发时调用 `resume()`。

```typescript
export class Session extends DurableObject<Env> {
	#harness!: Harness;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		void ctx.blockConcurrencyWhile(async () => {
			// A fallback before anything can throw: an object whose open or recovery fails is started again.
			const fallback = Date.now() + 60_000;
			const current = await ctx.storage.getAlarm();
			if (current === null || current > fallback) await ctx.storage.setAlarm(fallback);
			const storage = await openDurableObjectSqliteStorage(ctx.storage);
			const onWake = (wake: Wake) =>
				// A failed alarm write resets the object; it arms again when it next starts.
				void this.#arm(wake).catch(() => ctx.abort("Alarm write failed"));
			this.#harness = await Harness.open(storage, { models, registry, onWake }, context);
			// Armed before `resume()` runs anything, as for any call that can start work.
			await this.#arm(this.#harness.wake());
			this.#harness.resume(); // work a lost instance left, and due sleeps
		});
	}

	override async alarm(): Promise<void> {
		await this.#arm({ ...this.#harness.wake(), active: true });
		this.#harness.resume(); // due sleeps and work a lost instance left
	}

	// Arm before any call that can start work (submit, signal, compact, abortTask, abort, a registry change): `onWake`
	// runs after the commit. An early alarm is harmless, a missing one strands the work.
	async submit(conversation: Conversation, input: string, requestId: string): Promise<void> {
		await this.#arm({ ...this.#harness.wake(), active: true });
		await conversation.submit({ type: "input", content: input, requestId }, context);
	}

	async #arm(wake: Wake): Promise<void> {
		// A recovery heartbeat while work runs, never later than the earliest sleep.
		const heartbeat = wake.active ? Date.now() + 60_000 : undefined;
		const at = heartbeat === undefined || wake.at === undefined ? (heartbeat ?? wake.at) : Math.min(heartbeat, wake.at);
		if (at === undefined) await this.ctx.storage.deleteAlarm();
		else await this.ctx.storage.setAlarm(at);
	}
}
```

在 Workers 中，默认的 `setTimer` 会跳过仅用于释放内存的计时器，避免等待中的计时器妨碍对象休眠或被回收。相应内存会在后续提交时释放。

### 信号

信号是外部交给活跃任务的带类型 JSON 值，例如 webhook 的结果或某人的回答。任务休眠并等待某个键，期间无需占用进程。`harness.wake()` 不会因这个任务而标记 `active`，如果该任务设有截止时间，则该时间会参与计算 `at`。可以用 pi-schema 的模式定义一种信号，让任务休眠并等待它的某个键，再在唤醒后读取该值。

```typescript
import { obj, str } from "@earendil-works/pi-schema";
import { defineSignal, defineTask } from "@earendil-works/pi-durable";

const HOUR = 60 * 60 * 1000;
const Answer = defineSignal({ name: "app.answer", version: 1, schema: obj({ text: str() }) });

const AskPerson = defineTask<{ question: string }, { phase: "ask" } | { phase: "answered" }, string | null>({
	name: "app.ask-person",
	version: 1,
	initial: () => ({ phase: "ask" }),
	phases: {
		// Wakes on the answer, or after four hours, whichever comes first.
		ask: (_task, runtime, context) =>
			runtime.commit(
				() => ({
					status: "sleeping",
					signals: [Answer.key("answer")],
					until: runtime.now() + 4 * HOUR,
					checkpoint: { phase: "answered" },
				}),
				context,
			),
		answered: async (task, runtime, context) => {
			// task.state.wake says why: { reason: "signal", signal, key } or { reason: "expired" }.
			const state = await runtime.readSignal(Answer, "answer", context); // { kind: "value", value }, { kind: "expired" }, or undefined
			const text = state?.kind === "value" ? state.value.text : null;
			await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: text } }), context);
		},
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

// Whatever shows the question (an inbox, a chat bridge) keeps the task ID and delivers the answer:
const result = await harness.signal(taskId, Answer, "answer", { text: "Yes" }, context);
```

- **投递结果**包括 `delivered`（已持久化）、`duplicate`（该键已有值，例如 webhook 重试）、`invalid`（不符合模式）、`closed`（任务已结束、已中止或已先到截止时间）和 `not_found`。宿主应将 `duplicate` 和 `closed` 作为最终结果返回发送方。`tx.signal()` 在你自己的提交内投递信号，且须在首次写表之前调用。发送方的身份验证由宿主负责。
- **提前到达的信号**会被保留。如果任务随后休眠并等待该键，它会立即醒来。
- **每个键只能等待一次。** 使用某个键完成唤醒时，该键会被消费。再次休眠等待同一个键会被拒绝。若要再次等待同一种信号，需要一个新键，例如 `ci-1` 和 `ci-2`。
- **只传小数据。** 信号的值保存在任务记录内。数据较大时，请传文档 ID、CI 运行 ID 等引用。
- **由任务唤醒。** `policy: "any"` 的 `waiting` 状态会在 `on` 中任一任务结束时恢复，此时 `task.state.wake` 为 `{ reason: "tasks", ended }`。
- **提交请求通知。** 如果提交请求带有 `notify: { taskId, key }`，它确定结果后会向指定任务投递内置的 `SubmissionSettled` 信号，内容即 `wait()` 返回的记录。工具借此等待子智能体，期间无需维持进程。详见[可挂起的工具](#可挂起的工具)。

### 故障与恢复

**反复崩溃。** 如果同一项工作每次都在到达下一个检查点前耗尽内存或 CPU，进程会在每次恢复时再次崩溃。若宿主在模型请求期间退出，该请求会按 `settings.retry` 计为一次失败尝试。已生成的部分回答会保存为中止的条目，下次尝试会等待退避时间，详情见 `docs["pi.live"].generation.retry`。重试用尽时，本次运行结束，`docs["pi.live"].runFailure` 的原因是 `interrupted`。如果中断时正在获取延迟响应，下次尝试会继续轮询已有响应，运行结束时将其取消。正常关闭导致请求停止时，重新打开后会再次发送请求。

打开存储时，也会为每个因崩溃、实例回收或重置而中断的任务增加计数。任务提交新状态时，计数清零。达到 `settings.restartLimit`（默认 5，设为 `Infinity` 时没有上限）后，任务直接结束。工具调用返回错误结果，诊断码为 `restart_limit`。压缩失败并记录在 `compactionFailure`。运行会写入原因是 `restart_limit` 的 `runFailure`，反复在记录中断请求的失败尝试时崩溃，也按这种方式结束。自定义任务进入 `faulted`，发出原因是 `restart_limit` 的 `task_faulted` 报告。上述内置任务以及以 `interrupted` 结束的运行都会报告为 `task_interrupted`，因此反复崩溃的情况总会送达 `onReport`。进程退出时，所有正在运行的任务都会计入一次中断。中止处理器被中断达到同样次数时，任务也会进入 `faulted`。由调用方中止的运行仍以 `aborted` 结束，中断情况会写入 `detail`。

**报告。** `onReport(report)` 收到一个 `Report`，其中包含 `error`，以及用 `report.kind` 表示的事件类型。

- `storage_failed` 表示导致 Harness 失败的存储错误，常见原因是平台重置。
- 任务报告包括 `task_faulted`、`task_interrupted`、`migration_failed`、`task_outdated` 和 `task_error`，都带有 `report.task`，其中包含任务的 `id`、`kind` 和 `conversationId`，以及 `report.extension`，指明安装该任务的扩展。`task_interrupted` 表示任务因反复崩溃而结束，带有 `report.reason` 和 `report.restarts`。`task_outdated` 的 `reason` 为 `missing_task`、`task_too_old` 或 `migration_failed`，这些也是受阻任务显示的原因。
- `extension_error` 表示钩子、片段、包装器或工具出错，报告带有扩展名称。`host_error` 表示宿主回调出错，名称记录在 `report.callback`。监听器出错时报告 `listener_error`。

宿主可以把同一种任务的 `task_faulted` 报告交给自己的熔断机制处理。

**运行失败后仍在排队的输入。** 运行可能因模型报错、找不到模型、没有可供回答的内容、达到轮次上限，或崩溃（`interrupted`、`restart_limit`）而失败。排在它后面的输入默认继续等待，直到有新输入到来。`settings.afterFailedRun` 可以改变这个行为。`continue` 会像正常回答完成后那样，用这些输入启动下一次运行。`withdraw` 会将这些输入标为 `unanswered`，原因为 `run_failed`。

**受阻的任务。** 任务定义缺失或无法迁移时，任务图也会显示受阻原因。如果注册表变更解除了阻塞，`onWake` 会报告 Session 已活跃，宿主无需轮询。

## 扩展

除内置任务外，Harness 运行的代码都以具名扩展的形式安装在当前进程拥有的注册表中。

```typescript
import { createRegistry, defineExtension, defineTool, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";

const Coding = defineExtension({
	name: "coding",
	sections: [section("preamble", () => "You are a concise coding assistant.", { tag: false })],
	hooks: [hook(ToolTask, { beforeTool: (call) => (isDangerous(call) ? { block: "Needs approval" } : undefined) })],
});

const registry = createRegistry();
registry.install(CodingTools);
registry.install(Coding);
```

扩展可以提供 `tools`（工具）、`sections`（提示词区段）、`hooks`（钩子）、`wraps`（按名称包装工具或区段）和 `tasks`（任务）。默认情况下，每个对话按安装顺序选用所有已安装的扩展。对话持久化的是扩展名称，注册表本身及其内容只保留在内存中。

## 工具

`@earendil-works/pi-durable/tools` 提供 `read`、`write`、`edit` 和 `bash`，以及包含这四个工具的 `CodingTools` 扩展。这些工具通过调用的执行环境访问文件和进程。参见[环境](#环境)。

`read` 将图像文件作为单个图像内容块返回，程序调用者会得到一个 `ImageContent`。限制由模型的 `inputLimits.images.resize` 决定，默认是 2000 × 2000 像素和 4.5 MB 的 Base64 数据。未配置图像处理器时，`read` 从文件头读取尺寸，直接发送符合限制的 PNG、JPEG、GIF 和 WebP 文件，无需解码。超出限制或采用其他格式的文件会被拒绝。配置了处理器后，每张图像都会解码。方向正确、大小符合限制且文件字节与声明的内联类型一致的图像会原样返回。其余图像会按 EXIF 方向校正，将 BMP 转换为 PNG，并缩小后重新编码以符合限制。包内置了两种处理器，均基于 WebAssembly，仅在导入时加载，并遵循 `src/images/encode.ts` 中的同一套图像处理规则。

- **pi-images**（`/images/pi-images`，基于 `@earendil-works/pi-images`）逐行流式处理 PNG，并对 JPEG 进行低分辨率解码后应用面积滤波，因此无需将大图完整载入内存。把一张 1,200 万像素的照片缩放到 2000 × 2000 以内约需 0.2 秒，内存峰值为 18 MiB。连续处理一批图像时会复用实例，最后一张处理完毕后经过 `idleMs`（默认 1 秒）便丢弃该实例。在工作线程中，实例会保留到线程退出。丢弃实例后，内存会在引擎下一次垃圾回收时释放，空闲进程可能要过一段时间才运行回收。需要立即回收的宿主可传入 `onDropped`，每丢弃一个实例就调用一次。在启用 `--expose-gc` 的 Node 中可传入 `onDropped: () => gc()`，每批图像做一次完整回收，耗时几毫秒。一次处理作业的内存峰值取决于其中占用内存最多的图像。解压后超过 512 MiB 上限的图像会按无法解码处理并略过。1,200 万像素的 JPEG 远低于 Cloudflare isolate 的 128 MB 上限，同等像素且无 Alpha 通道的无损 WebP 峰值为 92 MiB，留给其他工作的内存已很有限。
- **Photon**（`/images`）解码整张图像，并使用 Lanczos3 缩放，结果略清晰。处理同一张照片约需 1.4 秒，占用 229 MiB WebAssembly 内存。只要 Photon 处于加载状态，这部分内存就不会缩减。

```typescript
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node"; // or /images/pi-images/cloudflare, or createPiImages(module) from /images/pi-images
import { createCodingTools } from "@earendil-works/pi-durable/tools";

registry.install(createCodingTools({ images: await createNodePiImages({ worker: false }) }));
```

图像还可以通过其他工具的结果（如 MCP 工具或代码模式的 `image()`）以及宿主输入传给模型。`@earendil-works/pi-durable/images/fit` 支持用任一处理器在图像入库前按当前对话的模型限制调整图像，后续的对话记录和提供方的提示词缓存因此保持一致。`createFitImagesExtension(images)` 提供一个 `afterTool` 钩子，处理模型收到的每份结果，并通过 `info` 诊断说明发生的改动。`fitImage(bytes, mimeType, imageLimits(model), images)` 可在宿主提交附件前调整图像，并返回供模型阅读的说明。与编码智能体一样，每张图像都经过解码，这样损坏的图像就不会进入对话记录。无法处理的图像会被略过，并附上说明。

```typescript
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";

const images = await createNodePiImages({ worker: false });
registry.install(createCodingTools({ images }));
registry.install(createFitImagesExtension(images));
```

如果模型不支持图像输入，该次请求会用占位符表示图像。对话切换到视觉模型后，先前读取的图像仍可传给新模型。`read` 在 `details.imageUnsupportedByModel` 中记录不支持图像的模型，供界面使用。两个 Node 入口（`/images/node` 和 `/images/pi-images/node`）默认都在工作线程中处理图像，避免大照片阻塞事件循环。工作线程连续 30 秒未收到图像就会退出，释放其占用的内存。设置 `{ worker: false, idleMs }` 可改在调用线程处理。在调用线程上，pi-images 会阻塞 0.2 到 0.8 秒，并在一批图像处理完毕后释放内存。Photon 会阻塞一两秒，并继续占用内存。`/images/cloudflare` 和 `/images/pi-images/cloudflare` 将 WebAssembly 作为 Workers 模块导入，并在调用线程上处理图像。在 Cloudflare Workers 等内存受限的宿主中，使用 pi-images，或只在图像始终较小时使用 Photon。

使用 JSON Schema 可以定义自己的工具。以下示例用 `@earendil-works/pi-schema` 构建 Schema。`defineTool()` 通过 pi-schema 的 `Static` 从 `parameters` 推导 `args` 的类型，其他 JSON Schema 则得到 `unknown`。Harness 在调用 `execute()` 前对参数做类型转换和验证。`api.output()` 可以流式输出运行中的内容。如果 `execute()` 返回时没有提供 `output`，这些内容就作为结果。

```typescript
import { num, obj, str } from "@earendil-works/pi-schema";

const count = defineTool({
	name: "count",
	description: "Count from 1 to n",
	parameters: obj({ n: num() }),
	execute: async (args, api) => {
		for (let i = 1; i <= args.n; i++) api.output(`${i}\n`);
		return {};
	},
});
registry.install(defineExtension({ name: "count", tools: [count] }));
```

每次调用都是独立的持久化任务，调用意图会在执行 `execute()` 前提交。若进程在调用中途退出，重新打开后只有声明 `replay: "safe"` 的工具才会重新执行。其余工具会向模型返回 `interrupted` 错误结果，附带此前已提交的输出。可安全重放的调用如果连续中断 `settings.restartLimit` 次，就以 `restart_limit` 错误结果结束。`execute()` 抛出异常时，模型会收到错误结果。结果可以携带 `usage`，累加到该对话的[用量](#用量与成本)中。也可以返回 `control: { terminate: true }`。如果当前一轮的所有结果都要求终止，本次运行立即结束，无需再请求模型。

结果有三个通道。`output` 给模型，`structuredOutput` 给调用工具的程序，`details` 给界面。声明了 `structuredOutputSchema` 的工具会返回符合 Schema 的 `structuredOutput`，并由 Harness 验证。工具未声明 Schema 时，程序调用者会收到经过限长的输出。单个文本项返回字符串，单张图像返回 `ImageContent`，无内容时返回 `""`，其余情况返回内容列表，错误结果也适用。`structuredOutput` 始终是工具自身提供的值。有 Schema 的工具返回错误结果时仍保留自己返回的值，无 Schema 工具的错误文本放在 `tool_error` 诊断中，抛出的错误消息也是如此。对话记录只存 `output` 和 `details`。参见[在工具中调用工具](#在工具中调用工具)。

```typescript
const lines = defineTool({
	name: "lines",
	description: "Count the lines of a file",
	parameters: obj({ path: str() }),
	structuredOutputSchema: obj({ lines: num() }),
	execute: async (args, api, context) => {
		const text = await readText(api, args.path, context);
		const count = text.split("\n").length;
		return { output: [{ type: "text", text: `${count} lines` }], structuredOutput: { lines: count } };
	},
});
```

缺少 `structuredOutput`、未声明却返回了该值，或该值无效时，嵌套调用的结果会变成带有 `invalid_structured_output` 诊断的错误结果。由模型发起的调用本就不会读取该值，因此 Harness 会丢弃它，并通过 `onReport` 报告。错误结果可以省略该值，程序可从 `tool_error` 诊断中获取错误文本。Harness 自己生成的错误结果（阻止、无效、中断或中止）一律省略该值，即使 `afterTool` 钩子返回了它也一样。出错原因见 `diagnostics`。如果钩子把错误结果改成成功结果，无 Schema 工具的程序调用者将收到输出。如果 `afterTool` 钩子删改有 Schema 工具的 `output`，也必须删改其 `structuredOutput`。内置 `bash` 返回 `{ output, truncated, fullOutputPath?, exitCode }`。其中 `output` 是模型能看到的输出末尾保留部分，通过 `api.retainedOutput()` 读取。退出码非零时，`bash` 返回错误结果，仍保留该值。内置 `read` 将文本文件的内容作为字符串返回，图像则返回 `ImageContent`，可由代码模式的 `image()` 显示。

如果两个扩展同时被选用，靠后的扩展会以自己的同名工具替换前者的工具。`wrapTool()` 会包装最终选中的工具。

```typescript
const Venv = defineExtension({ name: "venv", tools: [createBashTool({ commandPrefix: "source .venv/bin/activate" })] });
const Timing = defineExtension({
	name: "timing",
	wraps: [wrapTool(createBashTool(), (bash) => ({ ...bash, execute: (args, api, ctx) => timed(() => bash.execute(args, api, ctx)) }))],
});
```

### 在工具中调用工具

工具可用 `api.executeTool()` 调用其他工具，例如在代码模式脚本或 MCP 桥接中。每个嵌套调用都是由调用方工具任务拥有的独立工具任务。它会通过参数验证、执行 `ToolTask` 钩子，并采用自己的输出限制和重放策略。结果直接返回调用方。

```typescript
const testsPass = defineTool({
	name: "tests_pass",
	description: "Run the test suite and say whether it passed",
	parameters: obj({}),
	execute: async (_args, api, context) => {
		const run = await api.executeTool("bash", { command: "npm test" }, context, { progress: false });
		// Absent when bash did not finish, for example on a timeout.
		const exitCode = (run.structuredOutput as { exitCode: number } | undefined)?.exitCode;
		return { output: [{ type: "text", text: exitCode === 0 ? "passed" : "failed" }] };
	},
});
```

- 调用方接收嵌套调用的 `taskId`、`structuredOutput`、`details`、`diagnostics`、`usage` 和 `isError`。`output` 是给模型的。嵌套调用被阻止、无效、失败或中止时，返回带有 `isError` 的结果。`execute()` 已返回、调用方被中止或 Harness 已关闭时，`executeTool()` 本身会拒绝。取消传入的 `context` 只会停止等待。
- 钩子可以读取嵌套调用的 `call.parent`，因此可以针对脚本发起的调用使用不同的检查规则。
- 调用方运行期间，嵌套调用显示在 `docs["pi.live"].nestedTools` 中，包含调用方的 `parentCallId` 和 `parentTaskId`、实际使用的参数，以及完成后的 `summary`（错误、耗时、用量）。这期间，嵌套调用的完整结果保存在调用方的 `NestedCallDoc` 中。`progress: false` 会让嵌套调用的运行中输出不进入 `pi.live`。调用方确定结果前，它遗留的所有运行中嵌套调用都会被中止，包括先前尝试发起的调用。调用方的结果消息不会列出这些嵌套调用，其任务记录会保留它们。
- 每个嵌套调用都有一个键，默认取它在调用方的嵌套调用序列中的位置，也可由调用方传入 `{ key }`。支持安全重放的调用方在进程崩溃后重新运行时，只要以相同顺序调用或提供相同的键，就会接回已经发起的嵌套调用，无论它们已结束还是仍在运行。如果进程在嵌套调用的结果提交前崩溃，该调用按自己的 `replay` 策略处理，因此有外部副作用的可安全重放工具仍需自行保证幂等性。不可安全重放的调用方不会重新运行，因此重启后，它尚未完成的嵌套调用及这些调用拥有的所有工作都会在再次运行前被放弃。
- 嵌套调用的 `usage` 计入被调用的工具。如果调用方把它一并放到自己的结果中，就会重复统计这笔用量。
- 嵌套结果只会保留到调用方确定结果，存放在调用方的任务文档中。每个嵌套调用对应一份以调用键索引的 `NestedCallDoc`，保存 `{ taskId, result? }`。嵌套调用的任务记录只保留一份简短回执。存下来的结果与 `executeTool()` 的返回值完全一致，其中没有给模型的 `output`。这样，图像或 `bash` 输出末尾的保留部分都只存一次。
- 嵌套深度没有上限，采用默认 `callers` 的工具甚至可以调用自身。可以按需限制 `callers`，见下文。

### 可挂起的工具

工具需要等待外界（例如 CI Webhook、人工回复或运行缓慢的作业）时，可以返回挂起指令。返回 `{ kind: "sleep", signals?, until?, checkpoint? }` 可等待信号或时间，返回 `{ kind: "wait", on, policy, checkpoint? }` 可等待本次调用拥有的任务。挂起后，调用不再占用进程。唤醒时，`execute()` 会用相同参数再运行。`api.wake` 说明唤醒原因，`api.checkpoint` 提供挂起时保存的值。首次调用时，两者都是 `undefined`。挂起期间停止调用时，`cancel` 负责清理外部工作。

```typescript
const HOUR = 60 * 60 * 1000;
const CiResult = defineSignal({ name: "app.ci-result", version: 1, schema: obj({ status: oneOf(["passed", "failed"]), logUrl: str() }) });
const CiParameters = obj({ ref: str() });

const runCi = defineTool<typeof CiParameters, JsonValue, { buildId: string }>({
	name: "run_ci",
	description: "Run CI on a git ref and report the result",
	parameters: CiParameters,
	replay: "safe",
	async execute({ ref }, api, context) {
		const state = await api.readSignal(CiResult, "done", context);
		if (state?.kind === "value") {
			return { output: [{ type: "text", text: `CI ${state.value.status}: ${state.value.logUrl}` }], isError: state.value.status !== "passed" };
		}
		if (state !== undefined) return { output: [{ type: "text", text: "CI never reported" }], isError: true };
		// A fresh call. The tool's own idempotency key, memoized before the external call, so a rerun finds the same build.
		const runId = await api.memo("ci.run", crypto.randomUUID(), context);
		await webhooks.expect(runId, api.taskId, CiResult, "done", context); // your registry: the webhook signals this task
		const build = await ci.trigger({ ref, idempotencyKey: runId }, context);
		return { kind: "sleep", checkpoint: { buildId: build.id }, signals: [CiResult.key("done")], until: api.now() + 2 * HOUR };
	},
	// Runs when the call is stopped while parked; may run more than once.
	async cancel(_args, api, context) {
		if (api.checkpoint !== undefined) await ci.cancel(api.checkpoint.buildId, context);
		else await ci.cancelByKey((await api.memo<string>("ci.run", context))!, context);
	},
});
```

- **崩溃处理。** 如果挂起状态尚未存储就发生崩溃，可安全重放的 `execute()` 会再次运行，所以要先持久化记住幂等键。调用已经挂起时，即使工具不可安全重放，重启也不会运行工具代码，并会保留嵌套调用和子任务。
- **`cancel` 的执行时机。** 中止已挂起的调用，或中止已唤醒却在再次挂起前被打断的调用，都会运行 `cancel`。唤醒后，如果某次不可安全重放的执行即将以 `interrupted` 结束，结束前也会运行 `cancel`。如果本次执行返回的挂起指令因中止标记被拒绝，`cancel` 会在本次执行中运行，并收到该挂起指令中尚未存储的检查点。`cancel` 中的 `api.wake` 为 `undefined`，`api.checkpoint` 是最近一次挂起的检查点，且不能启动嵌套调用或任务。首轮执行在挂起前被打断时不会运行 `cancel`，这时要用幂等键找到外部工作。
- **并行子任务。** `api.executeTool(name, args, context, { key, wait: false })` 会启动嵌套调用，并立即返回 `{ taskId, result(context) }`。可用 `{ wait: { on: [taskId, ...], policy: "any" } }` 挂起，唤醒后读取 `api.wake.ended`。`api.createTask(task, input, { ownership, key })` 会按键找回同一个任务。唤醒后的嵌套调用和子任务需要显式键，因为位置序号可能对应不同的调用。按常规方式等待 `executeTool()` 时，即使嵌套调用已挂起，调用方也会继续占用进程。
- **子智能体。** 提交给子智能体时附加 `notify: { taskId: api.taskId, key: "answered" }`，然后挂起等待 `SubmissionSettled.key("answered")`。子智能体已确定结果的记录就是信号值。
- **槽位与结果。** 挂起调用在 `pi.live` 中的槽位状态是 `sleeping` 或 `waiting`，没有输出。详情和诊断会保留到下次执行。`durationMs` 是从调用开始计算的总耗时，包括挂起时间。挂起违反规则时，例如同时指定 `sleep` 和 `wait`、复用已用过的键，或指定调用所不拥有的任务，该调用将以 `invalid_park` 错误结果结束。包装器直接返回底层工具的挂起指令，本身不能挂起。

示例 [40](test/examples/40-tool-waits-for-webhook.ts) 到 [43](test/examples/43-subagent-waits.ts) 演示了这些模式在崩溃或执行停止操作时的行为。

### 谁可以调用工具

工具上的 `callers` 指定由谁发起调用，可以是模型、通过 `executeTool()` 调用的其他工具，也可以是两者（默认）。对话的 `modelTools` 只缩小提供给模型的工具范围，其他工具仍可调用原有工具。

```typescript
const codemode = defineTool({ name: "codemode", callers: ["model"], ... }); // scripts cannot start scripts
const search = defineTool({ name: "mcp__github__search", callers: ["tools"], ... }); // never offered to the model

// The model is offered only codemode; its scripts call read, bash, and the MCP tools.
await root.configure({ modelTools: [codemode] }, context);
// The model is offered everything but bash, which scripts may still call.
await root.configure({ modelTools: { remove: [bash] } }, context);
```

`conversation.agent()` 会解析两份列表。`tools` 是提供给模型的工具，`callable` 是嵌套调用可以解析到的工具。是否启用某个工具仍由 `tools` 决定。`modelTools` 无法在此基础上添加工具。

带有 `deferred: true` 的工具在加载后才会提供给模型，其他工具可以随时调用。`@earendil-works/pi-durable/tool-search` 的 `tool_search` 工具（通过 `createToolSearchExtension()` 创建）让模型搜索延迟加载的工具，并通过 `control.addTools` 加载匹配项，将其记录到 `modelTools`。加载后的工具在该分支上持续对模型可用，压缩后亦然。`codemode` 区段会略过延迟加载的工具。这适用于 MCP 服务器等大型工具集。

### 重启时放弃的任务

若创建方仅在内存中等待某个任务，且重启后不会继续等待它，则可以在创建时设置 `abandonOnRestart: true`。后续 Harness 开始调度时，如果发现该任务仍处于活动状态，就会以 `abortReason: "restart"` 中止它及其拥有的所有工作，确保这些工作不会再次运行。不可安全重放的工具发起的嵌套调用，以及这类工具通过 `api.createTask()` 创建的子任务，都会自动使用此选项。要以这种方式放弃的任务如果缺少定义，会等到其扩展安装后再处理，以便中止处理程序仍可执行清理。调用方和对话会一起等待，`harness.inspect()` 会将任务显示为阻塞。此时也可像其他情况一样显式中止该任务，这会使它成为孤立任务。

## 代码模式

`@earendil-works/pi-durable/codemode` 添加了 `codemode` 工具。模型可以编写 JavaScript，在 QuickJS 沙箱（`@earendil-works/pi-codemode`）中通过 `await tools.<name>(args)` 调用对话中的工具。每次调用都是一次嵌套工具调用，模型只会收到脚本的输出。重启后可以恢复脚本，从上次中断的位置继续，无需重跑已完成的调用。

```typescript
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";

registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox({ memoryLimitBytes: 256 * 1024 * 1024 }) }));
```

该扩展还添加了名为 `codemode` 的提示词区段，在 token 预算范围内以 TypeScript 声明列出脚本可调用的工具。其他工具可以用 `searchTools()`、`describeTool()` 和 `describeNamespace()` 查找。可在提供工具的扩展上声明 `namespace: { name, description, instructions? }` 来按命名空间分组，例如让每台 MCP 服务器对应一个扩展。区段会列出所有已选扩展的命名空间及其一行描述，即使当时还没有工具也会列出。`describeNamespace()` 返回其中的说明。结果的格式与编码智能体相同，由头部、脚本输出以及失败时已经发起的调用组成。超过 `max_output_tokens` 的文本会截断，全文保存在临时文件中。脚本还可通过 `models.*` 访问模型目录，以及 `models.classify()` 和 `models.generateImages()`。这两个方法作为内部工具的嵌套调用运行，可通过 `models: false` 关闭。在 Cloudflare 上应传入 `RemoteCodemodeSandbox`。脚本运行期间关闭沙箱（例如正在关机）不会确定本次调用的结果。脚本将在下一个进程的沙箱中恢复。嵌套调用失败时，脚本中的调用会携错误文本拒绝。如果工具声明了 Schema，且在错误结果中返回了自己的值，则仍会用该值成功兑现。因此，即使退出码非零，`tools.bash` 也会兑现为 `{ output, exitCode, ... }`，脚本需检查 `exitCode`。`store(key, value)` 和 `load(key)` 按对话保存 JSON 值，分叉会读取其分叉条目处的值。

沙箱使用虚拟时钟、带种子的随机数和 UTC 来确定性地运行脚本。工具会先把脚本收到的每个结果记入日志，再交给脚本。重启后，工具重新执行脚本，并按相同顺序交还日志中的结果，使脚本以相同参数发起相同调用。调用按键重新关联到对应的嵌套调用，然后脚本继续运行。如果脚本走上与之前不同的路径、沙箱指纹或代码模式版本发生变化，或者期间超过了 `timeout_ms`，重新运行会以错误结束。在重启时尚在运行的嵌套调用会遵循自己的重放策略。

## 系统提示词

系统提示词由选中扩展提供的区段构成，每次请求前按顺序渲染。区段可以读取解析后的智能体配置、本次请求的执行环境和已提交的文档。

```typescript
section("cwd", (input) => input.env?.cwd); // rendered as <cwd>\n...\n</cwd>; undefined omits it
```

对话的 `instructions` 作为名为 `instructions` 的区段最后渲染。区段和工具的变化会作为带位置的系统条目保存在对话记录中。再次请求时只发送有变化的部分，因此可以继续命中提供方的提示词缓存。如果区段每次都返回不同的内容，例如当前时间，就无法做到这一点。

## 按对话配置智能体

每个对话将自己的运行配置保存在 `pi.agent` 文档中。`configure()` 在一次提交中修改配置，未设置的字段采用宿主默认值。

```typescript
await root.configure(
	{
		model: { provider: "openai", modelId: "gpt-6-sol" },
		thinkingLevel: "high",
		extensions: { remove: [Coding] }, // edits the host default; an array selects exactly these, in order
		tools: [readTool, bashTool], // an array enables exactly these; { remove: [...] } drops some
		modelTools: [readTool], // of those, offer the model only read; tools may still call bash
		instructions: "Only read; never edit files.",
		cwd: "/work/repo",
		maxTurns: 50, // tool rounds one run takes at most; unset: no limit
	},
	context,
);
await root.configure({ tools: null }, context); // null clears a field back to the host default
const agent = await root.agent(context); // resolved: model, extensions, tools, sections, cwd
```

扩展和工具以对象传入，按名称存储，因此存下来的名称可以比代码存在得更久。卸载扩展后，选用该扩展的对话会暂时失去它，直到再次安装。`createConversation()`、`fork()` 和 `root()` 接受相同形式的配置变更，放在 `agent` 参数中。由任务拥有的对话（例如子智能体的对话）起初会复制所属任务所在对话的智能体配置。分叉采用父对话在分叉条目处的配置。请求准备完毕后，其模型、提示词和提供给模型的工具已确定，变更从下一次请求起生效。工具调用和钩子使用各自任务阶段解析出的智能体配置，每次使用执行环境时都会按当前 `cwd` 构建。因此，`cwd` 或扩展变更也可能影响模型已经发出的调用。

**轮次限制。** `maxTurns` 限制一次运行可进行的工具轮数。达到限制的那一轮仍会执行工具，随后本次运行以 `turn_limit` 原因进入 `unanswered` 状态。处理方式与运行失败相同，记录到 `runFailure`，并由 `settings.afterFailedRun` 决定如何处理排在后面的输入。模型给出答案时总会结束本次运行，答案本身不会被截断。计数保存在 `docs["pi.live"].run.turns` 中，重启后仍然有效。每次运行从 0 开始，通过继续操作启动的运行也一样（见[繁忙中的对话](#繁忙的对话)）。因此，自动继续的宿主或工具每次都获得一份新的预算，必须自行限制循环。`onYield` 请求继续时也会归零。让运行持续下去的扩展应通过 `api.snapshot` 读取 `pi.live.run.turns` 和 `pi.agent.maxTurns`，自行限制循环。`configure()` 只接受不小于 1 的整数或 `null`，其他值会抛出 `RangeError`。改动在当前一轮结束时生效，子对话和分叉会像继承其他智能体配置一样继承此设置。

## 设置

所有对话共享的运行策略通过 `settings` 传入。设置不会持久化，每次使用时都会重新读取，因此可用 getter 动态读取设置文件等来源。

```typescript
const harness = await Harness.open(storage, {
	models,
	registry,
	settings: {
		extensions: [CodingTools, Coding], // default selection; absent: every installed extension
		stream: { timeoutMs: 120_000 },
		retry: { maxRetries: 3 },
		compaction: { reserveTokens: 16384 },
		progress: { partialIntervalMs: 100, outputIntervalMs: 100, persistWithinMs: 1_000 },
		toolExecution: "parallel",
		contextRetentionMs: 600_000, // inactive conversations (idle, or all live work parked) keep their context in memory this long (checked lazily where background timers are declined, as in Workers)
		documentRetentionMs: 600_000, // loaded documents nothing observes stay in memory this long after their last use; observed ones always
		get followUpMode() {
			return userSettings.followUpMode;
		},
	},
}, context);
```

## 环境

`env` 为每次工具调用、提示词区段渲染和 `runtime.env()` 构建执行环境。它会收到对话 ID、智能体的 `cwd`，以及读取已提交数据的接口，因此同一个函数可为每个对话指定独立目录或容器。

```typescript
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

const harness = await Harness.open(storage, {
	models,
	registry,
	env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
}, context);
```

如果 `env` 抛出异常，调用会返回错误结果。缺少执行环境时，内置工具也会返回错误结果。每次调用可以使用新建的环境对象，`edit` 和 `write` 会根据环境的 `id` 和路径，串行执行对同一文件的修改。自定义 `ExecutionEnv` 应设置 `id`，让相同 ID 在相同路径下看到同样的文件，例如每个容器使用一个 ID。

宿主也可以直接使用环境，例如展示项目文件。`openBinaryReader()` 按字节范围读取一个已打开的文件，`openDirReader()` 分页读取目录。为 `exec()` 传入 argv 数组可绕过 Shell 直接运行程序，并获知每一块输出来自哪个流。

```typescript
const status = { stdout: "", stderr: "" };
await env.exec(["git", "status", "--porcelain=v2", "-z"], {
	onOutput: (text, _context, { stream }) => {
		status[stream] += text;
	},
}, context);
```

中止上下文会停止该次调用，关闭整个环境则使用 `cleanup()`。自定义环境可以像下文的存储一样，使用 `@earendil-works/pi-durable/testing` 的 `registerEnvConformance()` 检查其实现是否符合要求。

有些环境还实现了可选的 `listFiles()` 方法。它像 `fd` 一样列出目录下任意深度的文件和子目录，跳过 Git 忽略的内容，达到上限时停止并返回 `truncated`。pi-env 的 `RemoteExecutionEnv` 和 `LocalExecutionEnv` 提供此方法，`NodeExecutionEnv` 未实现。方法缺失或返回 `not_supported` 错误时，调用方会回退到自行遍历。

```typescript
const listing = await env.listFiles?.(".", { exclude: ["node_modules"], maxEntries: 50_000 }, context);
```

## 重新加载

安装一个与已安装扩展同名的扩展时，注册表会一步完成原位替换。

```typescript
registry.install(await loadCodingExtension()); // same name "coding": replaces the installed one
```

`registry.uninstall(extension)` 按名称移除已安装的扩展，因此传入对象与已安装对象可以不同。

已经开始的工作继续使用当时解析出的代码。正在运行的工具调用会用旧实现执行完毕，每个任务阶段也只在开始时根据注册表解析一次钩子和智能体配置。新的代码会在下一阶段、请求或调用中使用。重启后，请重新安装相同的扩展。扩展的 `tasks` 中尚待处理的任务会在扩展安装后恢复。

## 订阅对话

界面所需的数据都来自已提交的状态。`watch()` 返回对话结构视图的订阅，先给出订阅建立时的视图值，再逐次通过回调交付影响该视图的提交及其 Chord 操作。

```typescript
const watch = await root.watch(context);
render(watch.value); // the state at attachment
watch.start(async (call) => {
	if (call.kind !== "value") return; // Durable's watches end on a failure; they never send a failed call
	const { value, ops } = call;
	// value.entries: a window over the transcript, newest last; value.before: the entry just before it
	// value.docs["pi.live"]: the run, the running generation (streamed partial, retry, deferred), tool calls (output,
	//   details), compactions, and why the last run ended without an answer (runFailure)
	// value.docs["pi.inbox"], value.docs["pi.usage"], value.docs["pi.agent"], value.docs["pi.provider"]
	render(value);
	await send(ops); // for example to a remote client that applies them
});
// later: await watch.stop();
```

视图的 `entries` 只保留对话记录的一段窗口，因此首次读取和重连都只需获取窗口内的记录。订阅从最新的 50 条记录开始，后续条目追加到末尾。窗口即将超过 100 条时，一次性移除最早的条目，只保留最新的 50 条。`watch(context, { min, max })` 可以调整窗口上下限。`from` 指定首次返回的起点，断线后可通过 `transcript.resume` 设置。订阅建立后提交的每条记录都会追加，因此 `from` 超过最新条目时，窗口起初为空，随后接收新条目。压缩摘要和重置与其他条目一样，保留在记录中的原位置。摘要的 `head` 标明所概括的条目到哪里结束。`conversation.context()` 返回模型当前能看到的对话记录。

`ConversationTranscript` 还会保留客户端已经见过、但已移出窗口的条目。把视图的每个值传给 `merge()`，再渲染返回的 `items`。这份客户端记录会在顶部显示「加载更早记录」标记，并在订阅停滞或断线重连导致的每处缺口显示「加载更多」。

```typescript
import { ConversationTranscript } from "@earendil-works/pi-durable";

const transcript = new ConversationTranscript((query, limit, ctx) => root.entries(query, limit, undefined, ctx));
const watch = await root.watch(context);
render(transcript.merge(watch.value));
watch.start(async (call) => {
	if (call.kind === "value") render(transcript.merge(call.value));
});

// When a marker scrolls into view:
render(await transcript.loadEarlier(context)); // the page before the oldest entry
render(await transcript.fillGap(gap, context)); // the next page of a gap item

// Reconnect after a drop: only what was missed, when it fits the window, otherwise the newest entries and a gap.
const resumed = await root.watch(context, transcript.resume);
```

条目提交后即不可变，因此合并只会添加条目。没有新增内容时，合并返回同一个 `items` 数组。参见 `test/examples/31-transcript.ts`。

订阅采用 Chord 的 `WatchHandle`，由 `@earendil-works/chord/watch` 导出，Durable 也会重新导出。每次调用监听器时，都会传入一个由 `kind` 标记类型的 `WatchCall`（`{ kind: "value", value, ops, retired }`），以及最新提交的上下文。Chord 的订阅还支持 `{ kind: "failed", error }`，用于报告数据源能够恢复的失败。Durable 遇到失败会直接结束订阅。订阅只结束一次，`closed` 或 `stop()` 返回按 `kind` 区分的 `WatchEnd`。取值包括 `stopped`、`aborted`（建立订阅时的上下文已中止）、`ended`（Harness 关闭，或任务文档所属的任务结束）、`listener_error` 和 `failed`（Harness 失败）。订阅结束后保留最后一个值，并释放对 Harness 的引用。

需要与 Durable 内存状态同步更新的适配器（例如基于视图的 Chord 数据源）可以接入同步观察器。`harness.observeConversation(id, observer, context)`、`harness.observeTaskGraph(observer, context)` 和 `harness.observeDoc(token, ...scope, observer, context)` 返回当前的 `value` 和 `detach()`。此后每次变更写入内存时，都会调用 `observer.advance(call, context)`，传入未经折叠的 `WatchCall`，其类型始终为 `value`。常规提交在存储提交过程中触发。延迟提交会立即触发，随后才写入存储。文档观察器对该地址上的每次变更各收到一次调用，因此同一次提交里退役并重建文档会触发两次。注册表变化导致任务的 `blocked` 原因改变时，任务图也会更新，无需等待提交。变更有可能在 `observeXXX()` 的 Promise 完成前到达，其操作以建立观察时返回的 `value` 为起点。结束时仅调用一次 `observer.end(end)`，并传入 `WatchEnd`。Harness 关闭时，或任务文档因所属任务结束而在提交中退役后，立即收到 `ended`。Harness 失败时收到 `failed`。`advance` 只负责记录变更。每次提交都会等它返回，所以必须快速完成，且不得等待异步操作、调用 Harness 或抛出异常。抛出异常或返回被拒绝的 Promise 时，Harness 会报告错误、移除观察器，并以 `listener_error` 结束它。订阅建立在这些观察器之上。

回调执行期间发生的提交会在下次回调中合并交付。回调收到最新视图和这几次提交经过折叠的操作。对同一字符串的追加会合并，对同一字段的赋值只保留最后一次。待处理操作超过 10,000 个时，回调只收到一次根节点替换 `[["r", view]]`，其中包含整个最新视图及其条目窗口。中途接入或重连的客户端直接从当前视图开始，历史操作无需重放。

默认情况下，回答片段和工具输出每 100 毫秒最多提交一次，订阅会立即收到每次提交。存储稍后批量写入这些延迟提交。写入发生在下一次读取 `pi.live` 的提交时，例如回答或工具结束时，最迟等待 `settings.progress.persistWithinMs`（默认 1,000 毫秒）。崩溃最多丢失大约这段时间内的回答片段或工具输出。如果流式输出在开始后的第一秒内崩溃，可能没有留下中止条目，该次尝试的用量也不会记录。可通过 `settings.progress` 调整间隔。使用远程存储的宿主可降低提交频率，例如设置 `{ partialIntervalMs: 500, outputIntervalMs: 500 }`。参见[自定义状态](#自定义状态)。

## 繁忙的对话

只要有一次运行正在处理输入，对话就处于繁忙状态。向繁忙的对话提交请求时，请求会进入对话的收件箱，对应视图中的 `docs["pi.inbox"]`。

```typescript
await root.submit({ type: "input", content: "Also run the tests" }, context); // follow-up (default)
await root.submit({ type: "input", content: "Use pnpm, not npm", whenBusy: "steer" }, context);
await root.submit({ type: "input", content: "Only if idle", whenBusy: "reject" }, context); // throws ConversationBusy
await root.submit({ type: "input", content: "Only if busy", whenBusy: "steer", whenIdle: "reject" }, context); // throws ConversationIdle when idle
await root.submit({ type: "write", entry: { kind: "app.note", data: "user opened a file" } }, context);
```

- **引导消息**在当前这轮工具调用结束后写入对话，加入正在进行的运行。
- **后续消息**在本次运行给出回答时写入对话，并启动下一次运行。
- **`whenIdle: "reject"`** 会在没有正在工作的运行时拒绝输入，因而该输入无法自行启动一次运行。搭配 `whenBusy: "steer"` 时，它要么引导当前运行，要么抛出 `ConversationIdle`。已经给出回答、还在等待运行收尾任务的运行仍处于工作状态，因此这类输入会排队并启动下一次运行。参见[运行结束前的工作](#运行结束前的工作)。
- **`admit(tx, draft)`** 在你自己的提交中按相同规则受理请求，并返回提交请求的 ID。你的检查、请求受理与写入会随同一次提交一起持久化。

  ```typescript
  const id = await harness.commit(async (tx) => {
    const chat = await tx.doc(MyChat, root.id); // your own conversation document
    if (chat.muted.includes(userId)) throw new Error("Muted");
    const id = await root.admit(tx, { type: "input", content: text, whenBusy: "steer", whenIdle: "reject" });
    chat.sent.push({ id, userId }); // your own state, same commit
    return id;
  }, context);
  ```

  每次提交只能调用一次，而且无论走哪条路径，都必须在本次提交自身的表写入操作（`appendEntry()`、`createTask()` 或再次受理）之前调用，否则会抛出 `ReadAfterWrite`。调用前后都可以读写文档。拒绝请求时抛出的 `ConversationBusy` 或 `ConversationIdle` 会发生在任何写入之前，因此可以捕获。提交写入存储后，受理才正式生效。如果回调之后抛出异常，该提交请求就不会创建。任务和工具可以用 `api.conversation(id)` 在各自的提交中做同样的事。受理写入的条目带有任务的 `byTaskId`。
- **写入请求**追加一个条目，无需询问模型。只包含 `kind` 和 `data` 的写入不影响模型所见内容，因此即便正在运行也会立即追加，聊天消息一发送就会显示在对话记录中。这类条目可以出现在更早提交但仍在队列中的条目之前。若队列中已有重置请求，写入会等重置完成，以免被重置隐藏。带有 `model`、`head` 或 `edits` 的写入与引导消息一样，等到下一个边界再写入。
- `await submission.abort(context)` 可以撤回正在排队的提交请求。
- 设置 `steeringMode: "all"` 和 `followUpMode: "all"` 后，会一次写入所有已排队的对应条目。默认每个轮次写入一个。参见[设置](#设置)。

运行失败时，排队的条目留在收件箱，直到下一次输入、排队写入或继续请求触发写入，届时最早的条目先写入。

一次运行结束却没有给出回答时，`docs["pi.live"].runFailure` 会记录原因，直到下一次运行开始。可能的原因包括 `model_error` 和 `no_model`（`detail` 分别记录错误内容或缺失的模型）、`aborted`、`reset`、`interrupted`（宿主在模型回答期间停止，且重试次数已用完）、`faulted`、`orphaned`、`restart_limit`（本次运行的任务无法继续）、`turn_limit`（一轮工具调用达到对话的 `maxTurns`）和 `nothing_to_answer`（下文的继续请求没有找到可回答的内容）。该字段也包含本次运行的输入，其结果均为 `unanswered`。输入的结果原因通常相同，但对于 `orphaned`，输入记录的是任务成为孤立任务的具体原因（`missing_task`、`task_too_old`、`migration_failed`），而 `no_model` 在输入结果中省略 `detail`（规范 §8.2）。

要恢复这样的运行，可以提交一个继续请求，无需输入新消息。它以当前上下文启动一次运行，让模型回应上次运行留下的用户消息或工具结果。

```typescript
const live = await harness.snapshot(LiveDoc, root.id, context);
if (live?.run === undefined && live?.runFailure !== undefined) {
	const resumed = await root.submit({ type: "continue" }, context); // throws ConversationBusy while busy
	await resumed.wait(context); // done with the answer, or unanswered like any run
}
```

继续请求会在已有运行正在工作时直接抛出 `ConversationBusy`，因为能否继续取决于当前运行如何结束。失败运行遗留的排队条目会先写入对话并加入本次运行。如果上下文为空或以回答结尾（包括因达到输出上限而被截断的纯文本回答），运行会直接结束，无需发送模型请求，其结果为 `unanswered`，原因为 `nothing_to_answer`。如果被截断的回答包含工具调用，运行可以继续。由于这些调用从未执行，上下文会以它们的错误结果结尾。工具可以通过 `api.conversation(id)` 继续自己拥有的对话，用法与向这些对话提交请求相同。

输入会作为 `pi.user` 条目写入。要以其他形式展示，可以通过 `entry` 提供自定义类型和数据。模型仍会把 `content` 当作用户消息。

```typescript
await root.submit(
	{
		type: "input",
		content: "ann: can you check the build?",
		entry: { kind: "chat.mention", data: { author: "ann", text: "can you check the build?" } },
	},
	context,
);
// placed as { kind: "chat.mention", data: { author: "ann", ... }, model: [{ role: "user", content: "ann: can you check the build?" }] }
```

这与其他输入的行为一致，可以启动运行、引导当前运行、作为后续消息排队或被拒绝。受理后会得到回答。排队期间，收件箱中的条目会携带该 `entry`。类型不得以 `pi.` 开头。

## 重置与交接

`reset()` 会开启新的上下文。旧条目保留在存储中，模型只能看到新上下文中的条目。

```typescript
await root.reset(undefined, context);                                  // start from nothing
await root.reset("We were fixing the flaky login test. Continue.", context); // start from a handoff note
```

对话繁忙时，重置会像写入请求一样排队。如果重置在一轮工具调用期间写入，当前运行会结束，其输入的结果为 `unanswered`，原因为 `reset`。排队的输入会在新上下文中运行。

工具可以返回 `control: { handoff: "..." }`，用其中的文本写入同样的重置，同时继续当前运行。下一次模型请求会在新上下文中开始，提交请求最终以这次运行给出的回答确定结果。排队的写入和引导消息接在交接文本之后，后续消息等本次运行结束后再处理。排队的 `reset()` 仍会结束运行。如果这一轮的所有工具调用也都返回 `terminate: true`，运行会在交接后结束。

## 压缩

压缩通过汇总较早的条目缩小模型可见的上下文。它会追加一个 `pi.compaction` 条目，存放摘要并指明压缩后保留的首个条目。较早的条目继续留在存储中。

```typescript
const id = await root.compact("Keep the failing test names", context); // manual, with optional instructions
const { outcome } = (await harness.waitForTask(id, context)).state;
if (outcome.status === "completed" && outcome.result.submissionId !== undefined) {
	const placed = await (await harness.submission(outcome.result.submissionId, context))!.wait(context);
	console.log(placed.status); // "done", or "unanswered" with reason "stale"
}
```

生成摘要的同时，对话可以继续工作。对话空闲时，摘要立即写入。对话繁忙时，等到下一个轮次边界写入。按 Esc（`abort()`）可取消手动压缩。

生成过程也会按[设置](#设置)自动压缩。

```typescript
settings: {
	compaction: {
		enabled: true, // automatic compaction; manual compact() always works
		reserveTokens: 16384, // above contextWindow - reserveTokens, the next request waits for a compaction
		keepRecentTokens: 20000, // roughly how much recent context stays verbatim
		backgroundTokens: 32768, // this far below that, a compaction starts in the background; 0 disables it
		modelOverrides: {
			// exact "provider/modelId"; each field set here replaces the one above for that model
			"local/small-32k": { reserveTokens: 4096, keepRecentTokens: 8000, backgroundTokens: 4096 },
		},
	},
}
```

固定的 token 数量很难同时适用 32k 和 1M 的上下文窗口。`modelOverrides` 让同一个 Harness 可以适配两者。检查压缩阈值、上下文溢出后以及压缩任务选择摘要范围时，都会根据对话当前使用的模型选择对应配置。

每次对话可以有自己的压缩配置，结构相同，存储在该对话的智能体配置中，方式与 `maxTurns` 一样。

```typescript
await root.configure({ compaction: { enabled: false } }, context); // no automatic compaction here, on any model
await research.configure(
	{ compaction: { keepRecentTokens: 60000, modelOverrides: { "local/small-32k": { keepRecentTokens: 12000 } } } },
	context,
);
await root.configure({ compaction: null }, context); // back to the settings
```

每个字段取优先级最高且已设置的值，顺序为对话的 `modelOverrides`、设置的 `modelOverrides`、对话的通用配置、设置的通用配置。同一层级中，对话配置优先于 Harness 配置。上例中，某个模型在各处都没有专门配置时，`research` 保留 60000 个 token。使用 `local/small-32k` 时，保留 12000 个 token。如果对话没有自己的模型配置，则使用设置中的 8000。对话配置的 `enabled: false` 是例外，其优先级也高于设置中的模型配置。更新会替换整份已存储的压缩配置。token 数量必须为不小于 0 的整数，否则 `configure()` 会抛出 `RangeError`。子对话和分叉会继承这份配置，和智能体其他配置一样。

提供商因上下文过长而拒绝请求时，生成过程会压缩并重试一次。如果某份摘要的截断点位于当前上下文起点之前，它会在写入时以 `stale` 结束。因此多个压缩任务并行时，最终保留最靠后的截断点。摘要生成的开销计入 `pi.usage`。`CompactionTask` 的 `beforeCompact` 钩子可以拒绝压缩，也可以提供自己的摘要。

达到阻塞阈值时，生成过程必须等待压缩。如果这次压缩失败，生成过程也会失败，不发出模型请求。其输入结果为 `unanswered`，原因为 `model_error`，`detail` 为 `Compaction failed: <error>`。如果没有内容需要压缩，或钩子拒绝了压缩，模型请求会继续发送。

正在运行的压缩任务列在 `docs["pi.live"].compactions`，包括触发方式 `trigger`（`manual`、`threshold` 或 `overflow`）、尝试次数与重试退避。最近一次失败记录在 `docs["pi.live"].compactionFailure` 中，包含任务、触发方式和错误，直到压缩任务成功生成摘要。

## 钩子

对于启用了扩展的对话，扩展可以通过钩子观察或调整内置任务。

```typescript
import { GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";

const Guard = defineExtension({
	name: "guard",
	hooks: [
		hook(ToolTask, { beforeTool: (call) => (call.name === "bash" ? { block: "bash is disabled here" } : undefined) }),
		hook(GenerationTask, { onYield: (answer) => (needsMoreWork(answer) ? { kind: "continue", continue: "Keep going." } : undefined) }),
	],
});
```

- **生成任务**支持 `beforeRequest`（替换单次请求的消息）、`beforeProviderRequest`（替换单次提供商请求的请求体，例如设置提供商专用字段）、`afterResponse`、`onYield`（通过另一条用户消息继续运行，或返回决定是否采纳回答的任务）、`afterTools`（在一轮工具调用全部完成后运行，可返回本轮结束前需要执行的任务）和 `afterRun`（返回运行结束前需要执行的任务）。这些任务通过下文的 `hookTask()` 创建。
- **工具任务**支持 `beforeTool`（阻止调用、改写参数或让调用等待）和 `afterTool`（替换结果）。`afterTool` 可以读取工具任务写入的每个结果，包括 Harness 自行写入的错误结果。工具不可用、无效、被阻止、中断、达到重启上限或被中止等情况，可通过诊断代码区分。超过 `settings.restartLimit` 后，`afterTool` 停止运行。中止时，它会在中止处理程序内运行，因此耗时的钩子会延迟 `abort()` 返回。

要把钩子限制在部分对话中，只在这些对话中启用对应扩展即可，例如使用 `configure({ extensions: { add: [Guard] } })`。

钩子可以读取已提交的文档（`api.snapshot()`）和对话的原始历史（`api.entry()`、`api.entries()`）。压缩会保留原始历史。

### 工具运行前的门控

`beforeTool` 钩子可以返回 `{ sleep: { signals?, until? } }`，在调用运行前将其挂起，例如等待人工批准。每次唤醒都会从头执行调用检查，包括所有 `beforeTool` 钩子。门控钩子用 `api.readSignal()` 读取对应键的信号，再决定放行、拒绝或用新的键再次等待。

```typescript
const Approval = defineSignal({ name: "approvals.decision", version: 1, schema: obj({ allow: bool() }) });
const DAY = 24 * 60 * 60 * 1000;

const Approvals = defineExtension({
	name: "approvals",
	hooks: [
		hook(ToolTask, {
			beforeTool: async (call, api, context) => {
				if (call.name !== "bash" || !isRisky(call.arguments)) return undefined;
				const key = digest(call.arguments); // other arguments, another question
				const state = await api.readSignal(Approval, key, context);
				// One deadline per question: later passes reuse the memoized one.
				const until = await api.memo(`approvals.until.${key}`, api.now() + DAY, context);
				if (state === undefined) return { sleep: { signals: [Approval.key(key)], until } };
				if (state.kind === "expired") return { block: "No approval within a day" };
				return state.value.allow ? undefined : { block: "Not approved" };
			},
		}),
	],
});
```

- 遇到第一个 `block` 或 `sleep` 就会中断钩子链。只有整轮检查顺利通过，工具调用才会执行，此后它不会再触发 `beforeTool`。
- 等待期间，调用槽位处于 `sleeping` 状态。显示审批问题的一方通过 `harness.signal()` 和该槽位的任务 ID 传回答案。
- 安装或移除扩展及重新打开 Harness 时，会唤醒已挂起的门控钩子，由当前安装的钩子重新作出决定。如上例所示，应缓存截止时间，并让钩子的副作用保持幂等，因为每次唤醒都会重新执行。
- 批准仅对审批时看到的参数生效。如果后续钩子改写了参数，调用就可能使用未经批准的参数运行。安排这类扩展的顺序时应考虑这一点。
- 违反规则的休眠会以 `invalid_park` 错误结果结束调用。例如没有提供 `until` 或任何信号，或重复使用已经等待过的键。

### 运行结束前的工作

`afterRun` 钩子在给出回答后启动可持久化的任务，无需工具调用。例如，一次运行修改了文件，钩子可以启动项目测试。钩子返回用 `hookTask()` 构造的任务，生成任务会将这些任务创建为自己的子任务，并等它们完成后才结束运行。

```typescript
import { defineExtension, GenerationTask, hook, hookTask, ToolResultEntry } from "@earendil-works/pi-durable";

const TestsAfterEdits = defineExtension({
	name: "tests-after-edits",
	tasks: [RunTests], // a task of yours, defineTask(): runs the tests, then commits its result
	hooks: [
		hook(GenerationTask, {
			afterRun: async (run, api, context) => {
				// The run's own entries, also those a compaction summarized.
				const range = { minEntryId: run.first, maxEntryId: run.last, order: "ascending" } as const;
				const { items } = await api.entries(range, 1000, undefined, context); // page with `next` for longer runs
				const edited = items.some((entry) => {
					const message = entry.model?.[0];
					return ToolResultEntry.is(entry) && message?.role === "toolResult" && message.toolName === "edit";
				});
				return edited ? { tasks: [hookTask(RunTests, { command: "npm test" })] } : undefined;
			},
		}),
	],
});
```

- **触发时机**是给出最终回答或一轮工具调用返回 `terminate` 后。如果 `onYield` 让运行继续，钩子会等待后续的最终回答。失败或中止后不会触发。
- **先交付回答**。在调用这些钩子前，回答已经提交，本次运行的输入结果已经是 `done`，所以 `Submission.wait()` 在回答可用时便会完成。
- **任务完成前保持繁忙**。`pi.live.run` 会保留，`run.afterRun` 会列出任务。对话保持繁忙，`waitForIdle()` 也会等待这些任务。停止操作会中止它们，崩溃恢复后会继续执行它们。如果在任务创建前崩溃，恢复时会再次询问钩子。任务一经创建，就只会恢复这些任务。
- **期间收到的输入**。引导消息和后续消息都会排队，任务结束后启动下一次运行。带 `whenBusy: "reject"` 的输入和继续请求会抛出 `ConversationBusy`。
- **向模型传递结果**。任务在提交前获取自己的对话句柄（`const handle = (await runtime.conversation(runtime.conversationId, context))!`），并在自己的表写入前用 `handle.admit(tx, draft)` 在提交内受理写入请求或后续消息，例如「测试失败……」。两者都在运行结束时写入对话。写入请求先于所有排队的用户输入，后续消息和其他输入一样按排队顺序处理。后续消息会启动一次修复运行，它有新的轮次预算，也会再次询问 `afterRun`。扩展应限制这类循环的次数。
- **无效请求**包括未安装或内置的任务、非 JSON 输入和抛出异常的 `initial()`。Harness 会通过 `onReport` 将问题归到钩子所属的扩展并跳过请求，运行仍会结束。

### 确认回答前与工具调用轮结束前的工作

`onYield` 和 `afterTools` 钩子也会以相同方式返回用 `hookTask()` 构造的任务，作为生成任务的子任务。

```typescript
const Reviewer = defineExtension({
	name: "reviewer",
	tasks: [Review, AskToGoOn], // tasks of yours
	hooks: [
		hook(GenerationTask, {
			// Review completes with a YieldDecision: { continue: "Explain your reasoning." } sends the agent back.
			onYield: async () => ({ tasks: [hookTask(Review, null)] }),
			// AskToGoOn completes with an AfterToolsDecision: { terminate: true } ends the run after this round.
			afterTools: async () => ({ tasks: [hookTask(AskToGoOn, null)] }),
		}),
	],
});
```

- **`onYield` 的任务决定是否采纳回答**。回答已经出现在对话记录中，但本次运行的输入仍未确定结果，所以 `Submission.wait()` 和所有调用者只会收到获任务采纳的回答。任务通过 `docs["pi.live"].run.yield.answer` 读取回答条目。按创建顺序，第一个以包含有效用户输入的 `{ continue }` 完成的任务，会让智能体在同一次运行中接着工作，除非期间已有用户消息或重置排队。如果输入无效，就检查下一个任务。需要审核回答时可用 `onYield`，需要处理已经采纳的回答（例如发送给用户）时可用 `afterRun`。
- **`afterTools` 的任务在本轮结束前运行**。如果有任务以 `{ terminate: true }` 完成，本次运行就会结束，效果等同于此轮所有调用都要求结束。任务可在进入终态的提交中提交引导消息，让智能体调整方向。除 `null` 或 `AfterToolsDecision` 以外的其他结果都会被报告并忽略。
- **挂起**。这些任务可以休眠并等待信号，例如等待人工答复。等待期间，Session 无须维持运行进程。

## 创建其他对话和分叉

```typescript
const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
const fork = await root.fork(entryId, { ownership: { kind: "ownerless" } }, context);
```

分叉可以访问父对话中截至 `entryId` 的条目，此后独立推进。它沿用父对话在该条目处的智能体配置，并获得新的模型提供商会话标识。两种方法都接受 `agent` 和 `init`，并在创建对话的同一次提交中应用。

## 中止和子智能体

`await root.abort(context)` 会停止对话。排队的输入会撤回，排队的写入会保留，当前工作中的所有任务都会中止。对话空闲后，此调用才会返回。

任务可以**拥有**对话。子智能体工具在 `api.commit()` 中以 `ownership: { kind: "task", taskId: api.taskId }` 创建子对话，再通过 `api.conversation(id)` 驱动它。

```typescript
const Subagent: Extension = defineExtension({
	name: "subagent",
	tools: [
		defineTool({
			name: "subagent",
			description: "Delegate a self-contained task to a subagent and get its answer back.",
			parameters: obj({ task: str() }),
			replay: "safe", // a rerun after a crash finds the same child and submission
			execute: async (args, api, context) => {
				const child = await api.commit(async (tx) => {
					// The ownership index remembers the child, so a rerun reuses it.
					const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
					if (existing !== undefined) return existing.id;
					// Starts as a copy of this conversation's agent: model, extensions, tools, cwd.
					const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
					// A cheaper model, and no subagents of its own.
					await configure(tx, created.id, { model: haiku, extensions: { remove: [Subagent] } });
					return created.id;
				}, context);
				await api.details({ conversationId: child }, context); // lets a UI attach to the child
				const request = { type: "input", content: args.task, requestId: `subagent:${api.taskId}` } as const;
				const settled = await (await (await api.conversation(child, context))!.submit(request, context)).wait(context);
				return { output: [{ type: "text", text: settled.status }] };
			},
		}),
	],
});
```

任务所拥有的工作随该任务的状态变化。

- 中止工具调用会中止子对话。工具调用失败也会中止子对话，例如 `execute()` 抛出异常，或进程崩溃打断了无法安全重放的调用。
- 子对话空闲后，父对话才会空闲。
- 使用 `{ background: true }` 创建的任务会形成边界。父对话中止后，这种任务拥有的工作会继续执行，也不会使父对话保持繁忙。使用 `root.abort(context, { background: true })` 会一并中止这种任务。

两个示例展示了产品代码中如何实现这两种模式。

- [`21-subagent-foreground.ts`](test/examples/21-subagent-foreground.ts) 实现了上面的工具并返回子对话的回答。界面通过工具调用的 `details` 找到子对话，然后将子对话的事件缩进显示在该调用下方。
- [`22-subagent-background.ts`](test/examples/22-subagent-background.ts) 用一个 `subagent` 工具管理持久化子智能体，可创建、发送消息（引导消息或后续消息）、等待、停止和列出子智能体。每个子对话都归一个后台任务所有，因此在父对话中按 Esc 不会中止子对话，等待父对话空闲时也无需等子对话结束。每条消息由一个后台报告任务投递。收到回答后，该任务会以一条后续输入将回答发回父对话。请求 ID 确保重启后不会重复发送消息或报告。

## 子任务

任务可以通过 `ownership: { kind: "task", taskId }` 创建归自己所有的子任务，并提交 `waiting` 状态来等待这些任务。

```typescript
pay: async (task, runtime, context) => {
	await runtime.commit(async (tx) => {
		const payments = [];
		for (const card of task.input.cards) {
			payments.push(await tx.createTask(Payment, { card }, { ownership: { kind: "task", taskId: task.id } }));
		}
		// Resume in `decide` once every payment is done; the first failure aborts the rest.
		return { status: "waiting", checkpoint: { phase: "decide", payments }, on: payments, policy: "failFast" };
	}, context);
},
decide: async (task, runtime, context) => {
	const outcomes = await runtime.outcomes(task.state.checkpoint.payments, context);
	// ...commit the checkout's own outcome
},
```

- **等待**。任务在等待期间不执行代码。使用 `allSettled` 时，`on` 中的所有任务都结束后才会恢复。使用 `failFast` 时，第一个失败的子任务还会触发其余子任务中止。使用 `any` 时，任一任务结束即可恢复，`task.state.wake`（`{ reason: "tasks", ended }`）会列出已结束的任务。使用 `allSettled` 或 `any` 时，`on` 也可以指定其他任务。
- **完成**。如果任务已完成自身工作，而它所拥有的工作还在运行，任务就进入 `completing` 状态。此时结果已经确定，待它所拥有的工作全部结束后，任务才进入终态，`waitForTask()` 才会返回。结果为失败或中止时，会先中止它所拥有的工作。
- **中止**。中止自下而上执行。中止任务时，框架先中止该任务所拥有的工作，等这些工作结束后才启动该任务自己的中止处理函数，让每个任务撤销自己产生的影响。

[`23-child-tasks.ts`](test/examples/23-child-tasks.ts) 演示了一个包含四笔付款的结账流程，涵盖银行卡被拒、结账取消以及付款仍在运行时重启的情况。

## 任务图

`harness.watchTaskGraph(context)` 将 Session 中所有尚未进入终态的任务作为一个值来订阅，适合用于任务面板或调试，用法类似对话的 `watch()`。每个节点都包含一条指向所属任务的边（`owner`，直接归对话所有的任务没有这条边）、自己的状态、是否是后台任务（`background`）、是否已标记为中止，以及它所拥有的对话。

```typescript
const graph = await harness.watchTaskGraph(context);
graph.start(async (call) => {
	if (call.kind !== "value") return;
	for (const node of Object.values(call.value.tasks)) {
		const status = node.state.status === "waiting" ? `waiting on ${node.state.on.join(", ")}` : node.state.status;
		console.log(`${node.id} ${node.kind} ${status}`, node.owner ?? `conversation ${node.conversationId}`);
	}
});
```

创建任务的提交会将它加入图中，使它进入终态的提交会将它移出图中。图中的状态来自已提交的数据，包括 `pending`、`running`、`waiting`（带有 `on` 和 `policy`）、`sleeping`（设有相应条件时带有 `until` 和所等待的 `signals` 键）以及 `completing`（带有暂存结果的状态）。重启后，原本为 `running` 的任务会显示为 `pending`，直到再次运行。图中不显示 `pending` 的任务是否因缺少定义而受阻。这个信息可以用 `harness.inspect()` 查看。图中只列出尚未进入终态的任务。子智能体所属的任务进入终态后，该子对话之后创建的任务会成为顶层节点，而该对话仍通过 `ConversationRecord.owner` 关联到父对话。这个字段也存在于视图的 `conversation` 中。[`23-child-tasks.ts`](test/examples/23-child-tasks.ts) 会在付款运行期间打印结账任务树。

## 自定义状态

文档是带类型的 JSON 对象，会与条目一同提交。可以先定义文档，再在提交中编辑它。

```typescript
import { defineDoc } from "@earendil-works/pi-durable";

const Todos = defineDoc<{ items: string[] }>({
	kind: "app.todos",
	version: 1,
	scope: "conversation",
	history: "latest", // or "rewindable" to read old values with snapshotAsOf()
	fork: "initial", // what a fork starts with: "initial", "current", or "asOf"
	initial: () => ({ items: [] }),
	checkpointWhen: () => false, // required: true stores this change as a complete base, bounding replay
});

await root.commit(async (tx) => {
	(await tx.doc(Todos, root.id)).items.push("write docs");
}, context);
console.log(await harness.snapshot(Todos, root.id, context));
```

如果丢失某次提交的改动代价很小，例如应用自身的流式进度，可以先显示改动，再写入存储。

```typescript
await root.commit(
	async (tx) => {
		(await tx.doc(Todos, root.id)).items.push("draft"); // a document like Todos: latest, fork "initial"
	},
	context,
	{ persistence: { kind: "deferred", withinMs: 1_000 } }, // without withinMs: settings.progress.persistWithinMs
);
```

订阅回调和视图会立即看到改动。下一次有提交读取或写入该文档时，改动会随该次提交写入存储。在文档从内存中移除前、关闭 Harness 时也会写入，最迟约在 `withinMs` 后写入。`observeCommits()` 在改动写入时收到实际存入的内容。如果该次提交撤销了文档，观察者只会看到文档的撤销记录。崩溃会丢失尚未写入的改动。如果需要基于这个值生成持久化结果，必须在读取该值的同一次提交中完成。延迟持久化只适用于仅修改现有文档的提交，且这些文档必须设为 `history: "latest"` 和 `fork: "initial"`。提交中如有条目、新文档、任务状态等其他改动，就会立即写入存储。

`harness.watchDoc()` 可以像上面的视图订阅一样订阅单个文档。文档订阅读取的是该地址上的变化。文档被撤销时，回调会收到 `retired: true` 和上一次收到的值，操作列表为空。撤销该文档的提交本身即便也修改了文档，这次修改也不会传给订阅。之后在同一地址重新创建文档，同一个订阅会收到 `[["r", value]]`。任务文档的订阅随任务结束而进入 `ended` 状态，具体是在终结任务的提交所触发的撤销回调返回后结束。如果订阅从未启动，撤销回调没有送达，订阅会在 Harness 关闭时结束。收到撤销通知后，观察者紧接着会收到 `end({ kind: "ended" })`。创建或分叉对话的每次提交都会调用 `HarnessOptions.conversationCreated(tx, conversation)`，包括工具直接调用 `tx.createConversation()` 的情况，因此每个对话都会获得你定义的文档。`createConversation()`、`fork()` 和 `root()` 中的 `init` 在同一次提交中写入各次调用自己的数据。扩展的工具、区段和钩子通过 `api` 或 `input.read` 读取自己的文档，文档缺失时使用默认值。参见 [`10-extension-state.ts`](test/examples/10-extension-state.ts)。

## 用量与成本

每个对话都在 `docs["pi.usage"]` 中记录 token 用量与成本总计。模型响应按 `provider/model` 汇总，上报用量的工具结果按工具名汇总。失败和中止的尝试也会计入。可用下面的方法查询整个 Session 的用量。

```typescript
const usage = await harness.usage(context); // { models: { "openai/gpt-6-sol": Usage }, tools: {...} }
```

## 存储

| 后端 | 导入 | 说明 |
|---|---|---|
| 内存 | 从包的根入口导入 `MemoryStorage` | 所有数据只保存在内存中。 |
| IndexedDB | 从 `@earendil-works/pi-durable/storage/indexeddb` 导入 `IndexedDbStorage`，使用 `IndexedDbStorage.open(name)` | 仅适用于浏览器，使用一个 IndexedDB 数据库。 |
| SQLite | 从 `@earendil-works/pi-durable/storage/sqlite/node` 导入 `openNodeSqliteStorage`，使用 `openNodeSqliteStorage(file)` | 使用一个数据库文件。在 WAL 模式下使用 `synchronous = NORMAL`，已提交的数据在进程崩溃后仍然保留，断电或宿主故障时最新的提交可能丢失。 |
| JSONL | 从 `@earendil-works/pi-durable/storage/jsonl/node` 导入 `openNodeJsonlStorage`，使用 `openNodeJsonlStorage(directory, context)` | 使用同一目录下的仅追加文件。传入 `{ fsync: true }`，会先刷盘该次提交写入的文件（若该次提交创建了文件，还会同步目录），再写入提交标记。若要查看由另一个进程写入的目录，传入 `{ readOnly: true }`。完整历史也保存在内存中，因此内存占用会随历史增长。长时间运行的智能体宜使用 SQLite。 |
| Cloudflare Durable Object | 从 `@earendil-works/pi-durable/storage/sqlite/cloudflare` 导入 `openDurableObjectSqliteStorage`，使用 `openDurableObjectSqliteStorage(ctx.storage)` | 使用一个由 SQLite 支持的 Durable Object 的 SQLite 存储，每次提交对应一次存储事务。 |

在浏览器中，用 `await IndexedDbStorage.open(name)` 打开 IndexedDB 存储。同一时间只能有一个使用方持有数据库。
用 [Web Lock](https://developer.mozilla.org/docs/Web/API/Web_Locks_API) 在整个使用期间持有锁，避免多个标签页或 worker 同时打开。
若需要长期保留数据，请调用 `await navigator.storage.persist()`。

共享数据库时，SQLite 存储可以用前缀区分自己的表和索引。将 `{ prefix: "pi_" }` 传给
`SqliteStorage.open(database, options)`、`openNodeSqliteStorage(path, options)` 或
`openDurableObjectSqliteStorage(ctx.storage, options)`。存储层会将带前缀的名称直接写入 SQL，无需适配器提供支持。
前缀必须是合法的 SQLite 标识符，不能以 `sqlite_` 开头。宿主也可能保留其他前缀，例如
Durable Objects 保留了 `_cf_`。更改前缀不会迁移现有数据。

使用 Cloudflare 适配器以同一个存储对象打开的多个 Pi 存储实例，会自动共享一个操作队列。
若要与宿主的表共用数据库，请创建一个适配器，让 Pi 和宿主的所有查询都经由它执行。
直接调用底层存储会绕过该队列，这些操作可能会随某个 Pi 事务一起回滚。

```typescript
const database = new DurableObjectSqliteDatabase(ctx.storage);
const piStorage = await SqliteStorage.open(database, { prefix: "pi_" });
await database.exec("CREATE TABLE IF NOT EXISTS host_notes (text TEXT)");
await database.run("INSERT INTO host_notes (text) VALUES (?)", text);
```

每个存储同一时间只允许一个进程写入，存储层不提供跨进程锁。打开 JSONL 存储也会写盘，具体包括截断未完整写入的行和未经确认的辅助文件记录，以及删除因后续提交而失效的辅助文件记录。因此，查看另一个进程正在写入的目录时，要用 `{ readOnly: true }` 打开。只读打开全程无需写盘，会在内存中跳过同样的记录，并保持打开时已提交的状态。其 `commit()` 会以 `JsonlStorageReadOnlyError` 拒绝。如果只读打开恰好与提交并发，则会重试打开操作。可移植的 SQLite 和 JSONL 核心实现（`/storage/sqlite`、`/storage/jsonl`）无需 Node API 即可运行，例如在 Bun 或 Cloudflare Durable Objects 中。为其提供异步的 `SqliteDatabase` 接口，或 `@earendil-works/pi-durable/env` 中的 `FileSystem` 即可。

SQLite 适配器需要实现返回 Promise 的 `exec`、`run`、`get`、`all`、`transaction` 和 `close`。`run`、`get` 和 `all` 接受 SQL 文本和按位置绑定的参数。适配器可以按 SQL 文本缓存预编译语句。事务回调会收到事务句柄，事务内的所有操作都必须通过该句柄执行。回调结束后，句柄即失效。适配器必须将无关操作和其他事务排队，等当前事务结束再运行，因此在回调里直接调用 `database` 并等待返回，会一直等下去。

```typescript
await database.transaction(async (transaction) => {
	await transaction.exec("CREATE TABLE example (value TEXT)");
	await transaction.run("INSERT INTO example (value) VALUES (?)", "stored atomically");
});
```

自定义后端的 `commit(batches, receive, context)` 按顺序存储 `batches`。每个批次是一次原子提交，有独立的序号，并依据前面批次提交后的状态校验。整个过程应尽量减少往返次数。后端会在第一个未通过自身校验的批次处停止，校验项包括全局 ID、文档操作和复制解析。之前的批次保留在存储中，该批次和之后的批次均不写入。成功写入持久存储后，后端会为每个已存批次依次同步调用 `receive(index, seq)`，随后返回 `{ stored, refused? }`。如果结果不明确，例如连接断开、语句执行失败或 `COMMIT` 失败，Promise 会被拒绝。`receive` 是持久化回执。Session 稍后会逐个发布这些批次，确保内存状态和各个视图始终只看到完整发布的批次。`receive` 不调用任何 Storage 方法，也不会抛出异常。自定义后端可以用任何兼容 Vitest 或 Jest 的运行器执行共享的兼容性测试，其中也会检查这项行为。

```typescript
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { describe, expect, it } from "vitest";

registerStorageConformance({ describe, expect, it }, "My Storage", async (use) => {
	const storage = await openMyStorage();
	try {
		await use(storage);
	} finally {
		await closeMyStorage(storage);
	}
});
```

包的根入口会加载 pi-schema，因为工具任务使用 pi-ai 的 `validateToolArguments()` 校验参数。

## 错误

错误的影响由三条规则决定。

1. **存储错误会使 Harness 终止。** 遇到错误的调用以该错误拒绝。之后的所有调用和当前仍在等待的调用均以 `SessionFailed` 拒绝，其 `cause` 为该错误。订阅以 `failed` 结束，正在运行的任务收到中止信号，`onReport` 收到一次错误报告，随后 Harness 自行关闭。Harness 不执行重试，自定义存储需要自行重试其暂时性错误。重新打开即可恢复。提交具有原子性，因此存储仍保持一致，使用同一个 `requestId` 重新提交就能找到先前已受理的提交请求。
2. **无效的读取只会使该次调用失败。** 用无效游标读取、读取未知对话或读取文档未保留的历史时，存储层会抛出 `StorageRequestError`。主动取消读取也只会影响该次调用。该例外只适用于读取。`commit()` 或 `mintId()` 抛出的任何错误（包括 `StorageRequestError`）都会按第 1 条规则使 Harness 终止。
3. **应用代码抛出的异常只影响它所在的执行单元。** 任务阶段抛出异常时，该任务失败。工具抛出异常时，该工具调用返回错误结果。钩子抛出异常时会报告错误并跳过该钩子，其中 `beforeTool` 会阻止调用。提交回调抛出异常时，该次提交会回滚。监听器抛出异常或返回被拒绝的 Promise 时会报告错误，其余监听器继续运行。唯一的例外是宿主 `RegistryReader` 的 `snapshot()` 抛出异常。Harness 无法在缺少它的情况下调度，因此会按存储错误处理并终止。

无论是调用 `close()` 还是存储错误导致关闭，Harness 关闭完成后 `harness.closed` 都会完成。宿主可以用以下方式在故障后重启。

```typescript
harness.closed.then((end) => {
	if (end.kind === "failed") reopen(end.error);
});
```

故障发生后 Harness 会自行关闭，即使存储未能正常关闭，`closed` 也会在关闭流程结束后完成。关闭时会等待正在运行的任务代码返回，因此忽略中止信号的代码会延后 `closed` 的完成时间。

## 示例

可运行的示例位于 [`test/examples`](test/examples)。在此包目录下运行以下命令即可执行其中一个示例。

```bash
node --conditions=source --experimental-strip-types test/examples/13-chat.ts
```

| 示例 | 内容 |
|---|---|
| [13-chat](test/examples/13-chat.ts) | 一次问答 |
| [15-real-model](test/examples/15-real-model.ts) | 流式接收 OpenAI 的回答 |
| [16-coding-tools](test/examples/16-coding-tools.ts) | 在 JSONL 存储上执行一轮调用工具的对话 |
| [17-print](test/examples/17-print.ts) | 打印模式，提交提示词并打印回答 |
| [18-json](test/examples/18-json.ts) | JSON 模式，使用 SQLite、JSONL 或内存存储，输出原始视图操作，或输出每次变化时追加的条目与 `pi.live` |
| [19-inbox](test/examples/19-inbox.ts) | 对话忙碌时的引导消息、后续消息、写入和撤回 |
| [20-late-join](test/examples/20-late-join.ts) | 运行过程中接入视图，先看到正在运行的工具输出，再收到流式回答 |
| [21-subagent-foreground](test/examples/21-subagent-foreground.ts) | 可安全重放的子智能体工具，工具调用拥有子对话，并在调用下展示子对话的记录 |
| [22-subagent-background](test/examples/22-subagent-background.ts) | 可在重启后恢复的持久化子智能体，支持创建、引导、停止和列出，并会回传回答 |
| [23-child-tasks](test/examples/23-child-tasks.ts) | 一个结账任务拥有并等待四笔付款，涵盖 `failFast`、中止和重启 |
| [24-compaction](test/examples/24-compaction.ts) | 对长对话执行后台压缩、手动压缩和上下文溢出后的压缩 |
| [25-coding-agent](test/examples/25-coding-agent.ts) | CodingTools、从设置对象实时读取的设置，以及跟随对话目录的环境 |
| [26-plan-mode](test/examples/26-plan-mode.ts) | 用带独立文档的扩展实现只读计划模式，通过 `configure()` 切换 |
| [27-reviewer](test/examples/27-reviewer.ts) | 有独立模型、扩展、工具、目录和审查循环的审查对话 |
| [28-sandbox-per-conversation](test/examples/28-sandbox-per-conversation.ts) | 从应用文档查找每个对话各自的环境 |
| [29-tool-override](test/examples/29-tool-override.ts) | 为部分对话提供同名的 bash 工具，再用包装器对最终选用的 bash 工具计时 |
| [30-reload-and-restart](test/examples/30-reload-and-restart.ts) | 在调用期间重载扩展，并在重启后保留已存储的配置选择 |
| [31-transcript](test/examples/31-transcript.ts) | 客户端通过窗口化视图读取对话记录，涵盖实时追加、停滞导致出现缺口、加载缺失的记录和更早的分页，以及用 `from` 恢复 |
| [32-tests-after-edits](test/examples/32-tests-after-edits.ts) | 用 `afterRun` 钩子在每次修改了文件的运行结束后执行测试，测试失败时再运行一次以修复，期间输入在队列中等待 |
| [33-turn-limit-and-continue](test/examples/33-turn-limit-and-continue.ts) | 每个对话的轮次上限、`runFailure`，以及无须用户发送消息即可继续运行 |
| [34-submit-in-commit](test/examples/34-submit-in-commit.ts) | 通过 `admit(tx, draft)` 和 `whenIdle: "reject"` 在宿主自己的提交中受理访客的引导消息 |
| [35-durable-on-the-store](test/examples/35-durable-on-the-store.ts) | 在 Chord 宿主的存储中，以 `StoreStorage` 运行 Harness，与 Chord 对象自己的表共存，并共享一条提交队列、一个 ID 分配器和一次导出 |
| [36-durable-views](test/examples/36-durable-views.ts) | Chord 对象通过 `self.follow` 跟随 Durable 视图，展示视图的帧，以及读取所跟随值的成员 |
| [37-harness-registry](test/examples/37-harness-registry.ts) | 在 Chord 对象中运行 Harness，通过 Chord 注册表提供扩展，并让跟随方在当前 Harness 关闭时切换到下一个 |
| [38-signals](test/examples/38-signals.ts) | `defineSignal()`、`harness.signal()` 的各种结果，以及提前到达的信号如何立即唤醒任务 |
| [39-ask-a-person](test/examples/39-ask-a-person.ts) | 任务休眠并限时等待人工回答，先演示按时回答，再演示超时且拒绝迟到的回答，以及休眠期间调用 `wake()` |
| [40-tool-waits-for-webhook](test/examples/40-tool-waits-for-webhook.ts) | CI 工具挂起等待 webhook 信号，演示挂起前崩溃后的恢复（使用幂等性记录）以及挂起期间停止（`cancel`） |
| [41-tool-polls](test/examples/41-tool-polls.ts) | 工具挂起到指定时间，再以退避方式轮询耗时作业 |
| [42-parallel-children](test/examples/42-parallel-children.ts) | 使用 `executeTool(..., { wait: false })` 和 `policy: "any"` 挂起，在多次唤醒中按键收集结果 |
| [43-subagent-waits](test/examples/43-subagent-waits.ts) | 子智能体工具挂起等待 `SubmissionSettled`（`notify`），其子对话也在挂起等待人工回复 |
| [44-approval-gate](test/examples/44-approval-gate.ts) | `beforeTool` 中按参数区分的审批，保存截止时间，另有一道每次唤醒都发起的审批，并演示拒绝和超时 |
| [45-review-on-yield](test/examples/45-review-on-yield.ts) | `onYield` 审查任务返回 `{ continue }` 让智能体继续执行，已排队的用户消息优先于该结果 |
| [46-after-tools-terminate](test/examples/46-after-tools-terminate.ts) | `afterTools` 任务询问是否继续，先接收引导消息，再返回 `{ terminate: true }` |
| [47-fit-images](test/examples/47-fit-images.ts) | 在存储前将图像调整到模型限制内，分别用 `fitImage` 处理随输入附带的照片，以及用 `fit-images` 扩展处理工具截图 |
| [00](test/examples/00-conversation.ts)–[12](test/examples/12-recovery.ts) | 底层机制，包括 Session、文档、分叉、订阅、Harness、智能体配置、重载、扩展状态、任务和恢复 |

调用 OpenAI 的示例需要 `OPENAI_API_KEY`。其余示例大多使用模拟提供商。

## 设计文档

- [`docs/spec.md`](https://github.com/earendil-works/pi/blob/main/packages/durable/docs/spec.md) 是正式规范。

可运行的基准测试命令包括 `npm run bench:storage`、`npm run bench:storage:memory`、`npm run bench:tool-output` 和 `npm run bench:nested-tools`。

## 许可证

MIT
