# Durable 规范

`@earendil-works/pi-durable` 是一个支持持久化、可扩展的智能体运行框架。本文是正式规范。规范使用以下现有包中的类型。

```ts
import type { Context } from "@earendil-works/chord/context";
import type { Draft, Op } from "@earendil-works/chord/delta";
import type { JsonRepresentation, JsonValue } from "@earendil-works/chord/json";
import type { WatchCall, WatchEnd, WatchHandle } from "@earendil-works/chord/watch";
import type {
  AssistantMessage,
  CacheRetention,
  DeferredHandle,
  Message,
  Models,
  ModelThinkingLevel,
  TextContent,
  Tool,
  ToolCall,
  ToolReference,
  ToolResultMessage,
  Transport,
  UserMessage,
} from "@earendil-works/pi-ai";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

type JsonObject = { [key: string]: JsonValue };
type TaskOutcomeError = { message: string; detail?: JsonValue };
```

Durable 采用 pi-ai PR 中定义的对话记录 `SystemMessage` 契约。该 PR 合并后，`Message` 将包含这个类型。 [pi-ai PR #9548](https://github.com/earendil-works/pi/pull/9548)

> `Session` 以原子方式提交不可变的 Entry、完整的 Task 记录和由 Chord 跟踪的 Document。可观察的状态都已经提交。标记为 deferred commit（延迟提交）的变更可以在写入 Storage 前被观察到（§4.1）。

## 1. 术语与不变量

- **Session**（会话层）管理一条 **mutation line**（串行执行变更的队列），以及 Conversation、Entry、Task、Submission 和 Document。
- **Conversation**（对话）界定一份对话记录的范围，可以从另一个 Conversation 执行 fork（分叉）。
- **Entry**（条目）是对话记录中的一条不可变记录。
- **Task**（任务）是附属于一个 Conversation 的持久化状态机。
- **Submission**（提交请求）代表向 Conversation 发起的输入、写入或继续请求。`submit()` 返回用于查询或等待结果的 `Submission` 句柄。
- **Document**（文档）是可变的 JSON 状态，由间隔保存的完整 **base**（基底）和 Chord 操作表示。自最近 base 以来的操作批次可作为 **delta**（增量）写入 Storage。
- **definition**（定义）是描述单个 Document 或一个 Document family（文档族）的带类型标记。
- **source**（源）向 Chord 公开已提交的 Document 变更，同时封装可变对象。
- 一个 **turn**（轮次）包含一次助手响应及其发起的工具调用。一次 **run**（运行）包含从输入获准进入 Conversation 到最终回答的一系列 turn。相邻 turn 之间是 turn boundary（轮次边界，§6）。run 进行期间，Conversation 处于繁忙状态。

必须满足以下不变量。

1. 一次 Session 提交中的所有记录和文档写入都是原子的。
2. Storage 将提交持久化后，要等对应的存储调用结束，再按 mutation line 的顺序发布（§4）。即便该调用随后以拒绝结束，也要遵循这一规则。若提交在持久化前失败，则不发布。Session 一旦失败，就停止发布。因另一个错误导致 Session 失败后才结束存储调用或才轮到发布的提交，已经持久化但尚未发布，重新打开 Session 即可恢复（§10.1）。对于 deferred commit （§4.1），在内存接纳该提交且之前的提交均已发布后，向订阅和 Conversation view 发布。写入存储后，再向 `observeCommits()` 发布。
3. 可见进度都已持久化，deferred commit 包含的进度除外。订阅看到的状态最多可以领先 Storage 一个提交窗口（`withinMs`），崩溃时这部分进度会丢失。只有调用者显式标记延迟，并且提交只修改已有的 Conversation 文档，且这些文档的策略为 `history: "latest"` 和 `fork: "initial"` 时，才能 deferred commit （§4.1）。写入存储的每份文档都是内存曾经持有的状态。
4. 外部副作用在 Session 的变更事务之外执行。
5. 条目和 ID 不可变，写入一经提交就永远不会复用。
6. 事务回调一结束， Document draft 即被彻底撤销。Session 在此时同步准备或中止所有尚未结束的变更。赋给草稿的值按值复制，且必须是严格的 JSON。
7. mutation line 每次只执行一个提交回调，但各提交的存储操作可以重叠（group commit，§4）。如果回调第一次读取或写入某个键时，该键已由尚未发布的提交写入，则回调等待该提交完成存储和发布后才继续。提交和每个提交的结果均按 mutation line 顺序发布或交付。提交和关闭观察者同步运行，仅用于捕获不可变状态。文档状态和订阅的用户回调随后作为微任务运行， mutation line 无须等待这些微任务。
8. 存储错误会使当前打开的 Session 彻底失败（§10.1），必须重新打开。由此失败的提交一律不发布，除非 Storage 已持久化该提交并提供 durability receipt（持久化回执）。准备和生成 checkpoint 时的失败发生在提交进入存储之前，按正常流程回滚。

## 2. 核心记录

具体的 JSON 表示可以添加内部管理字段，但必须遵守以下契约。

```ts
declare const idBrand: unique symbol;
type Id<Kind extends string, Type = unknown> = number & {
  readonly [idBrand]: {
    readonly kind: Kind;
    readonly type: Type;
  };
};
type ConversationId = Id<"conversation">;
type EntryId = Id<"entry">;
type TaskId<Result = unknown> = Id<"task", Result>;
type SubmissionId = Id<"submission">;
type DocumentId = Id<"document">;

declare const seqBrand: unique symbol;
/** Strictly increases between commits; gaps are permitted. */
type Seq = number & { readonly [seqBrand]: "sequence" };
const ROOT_CONVERSATION_ID = 1 as ConversationId;

type ConversationOwnership =
  | { readonly kind: "ownerless" }
  | { readonly kind: "task"; readonly taskId: TaskId };

type ConversationRecord = {
  readonly id: ConversationId;
  readonly parent?: {
    readonly conversationId: ConversationId;
    readonly at: EntryId;
  };
  readonly owner?: {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
  };
};
```

所引用的 pi-ai 类型定义如下。

```ts
interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: Tool[];
  toolsRemoved?: ToolReference[];
  timestamp: number;
}
```

在 pi-ai 中，首条消息的 `content` 是基础提示词，后续消息的 `content` 是追加指令。`sections` 是按顺序应用的具名补丁。字符串表示添加或替换段落，`null` 表示移除段落。在同一条消息里先应用 `toolsRemoved`，再应用 `toolsAdded`。按对话记录中的顺序回放全部系统消息，就能得到实际生效的提示词和工具集合。

Durable 始终写入 `content: ""`。提示词的各部分，包括前言，均为从对话的智能体配置解析出的具名段落（§7.4）。

```ts
type ContextEdit = {
  readonly target: EntryId;
} & (
  | { readonly action: "omit"; readonly messages?: never }
  | { readonly action: "replace"; readonly messages: readonly Message[] }
);

type EntryRecord = {
  readonly id: EntryId;
  readonly conversationId: ConversationId;
  readonly kind: string;
  readonly model?: readonly Message[];
  readonly data?: JsonValue;
  readonly head?: EntryId;
  readonly edits?: readonly ContextEdit[];
  readonly byTaskId?: TaskId;
};

type EntryDraft = Omit<EntryRecord, "id" | "conversationId" | "byTaskId" | "head"> & {
  readonly head?: EntryId | "self";
};

type SubmissionRecordBase = {
  readonly id: SubmissionId;
  readonly conversationId: ConversationId;
  readonly requestId?: string;
  /** Where its settlement is delivered as a signal (section 5.7). */
  readonly notify?: SubmissionNotify;
};

/** A task, and the key under which it gets `SubmissionSettled`. */
type SubmissionNotify = { readonly taskId: TaskId; readonly key: string };

type SubmissionRecord =
  | (SubmissionRecordBase & {
      readonly type: "input";
    } & (
      | {
          readonly status: "queued";
          readonly entry?: never;
          readonly answer?: never;
          readonly reason?: never;
          readonly detail?: never;
        }
      | {
          readonly status: "placed";
          readonly entry: EntryId;
          readonly answer?: never;
          readonly reason?: never;
          readonly detail?: never;
        }
      | {
          readonly status: "done";
          readonly entry: EntryId;
          readonly answer: EntryId;
          readonly reason?: never;
          readonly detail?: never;
        }
      | {
          readonly status: "unanswered";
          readonly entry?: EntryId;
          readonly answer?: never;
          readonly reason: string;
          readonly detail?: JsonValue;
        }
    ))
  | (SubmissionRecordBase & {
      readonly type: "write";
    } & (
      | {
          readonly status: "queued";
          readonly entry?: never;
          readonly answer?: never;
          readonly reason?: never;
          readonly detail?: never;
        }
      | {
          readonly status: "done";
          readonly entry: EntryId;
          readonly answer?: never;
          readonly reason?: never;
          readonly detail?: never;
        }
      | {
          readonly status: "unanswered";
          readonly entry?: never;
          readonly answer?: never;
          readonly reason: string;
          readonly detail?: JsonValue;
        }
    ))
  /** A run without a user message (section 6): no entry, never queued. */
  | (SubmissionRecordBase & {
      readonly type: "continue";
    } & (
      | {
          readonly status: "placed";
          readonly entry?: never;
          readonly answer?: never;
          readonly reason?: never;
          readonly detail?: never;
        }
      | {
          readonly status: "done";
          readonly entry?: never;
          readonly answer: EntryId;
          readonly reason?: never;
          readonly detail?: never;
        }
      | {
          readonly status: "unanswered";
          readonly entry?: never;
          readonly answer?: never;
          readonly reason: string;
          readonly detail?: JsonValue;
        }
    ));

type SubmissionSettlement =
  | { readonly status: "done"; readonly answer: EntryId }
  | { readonly status: "unanswered"; readonly reason: string; readonly detail?: JsonValue };

type SubmissionCreate = SubmissionRecord extends infer Record
  ? Record extends SubmissionRecord
    ? Omit<Record, "id">
    : never
  : never;
```

ID 的品牌类型只在编译时存在。ID 和序列号在内存、JSON、JSONL 和 SQLite 中都是普通数字。代码仅在可信的创建或解码边界赋予品牌类型。序列号使用独立的品牌类型，以防把实体 ID 当成文档提交位置。

对话历史的父子关系和任务所有权相互独立。

- `parent` 决定继承的条目和历史文档。
- `owner` 记录任务归属，并连接各作用域，以便中止子树和遍历空闲状态。访问控制独立于这个字段。
- 创建对话时始终显式传入 `ConversationOwnership`。Session 根据指定任务推导出持久化所有者所属的对话，调用者无需构造持久化记录中的所有者对。

即使拥有该对话的任务进入终态，对话仍保留其所有者记录。

### 2.1 Entry 与上下文

Entry ID 在整个 Session 内全局唯一且有序。`parent.at` 指向父 Conversation 历史中对子 Conversation 可见的一个条目。

当前对话记录是从最新适用的 `head` 到末尾的原始条目区间。条目上的 `head` 会改变后续上下文，较早的条目仍保存在存储中。遍历分叉时先访问子 Conversation 的条目，再访问父 Conversation 的条目，并依次以各层的 `parent.at` 为上限。

上下文按以下步骤推导。

1. 在截止点及其之前，找到带有 `head` 的最新可见条目 `H`。
2. 令 `from = H.head`。若不存在 `H`，则从对话记录的起点开始。
3. 扫描从 `from` 到截止点的可见条目。
4. 对于每个目标，以这个区间内最新的编辑为准。`omit` 跳过目标的模型消息，`replace` 则用编辑自身的 `messages` 替换目标的消息。
5. 若存在 `H`，上下文条目由 `H` 和区间内所有不带 `head` 的条目依次组成。否则直接使用区间内的全部条目。
6. 保留所有依赖其在对话记录中所处位置的系统消息，以及它们对工具和段落的变更。
7. 对每条助手消息，在它和下一条助手消息之间查找工具结果。按工具调用顺序将结果移到对应助手消息之后，放在两者之间原有的用户或系统消息之前。提供商协议要求工具结果紧随对应的调用。
8. 为每个缺少结果的调用合成一个错误结果，例如分叉截断或对话尾部中断时。丢弃前面没有对应调用的工具结果。
9. 后续发给提供商的请求应排除不含模型消息的条目，以及停止原因是 `aborted`、`error` 或 `deferred` 的助手消息。
10. 如果第一条系统消息前面只有用户消息，或该消息属于基准条目，则把它移到最前面。当存在 `H` 时，基准条目是 `H` 之后的第一个 `pi.system` 条目，前提是没有编辑以它为目标。压缩或重置后，生成任务会在首次请求前写入这一条目，其中包含所有生效的段落和工具，并省略保留的 `pi.system` 条目。当不存在 `H` 时，第一个 `pi.system` 条目就是基准条目，除非更早的条目已在原始消息或编辑的替换消息中包含系统消息，即使该系统消息后来被编辑省略也算。只有满足基准条件，才表示生成任务在首次请求前，或在原本没有系统消息的智能体首次获得系统消息时，将当时生效的全部段落和工具写入了该条目。一次运行的输入会在生成任务渲染系统提示词之前提交，因此上下文原本会从输入或保留的历史开始，后者可以包含助手消息。提供商只将位于开头的系统消息视为初始提示词和工具集合。如果缺少这样的开头，后续工具变更会改写请求的工具列表，使整个提示词缓存失效。只有第一条系统消息会移动，因此回放得到的段落和工具相同。前面已有助手消息的其他系统消息留在原处，移动会改变其含义。因此，如果基准条目前面还保留着其他种类的系统消息，基准条目就无法移到开头。存储的条目和 `contributions` 保持提交顺序。

Conversation view （§9.3）按 ID 顺序提供可见条目的一个窗口，`head` 标记保留在原位。`Conversation.context()` 推导当前对话记录。UI 和模型上下文各自消费和归约条目。对于窗口外的条目，可通过所属的 `Conversation` 对象，用基于游标的 `entries()` 方法扫描。

### 2.2 Harness 公开 API

以下是 v1 面向宿主的 API。

```ts
type ModelRef = {
  readonly provider: string;
  readonly modelId: string;
};

type UserInput = UserMessage["content"];

type SubmissionDraft = {
  readonly requestId?: string;
  /** Deliver `SubmissionSettled` to this task under this key in the commit that settles the submission (section 5.7). */
  readonly notify?: SubmissionNotify;
} & (
  | {
      readonly type: "input";
      readonly content: UserInput;
      readonly whenBusy?: "steer" | "followUp" | "reject";
      /** `reject`: an idle conversation rejects the input with `ConversationIdle` (section 6). */
      readonly whenIdle?: "reject";
      /** `keep`: a conversation abort or abort cascade leaves the input queued (section 6). */
      readonly onAbort?: "withdraw" | "keep";
      readonly entry?: never;
    }
  | {
      readonly type: "write";
      readonly entry: EntryDraft;
      readonly content?: never;
      readonly whenBusy?: never;
      readonly whenIdle?: never;
    }
  /** Start a run on the context as it is, without a user message; idle only (section 6). */
  | {
      readonly type: "continue";
      readonly content?: never;
      readonly entry?: never;
      readonly whenBusy?: never;
      readonly whenIdle?: never;
    }
);

type InputSubmissionDraft = Extract<SubmissionDraft, { readonly type: "input" }>;

/** Runs inside the creating commit, after the creation hook and the `agent` change. */
type ConversationInit = (tx: Tx, conversationId: ConversationId) => void | Promise<void>;

type ConversationCreateOptions = {
  readonly ownership: ConversationOwnership;
  /** Applied in the creating commit after the creation hook's copy, before `init`. */
  readonly agent?: AgentChange;
  readonly init?: ConversationInit;
};

type AnyTask = {
  readonly definition: {
    readonly name: string;
    readonly version: number;
    readonly initial: unknown;
    readonly phases: Readonly<Record<string, unknown>>;
    readonly abort: unknown;
    readonly migrate?: unknown;
    readonly hooks?: object;
  };
};

type HarnessOptions<Tool extends ToolRegistration = ToolRegistration> = {
  /** The pi-ai Models interface, or a function returning the current one, called at each use. */
  readonly models: Models | (() => Models);
  readonly registry: RegistryReader<Tool>; // section 7.1
  /** Run settings, or a function returning the current ones; read at each use either way. */
  readonly settings?: HarnessSettings | (() => HarnessSettings | undefined);
  /** Builds a conversation's environment. Never called on the Session line; may be async. */
  readonly env?: (
    target: { readonly conversationId: ConversationId; readonly cwd?: string; readonly read: DocumentReader },
    context: Context,
  ) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
  /** Runs in every commit that creates or forks a conversation, after the built-in creation hook (below). */
  readonly conversationCreated?: (tx: Tx, conversation: ConversationRecord) => void | Promise<void>;
  /**
   * Wall clock for sleeps, retries, message timestamps, and task lifecycle times, epoch milliseconds. Default
   * `Date.now`. Sleeping tasks store deadlines on it, so every process that opens one storage uses one clock.
   */
  readonly now?: () => number;
  /**
   * Arms every timer of the Session and Harness (section 5.6). `background` timers only free memory and may be
   * declined by returning `undefined`; the others pace or resume work. Default `setTimeout`, background timers
   * unreferenced, or declined in Cloudflare Workers and where they cannot be unreferenced.
   */
  readonly setTimer?: (
    callback: () => void,
    delayMs: number,
    options: { readonly background: boolean },
  ) => (() => void) | undefined;
  /**
   * Replaces the timer for sleeping tasks (section 5.6): called with `Harness.wake()` after open and whenever it
   * changes, in a microtask after the commit that changed it was adopted; the host arms its own wakeup and calls
   * `resume()` when it fires.
   */
  readonly onWake?: (wake: Wake) => void;
  /**
   * Failures that do not fail the calling operation, and the Session's failure, once; `report.kind` says where each
   * came from (section 10.1).
   */
  readonly onReport?: (report: Report) => void;
};

/** Curated pi-ai request options; absent fields use pi-ai defaults. */
type ConversationStreamOptions = {
  transport?: Transport;
  timeoutMs?: number;
  /** Provider/SDK retries inside one request attempt. */
  maxRetries?: number;
  maxRetryDelayMs?: number;
  headers?: Record<string, string>;
  metadata?: JsonObject;
  cacheRetention?: CacheRetention;
  deferred?: boolean | { window?: "15m" | "1h" | "24h" };
};

/** Durable generation attempt retries; the JSON shape of pi-ai `RetryPolicy`. */
type ConversationRetryPolicy = {
  enabled: boolean;
  maxRetries: number;
  baseDelayMs: number;
  maxAgentDelayMs?: number;
};

/** Automatic compaction thresholds (section 8.7); manual compaction ignores `enabled`. */
type CompactionPolicy = {
  /** Threshold and overflow compaction. */
  enabled: boolean;
  /** Room kept free for the answer: generation blocks to compact above `contextWindow - reserveTokens`. */
  reserveTokens: number;
  /** Approximate size of the recent context a summary keeps verbatim. */
  keepRecentTokens: number;
  /** Background compaction starts `backgroundTokens` below the blocking threshold; `0` disables it. */
  backgroundTokens: number;
};

/**
 * Of the harness (`HarnessSettings.compaction`) or of one conversation (`AgentState.compaction`). `modelOverrides` is
 * keyed by exact `"provider/modelId"`; each field it sets replaces the general one for that model. Readers resolve the
 * policy for the conversation and model they act for (section 8.7; see the reader table below).
 */
type CompactionSettings = Partial<CompactionPolicy> & {
  readonly modelOverrides?: Readonly<Record<string, Partial<CompactionPolicy>>>;
};

type ToolExecutionMode = "parallel" | "sequential";

/** How many queued items of one mode a boundary selects (section 6). */
type QueueMode = "all" | "one-at-a-time";

/** Read at every resolution and never copied; getters are fine. Synchronous: some readers run on the Session line. */
type HarnessSettings = {
  /** Default extension selection; absent: every installed extension, in install order. */
  readonly extensions?: readonly Extension[];
  readonly stream?: ConversationStreamOptions;
  readonly retry?: Partial<ConversationRetryPolicy>;
  readonly compaction?: CompactionSettings;
  readonly toolExecution?: ToolExecutionMode;
  readonly steeringMode?: QueueMode;
  readonly followUpMode?: QueueMode;
  /**
   * How long an inactive conversation keeps its last context read in memory, so its next run reads only newer entries.
   * Inactive: idle, or with all its live work parked (sleeping, waiting, or holding an outcome). Active conversations
   * always keep it; `0` drops it once the conversation is inactive.
   */
  readonly contextRetentionMs?: number;
  /** How long a loaded document no watch observes stays in memory after its last use (section 4). */
  readonly documentRetentionMs?: number;
  /** What a failed run does with the inputs queued behind it (section 6). */
  readonly afterFailedRun?: "keep" | "continue" | "withdraw";
  /** Restarts in a row without progress after which a task ends instead of running again (section 5.4). */
  readonly restartLimit?: number;
};

/** Resolved: every field over its built-in default, object fields merged. */
type Settings = {
  readonly extensions?: readonly Extension[]; // default: every installed extension, in install order
  readonly stream: ConversationStreamOptions; // default {}
  readonly retry: ConversationRetryPolicy; // { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 }
  readonly compaction: CompactionPolicy & Pick<CompactionSettings, "modelOverrides">; // { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000, backgroundTokens: 32768 }
  readonly toolExecution: ToolExecutionMode; // "parallel"
  readonly steeringMode: QueueMode; // "one-at-a-time"
  readonly followUpMode: QueueMode; // "one-at-a-time"
  readonly contextRetentionMs: number; // 600000
  readonly documentRetentionMs: number; // 600000
  readonly afterFailedRun: "keep" | "continue" | "withdraw"; // "keep"
  readonly restartLimit: number; // 5
};

/** Stored choices of one conversation; names, not objects. Unset fields follow the host. */
type AgentState = {
  model?: ModelRef;
  thinkingLevel?: ModelThinkingLevel;
  /** An array selects exactly these extensions, in order. An object edits the host default selection. */
  extensions?: string[] | { add?: string[]; remove?: string[] };
  /** Filters the selected extensions' tools: the enabled tools. An array enables exactly these, in order. */
  tools?: string[] | { remove: string[] };
  /**
   * Filters the enabled tools the model may call: the tools it is offered. Unset: all but deferred ones. An array:
   * exactly these, in order, deferred ones too. An object: all but deferred ones and those in `remove`, in registry
   * order, followed by the deferred tools in `add` that are not in `remove`, in `add` order.
   */
  modelTools?: string[] | { remove?: string[]; add?: string[] };
  /** Rendered after every extension section, as the section `instructions`. */
  instructions?: string;
  /** Directory within the environment's file system, passed to `HarnessOptions.env`. */
  cwd?: string;
  /** Tool rounds one run takes at most (section 8.5); an integer, `1` or more; unset, no limit. */
  maxTurns?: number;
  /** This conversation's compaction settings over the harness's (section 8.7). */
  compaction?: CompactionSettings;
};

/** Built-in rewindable agent document; see below. */
declare const AgentDoc: RewindableConversationDocToken<AgentState>;

/** Objects are handles for their names. */
type AgentChange = {
  readonly model?: ModelRef | null;
  readonly thinkingLevel?: ModelThinkingLevel | null;
  readonly extensions?:
    | readonly Extension[]
    | { readonly add?: readonly Extension[]; readonly remove?: readonly Extension[] }
    | null;
  readonly tools?: readonly ToolRegistration[] | { readonly remove: readonly ToolRegistration[] } | null;
  readonly modelTools?:
    | readonly ToolRegistration[]
    | { readonly remove?: readonly ToolRegistration[]; readonly add?: readonly ToolRegistration[] }
    | null;
  readonly instructions?: string | null;
  readonly cwd?: string | null;
  /** `configure()` throws a `RangeError` unless it is an integer `1` or more, or `null`. */
  readonly maxTurns?: number | null;
  /** Replaces the stored settings as a whole; `configure()` throws a `RangeError` unless every token count is an integer `0` or more. */
  readonly compaction?: CompactionSettings | null;
};

/** One change in any commit. A given field replaces the stored one; `null` clears it; `undefined` changes nothing. */
function configure(tx: Tx, conversationId: ConversationId, change: AgentChange): Promise<void>;

/** A conversation's agent resolved against a registry snapshot and the settings (section 7.1). */
type Agent<Tool extends ToolRegistration = ToolRegistration> = {
  readonly model?: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly extensions: readonly Extension<Tool>[];
  /** Offered to the model: enabled, `callers` includes `model`, and selected by `modelTools`. */
  readonly tools: readonly Tool[];
  /** Nested calls resolve among these: enabled, and `callers` includes `tools`. */
  readonly callable: readonly Tool[];
  /** Enabled deferred tools the model may call and is not offered yet, in registry order. */
  readonly deferred: readonly Tool[];
  /** Extension sections, then `instructions` when set. */
  readonly sections: readonly PromptSection<Tool>[];
  readonly instructions?: string;
  readonly cwd?: string;
  readonly maxTurns?: number;
  readonly compaction?: CompactionSettings;
};

/** Entry whose `data` has type `D`; `never` means the kind carries no data. */
type TypedEntry<D extends JsonValue> = Omit<EntryRecord, "data"> &
  ([D] extends [never] ? { readonly data?: never } : { readonly data: D });

type TypedEntryDraft<D extends JsonValue> = Omit<EntryDraft, "kind" | "data"> &
  ([D] extends [never] ? { readonly data?: never } : { readonly data: D });

interface Entry<D extends JsonValue = never> {
  readonly kind: string;
  is(entry: EntryRecord | undefined): entry is TypedEntry<D>;
}

function defineEntry<D extends JsonValue = never>(kind: string): Entry<D>;

type ContextView = {
  readonly head: EntryRecord | undefined;
  readonly entries: readonly EntryRecord[];
  /** Per entry of `entries`, its model messages after edits and rule 9, before rules 7 and 8. */
  readonly contributions: readonly (readonly Message[])[];
  readonly messages: readonly Message[];
};

type SettledSubmissionRecord = SubmissionRecord & {
  readonly status: "done" | "unanswered";
};

interface Submission {
  readonly id: SubmissionId;
  status(context: Context): Promise<SubmissionRecord>;
  /**
   * Resolves once the input is answered or unanswered: at the answer, also while the run still waits for its after-run
   * tasks (section 8.3), so the conversation may still be busy; with `onYield` tasks, once they let the answer stand.
   */
  wait(context: Context): Promise<SettledSubmissionRecord>;
  abort(context: Context): Promise<"aborted" | "already_placed" | "settled">;
}

type SettledTask<R> = TaskRecord<JsonValue, JsonValue, R> & {
  readonly state: Extract<TaskState<JsonValue, R>, { status: "terminal" }>;
};

type TaskInspection = {
  readonly record: TaskRecord<JsonValue, JsonValue, JsonValue>;
  readonly state:
    | { readonly kind: "running" }
    | { readonly kind: "pending"; readonly migrates: boolean }
    | { readonly kind: "waiting"; readonly on: readonly TaskId[] }
    /** A sleep that cannot wake yet (section 5.6): `until`, when set, not reached, and no listed signal arrived. */
    | { readonly kind: "sleeping"; readonly until?: number }
    /** Outcome held until its ordinary owned work drains (section 5.5). */
    | { readonly kind: "completing" }
    | {
        readonly kind: "blocked";
        readonly reason: "missing_task" | "task_too_old" | "migration_failed";
        readonly error?: unknown;
      };
};

/** When the Session next needs a running process (section 5.6). */
type Wake = { readonly active: boolean; readonly at?: number };

/** What a report is about (section 10.1). */
type ReportTask = { readonly id: TaskId; readonly kind: string; readonly conversationId: ConversationId };
type HostCallback = "now" | "settings" | "registry" | "env" | "models" | "setTimer" | "onWake" | "telemetry";
type ReportInfo =
  | { readonly kind: "storage_failed" }
  | {
      readonly kind: "task_faulted";
      readonly task: ReportTask;
      readonly extension?: string;
      readonly reason: "threw" | "restart_limit";
    }
  | {
      readonly kind: "task_interrupted";
      readonly task: ReportTask;
      readonly extension?: string;
      readonly reason: "restart_limit" | "interrupted";
      readonly restarts: number;
    }
  | { readonly kind: "migration_failed"; readonly task: ReportTask; readonly extension?: string }
  | {
      readonly kind: "task_outdated";
      readonly task: ReportTask;
      readonly extension?: string;
      readonly reason: "missing_task" | "task_too_old" | "migration_failed";
    }
  | { readonly kind: "task_error"; readonly task: ReportTask; readonly extension?: string }
  | {
      readonly kind: "extension_error";
      readonly extension?: string;
      readonly task?: ReportTask;
      readonly conversationId?: ConversationId;
    }
  | { readonly kind: "host_error"; readonly callback: HostCallback; readonly task?: ReportTask }
  | { readonly kind: "listener_error" };
/** One report: what it is about, and the error. */
type Report = ReportInfo & { readonly error: unknown };

type HarnessInspection = {
  readonly scheduling: "paused" | "running" | "closing";
  readonly tasks: readonly TaskInspection[];
  /** Queued and placed submissions in ID order. */
  readonly submissions: readonly SubmissionRecord[];
};

type ConversationWatch = WatchHandle<ConversationView>;

type HooksOf<K> = K extends Task<infer _I, infer _S, infer _R, infer H>
  ? H
  : never;

interface Conversation {
  readonly id: ConversationId;
  submit(submission: SubmissionDraft, context: Context): Promise<Submission>;
  /** Admit inside the caller's commit, with the same rules; stored with that commit (section 6). */
  admit(tx: Tx, submission: SubmissionDraft): Promise<SubmissionId>;
  /** Resolved with the current registry snapshot and settings. */
  agent(context: Context): Promise<Agent>;
  /** `configure()` in its own commit. */
  configure(change: AgentChange, context: Context): Promise<void>;

  commit<T>(
    change: (tx: Tx) => T | Promise<T>,
    context: Context,
    /** As for `Session.commit()` (section 4.1). */
    options?: CommitOptions,
  ): Promise<T>;
  /** With `at`, the context as of that visible entry, as `fork(at)` would start with. */
  context(context: Context, options?: { readonly at?: EntryId }): Promise<ContextView>;
  entries(
    query: Omit<EntryQuery, "conversationId">,
    limit: number,
    cursor: Cursor | undefined,
    context: Context,
  ): Promise<Page<EntryRecord, Cursor>>;
  fork(
    at: EntryId,
    options: ConversationCreateOptions,
    context: Context,
  ): Promise<Conversation>;
  compact(instructions: string | undefined, context: Context): Promise<TaskId<CompactionResult>>;
  reset(handoff: string | undefined, context: Context): Promise<void>;
  /** `{ background: true }` also aborts background work under the conversation (section 5.4). */
  abort(context: Context, options?: { readonly background?: boolean }): Promise<void>;
  waitForIdle(context: Context): Promise<void>;
  /** The structural view (section 9.3) as a watch; `window` bounds its entries. */
  watch(context: Context, window?: ConversationWindow): Promise<ConversationWatch>;
}

interface Harness extends Session {
  resume(): void;
  /** When the Session next needs a running process, from memory; also while paused (section 5.6). */
  wake(): Wake;

  root(
    context: Context,
    options?: { readonly agent?: AgentChange; readonly init?: ConversationInit },
  ): Promise<Conversation>;
  conversation(id: ConversationId, context: Context): Promise<Conversation | undefined>;
  createConversation(options: ConversationCreateOptions, context: Context): Promise<Conversation>;

  getTask<R>(id: TaskId<R>, context: Context): Promise<TaskRecord<JsonValue, JsonValue, R> | undefined>;
  inspect(context: Context): Promise<HarnessInspection>;
  submission(id: SubmissionId, context: Context): Promise<Submission | undefined>;
  abortSubmission(
    id: SubmissionId,
    context: Context,
    conversationId?: ConversationId,
  ): Promise<"aborted" | "already_placed" | "settled" | "not_found">;
  abortTask(id: TaskId, context: Context): Promise<"marked" | "terminal">;
  /** `tx.signal()` (section 5.7) in a commit of its own. */
  signal<T>(taskId: TaskId, token: SignalToken<T>, key: string, value: T, context: Context): Promise<SignalResult>;
  waitForTask<R>(id: TaskId<R>, context: Context): Promise<SettledTask<R>>;
  waitForIdle(context: Context): Promise<void>;
  /** Session total of every conversation's `pi.usage` (section 8.6). */
  usage(context: Context): Promise<UsageState>;
  /** Live tasks as a structural view (section 9.4), as a watch. */
  watchTaskGraph(context: Context): Promise<TaskGraphWatch>;
  /** Synchronous observers of a conversation view and of the task graph, for adapters (section 9.1). */
  observeConversation(id: ConversationId, observer: Observer<ConversationView>, context: Context, window?: ConversationWindow): Promise<Observation<ConversationView>>;
  observeTaskGraph(observer: Observer<TaskGraph>, context: Context): Promise<Observation<TaskGraph>>;
}

declare const Harness: {
  open<Tool extends ToolRegistration>(
    storage: Storage,
    options: HarnessOptions<Tool>,
    context: Context,
  ): Promise<Harness>;
};
```

通过带类型的文档和结构化对话订阅访问状态。API 不提供固定的可回退或粘滞访问器、命名空间路由器、语义视图事件或手动 Chord 视图桥接。`submit()` 以持久化方式接纳用户输入或被动条目写入，并返回一个 `Submission` 来跟踪其结算。

`Harness.open()` 将 Session 绑定到一个由应用拥有的 Registry （§7.1）。`createRegistry()` 始终包含内置任务定义（§8）。如果 Registry 快照缺少任何内置定义，打开操作会拒绝。

打开时，仍处于 `running` 的任务转为 `pending`，`waiting` 和 `sleeping` 的任务保持原状态。因门控条件而停驻的工具调用会在第一次调度时重新检查（§7.2）。打开操作会为 `completing` 和 `waiting` 任务重新评估终结条件和 `failFast`（§5.5）。任务定义缺失或无法迁移时，打开操作不会迁移任务或将其置为终态。这类任务维持在 `pending`、`waiting` 或 `sleeping` 状态，且处于**阻塞**状态。调度器会跳过它们，并在 Registry 每次变更后重新评估（§5.4）。恢复触及的内置文档通过常规的带类型访问路径迁移。打开操作不扫描或迁移其他文档，也不会分派任何处理函数。应用应先安装扩展再打开 Harness，这样恢复的工作可以立即继续。打开后安装扩展也可以解除阻塞。

根 Conversation 始终使用保留 ID `ROOT_CONVERSATION_ID`（`1`）。`root(context, { agent, init })` 按需创建它。根 Conversation 不存在时，在 Session mutation line 上的一次提交中创建无所有者的根 Conversation，运行下文的创建钩子，用 `configure()` 应用 `agent`，再运行 `init(tx, rootId)`。根 Conversation 已存在时，忽略 `agent` 和 `init`，也不写入数据。重新打开后通过保留 ID 找到同一根 Conversation。如果对话智能体没有模型，则产生一个持久化的 `no_model` 生成失败记录。

`resume()` 在运行期间可重复调用，效果相同。它启用调度，并让已到唤醒时间的休眠任务重新可运行。宿主通过它在唤醒时恢复任务（§5.6）。它不会重复打开时的状态协调，关闭后调用会抛出异常。安装扩展、写入初始数据等必须在任务运行前完成的工作，应在 `resume()` 前完成。请求推进工作的调用也会启用调度，避免在暂停的 Harness 上一直等待。包括 `Conversation.submit()`、`Conversation.compact()`、`Conversation.abort()`、`Submission.wait()`、`Harness.signal()`、`Harness.waitForTask()`、`Harness.waitForIdle()` 和 `Conversation.waitForIdle()`。恢复的工作随这些调用启动。只读查看器不会通过 `inspect()`、`getTask()`、`submission()`、`Submission.status()`、`usage()`、文档读取、各种对话读取、状态查看、订阅或 Task graph 启用调度。

`HarnessOptions.readOnly` 打开另一个进程正在运行的 Session 的查看器，例如设备上只用来展示的同步副本。打开时按已提交的状态加载活跃任务，包括 `running` 任务，且不协调任何状态。任何包含写入的提交在到达 Storage 前都以 `ReadOnlySession` 拒绝，Session 因而保持正常。不包含写入的提交可以成功。`resume()` 会抛出 `ReadOnlySession`，所有启用调度的调用也会以此错误拒绝。`wake()` 始终报告非活跃，`onWake` 始终不会被调用。去掉 `readOnly` 后重新打开时，按正常流程恢复，查看器期间不计重启次数。Storage 先于 Harness 打开，因此这个选项不会传递给 Storage。JSONL（§11.3）这类打开时会修复文件的后端需要使用自身的只读打开方式。

`createConversation({ ownership, agent, init })` 和 `fork(at, { ownership, agent, init })` 原子提交对话、显式选择的所有权、创建钩子写入的文档、`agent` 变更，以及 `init` 的全部写入。

随后用普通的 `submit()` 提交首个输入。对同一对话重试 `submit()` 时，请求 ID 使提交只生效一次。需要在两次调用之间崩溃后恢复的宿主，应先重新找到该对话，例如通过 `init` 写入的键。宿主调用者必须明确选择无所有者或由任务拥有。Harness 和 Conversation 句柄都不会从调用上下文推断所有权。

Harness 每次提交创建或分叉对话时，都会在同一提交中运行内置创建钩子。无论是调用便捷方法，还是在工具提交等场景直接调用 `tx.createConversation()` 和 `tx.forkConversation()`，这条规则都适用。钩子在这两个事务方法返回前执行，因此同一个回调里后续的 `configure()` 可以覆盖它复制的设置。钩子创建空的 `pi.live`、`pi.inbox` 和 `pi.usage`，为 `pi.provider` 生成新的、面向提供商的 UUIDv7，并按以下规则处理 `pi.agent`。

- 无论所有权如何，分叉都会保留父 Conversation `pi.agent` 的 `asOf` 副本（§3.7）。
- 由任务拥有的新对话会复制所有者任务所属对话中已存储的 `pi.agent`，包括 `instructions` 在内的全部字段。所有者后续的修改不会传播到子 Conversation。所有者未设置的字段仍为空缺，并遵循宿主配置。
- 无所有者的新对话使用空的 `pi.agent`，即 `{}`。

如果设置了 `HarnessOptions.conversationCreated`，所有创建路径都会在同一个提交内接着调用它，并传入新记录。宿主可以在其中创建应用在每个对话里需要的文档。记录中的 `parent` 和 `owner` 可用于识别分叉及任务所有权。和 `init` 一样，在钩子中读取表会抛出 `ReadAfterWrite`。抛出异常会使创建提交失败。便捷方法随后应用 `agent` 变更并运行 `init`。扩展没有创建钩子，因此扩展自己的文档缺失时，其钩子和段落使用默认值。直接由普通 Session 创建的对话没有内置文档。

```ts
// In a tool's commit. The child starts as a copy of this conversation's agent: model, extensions, tools, cwd.
const child = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
// A cheaper model, only the read tool, and its own worktree; everything else stays as copied.
await configure(tx, child.id, { model: haiku, tools: [readTool], cwd: worktree });
```

`init` 在创建对话之后运行。创建对话是表写入，因此在 `init` 内读取表会抛出 `ReadAfterWrite`（§4）。仍可访问文档。

内置智能体文档定为版本 1。

| 字段 | 值 |
|---|---|
| 种类 | `pi.agent` |
| 版本 | `1`（无迁移） |
| 作用域／历史／分叉策略 | 对话、`rewindable`、`asOf` |
| 模式 | `AgentState` |
| `initial()` | `{}` |
| checkpoint | 每次变更写完整 base |
| 视图挂载位置 | `docs["pi.agent"]` |

该文档只存储针对对话显式做出的选择。扩展和工具以名称记录，提示词文本仅存储 `instructions`。解析智能体时，再按名称从 Registry 获取代码（§7.1）。`configure(tx, id, change)` 可在任何提交中编辑该文档，包括创建或分叉对话的提交。`Conversation.configure()` 在自己的提交中执行相同操作。`Conversation.agent()` 用当前 Registry 快照和设置解析该文档，将缺失的文档读作 `{}`，并且不执行写入。

`configure()` 按整个字段替换。提供的字段替换已存储值，`null` 清除它，`undefined` 保留它。扩展和工具对象代表各自的名称，所以重新安装扩展后，传入该扩展的旧对象仍然能选中它。

```ts
await root.configure({ tools: { remove: [editTool] } }, context);
await root.configure({ tools: { remove: [bashTool] } }, context); // edit is offered again
await root.configure({ tools: null }, context); // every tool of the selected extensions again
```

因此，UI 开关需要先读取当前值，再写入新值。`extensions` 对象 `{ add, remove }` 始终编辑宿主的默认选择（§7.1）。要修改已复制的选择，无论它原来是数组还是 `{ add, remove }` 对象，都应从解析出的智能体的 `extensions` 计算并写入一个数组。

存储中记录的扩展或工具名称可以尚未安装。文档记录选择， Registry 记录当前进程能够执行的内容。因此，在重新加载扩展期间、重启后尚未安装时，或在缺少某个扩展的进程打开分叉时，存储的名称可能暂时不可用。解析时会跳过它， Registry 变动不会导致文档被重写，再次安装后该名称重新生效。

修改配置不会启动生成或追加系统条目。准备请求时才会将所需的提示词和工具与对话历史比较，并在适当位置追加所需的系统基准条目或 delta 条目（§7.4）。

内置提供商文档定为版本 1。

| 字段 | 值 |
|---|---|
| 种类 | `pi.provider` |
| 版本 | `1`（无迁移） |
| 作用域／历史／分叉策略 | 对话、`latest`、`initial` |
| 模式 | `{ sessionId: string }` |
| `initial()` | `{ sessionId: uuidv7() }` |
| checkpoint | 每次变更写完整 base |
| 视图挂载位置 | `docs["pi.provider"]` |

这个 UUID 是面向提供商的对话标识，与 Durable 数字型 `ConversationId` 以及外层应用的 Session ID 各自独立。无论是直接创建、由任务拥有，还是通过底层事务方法创建或分叉，每个新对话都在创建它的提交中取得自己的 UUID。分叉不会复制父 Conversation 的 UUID。生成请求和压缩摘要都通过 `options.sessionId` 将其传给 pi-ai。重置、压缩、更换模型和重新打开都不会改变它。缺少该文档的旧对话，会在第一次向提供商发出生成或压缩请求前，通过 Session mutation line 创建并持久化该文档。因此并发调用者最终都会看到同一个值。仍然遵循提供商自身的行为。例如当 `cacheRetention` 为 `"none"` 时，Codex 会省略缓存和会话标识。

缺少工具实现不会使请求失败。准备请求时，只向模型提供智能体成功解析出的工具。如果回放后的工具状态仍包含已无法解析的工具，追加的系统 delta 条目会将其列入 `toolsRemoved`。该工具恢复可解析时，后续 delta 条目会添加它当前的声明。如果模型调用了请求中没有提供的工具，或者在工具任务运行时无法解析其实现（§7.3），工具结果会附带错误码为 `tool_unavailable` 的诊断，说明工具不可用（§7.3）。运行继续，以便模型做出响应（§8.3）。

`HarnessOptions.settings` 保存整个 Harness 的运行策略，包括默认扩展选择、请求选项、重试、压缩阈值、工具执行方式和队列模式。各方都直接读取它，不会复制或持久化。每个读取方每次都重新解析出 `Settings`，缺失字段使用内置默认值，对象字段逐键合并，解析结果用于一次决策（§7.1 列出了读取方）。因此，使用 getter 的设置对象或 `settings` 函数可以跟随用户偏好，无须写入 Session。`models` 也是如此。传入函数时，每次生成和压缩请求，以及每次访问 `runtime.models` 或钩子和工具的 `api.models` 时都会调用该函数。宿主可以直接替换模型配置，无须重新打开 Harness。队列模式会在 Session mutation line 上读取，因此设置必须同步返回。`stream` 会传给生成请求。`stream.maxRetries` 控制单次请求内提供商侧的重试，`retry` 控制持久化生成尝试的重试（§8.3）。更改设置不会产生提交或改变任何视图。

```ts
// The user's settings, read live through getters.
class UserSettings implements HarnessSettings {
  readonly manager: SettingsManager;
  constructor(manager: SettingsManager) {
    this.manager = manager;
  }
  get stream() {
    return { timeoutMs: this.manager.get("timeoutMs") };
  }
  get compaction() {
    return { enabled: this.manager.get("autoCompact") };
  }
}
manager.set("autoCompact", false); // no Session write; every conversation follows at its next threshold check
```

`HarnessOptions.env` 根据对话 ID、智能体的 `cwd` 和用于访问已提交文档的 `DocumentReader` 构建对话的执行环境。Harness 每次使用环境时都会调用它，且始终在 Session mutation line 以外调用。

- 工具任务每次执行时调用它，并将结果作为 `api.env` 传入（§7.3）。恢复后重跑时会获取当时的对话环境，包括当前的 `cwd`。抛出的异常会成为该调用的普通错误结果。
- 生成阶段 `prepare` 为段落渲染器调用一次，结果通过 `input.env` 传入（§7.4）。如果抛出异常，会报告错误，段落仍以 `env: undefined` 渲染。
- 自定义任务通过 `runtime.env(context)` 调用它，若抛出异常则以该错误拒绝。

未设置 `env` 选项或其返回 `undefined` 时，对话没有执行环境。宿主可缓存构建成本较高的资源，例如为每个目录缓存一个环境。扩展直接读取构建后的环境，例如 `env.cwd`。如果应用需要为每个对话指定目录之外的配置，可以保存在自己的文档中，随后通过 `target.read` 读取。

```ts
// Absent: the conversation runs locally. Only conversations with this document run in a container.
// Subagents do not copy it: their creator writes it too when they should run in the container.
const ContainerDoc = defineDoc<{ image: string }>({
  kind: "app.container", version: 1, scope: "conversation", history: "latest", fork: "current",
  initial: () => ({ image: "node:22" }),
  checkpointWhen: () => false,
});
const harness = await Harness.open(storage, {
  models,
  registry,
  env: async ({ conversationId, cwd, read }, context) => {
    const container = await read.snapshot(ContainerDoc, conversationId, context);
    return container !== undefined
      ? containers.env(container.image, cwd ?? "/work", context)
      : localEnv(cwd ?? process.cwd()); // cached NodeExecutionEnv per directory
  },
}, context);
```

智能体和设置变更在各读取方解析它们时生效（§7.1）。生成准备为每次请求解析一次智能体，确定该轮次的提示词、提供的工具、模型和请求选项。轮次运行期间做出的变更在下一次准备时生效。模型已经调用的工具会在其工具任务运行时解析。如果筛选条件、扩展选择或 Registry 发生变化，使该工具名称已不在智能体的工具集合中，则调用产生 `tool_unavailable`（§7.3）。重试策略会在生成任务对尝试结果进行分类时读取，因为它决定下一次尝试（§8.3）。

`Conversation.commit()` 是绑定到该对话的 Session 提交。`tx.createTask()` 默认将 `TaskOptions.conversationId` 设为绑定的对话。`Conversation.entries()` 将查询绑定到该对话，对存储中包含分叉继承历史的记录做分页，调用者无法用其他对话 ID 覆盖。由于 `Harness extends Session`，仍可直接在 `Harness` 上执行通用的 Session 级文档操作。

`fork()` 需要指定一个具体且可见的父 Conversation 条目，并显式指定所有权，随后按 §3.7 的规则执行。

`compact()` 在一次提交中接纳手动压缩任务，返回任务 ID。该任务归对话所有，属于前台工作，因此 `Conversation.abort()` 会取消它，空闲等待也会计入它。它不取得运行控制权，因此对话不会因它进入繁忙状态。摘要生成期间，对话可以继续工作。摘要通过写入请求放置，对话空闲时立即放置，否则在下一处 turn boundary 放置（§8.7）。`reset()` 以持久化方式接纳一个 `pi.reset` 条目（§8.1）的写入请求，然后返回。该条目带有 `head: "self"`，如果提供了交接文本，就将其作为用户消息携带。对话繁忙时，写入按 §6 的规则放置，可能发生在稍后。通过对话订阅观察其放置。等待空闲并不保证已排队的被动写入已经放置。

`abortTask()` 提交 `abortRequested`，随后向活跃调用发送中止信号并等待它退出。接着，调度器在下一次协调提交中启动中止调用，并标记前台所有权子树（§5.4）。`Conversation.abort()` 撤回已排队的输入请求，但保留设置了 `onAbort: "keep"` 的输入（§6）。它通过普通所有权遍历选出非后台任务，标记这些任务并向它们发送中止信号，只在该作用域按普通遍历规则进入空闲后才返回。被动写入和后台子树继续保留。对话空闲表示从该对话出发没有选中任何仍存活的非后台任务。Harness 空闲则从每个无所有者的对话根节点按同样的规则遍历判断。等待、休眠和处于 `completing` 的工作仍存活，因此仍计入空闲判断，即使 `wake()` 可能报告它们不活跃（§5.6）。取消空闲等待只会终止该次等待。

Conversation 句柄无状态，应按 `id` 比较。宿主通过查询和扫描发现对话。系统不提供创建监听器。 Task graph 视图（§9.4）、`inspect()` 和空闲等待会反映活跃工作。

`submit()` 在请求持久化接纳后返回，之后才进行结算。输入请求放置时，以 Harness 时钟的时间戳创建用户消息。若立即放置，该时间就是接纳时间。`whenBusy` 默认为 `followUp`。写入请求按 §6 的有序被动路径处理，始终不会启动生成。`Submission.wait()` 在输入获得回答或遭遇终态失败后才完成结算。写入则在条目放置或确定永久无法放置时结算。取消 `wait()` 只会取消这次等待。要显式撤回排队中的请求，使用 `Submission.abort()`。重新打开后，通过 `Harness.submission()` 重新获取请求。结算后仍可查询其记录。

`abortTask()` 会持久化取消请求。提交标记且任何仍活跃的运行调用都已退出后，返回 `marked`。如果任务已被阻塞且没有仍存活的普通所属工作，则在它以 `orphaned` 结算后返回 `marked`（§5.4）。任务所属的普通工作全部结束后，中止调用才会开始。对 `completing` 任务只做标记，最终记录保留已确定的结果，并带有 `abortRequested: true`（§5.5）。该方法无需等待终态结算。`waitForTask()` 用于观察终态回执。中止已处于终态的任务会返回 `terminal`，未知 ID 会使调用拒绝。显式中止任务也适用于后台任务。取消任务等待或空闲等待不会中止工作。

`signal(taskId, token, key, value)` 从外部向存活任务投递值，并保留该值，直到监听此键的休眠因此被唤醒。投递提交写入存储后，调用返回投递结果（§5.7）。调用者身份由宿主验证。`signal()` 和 `submit()` 一样，都可能使空闲的 Session 重新活跃，因此宿主应先设置用于恢复的唤醒机制（§5.6）。

`inspect()` 返回 Session mutation line 上某一时点的活跃工作，供打开后的恢复决策、查看器和诊断使用。它不写入数据，不启用调度，也不运行任务代码。每个存活任务都包含根据当前 Registry 得出的状态。

- `running` 表示有活跃调用。
- `completing` 表示已确定结果，仍在等待终结。
- `waiting` 同时返回任务仍在等待的其他存活任务，也就是其 `on` 中仍存活的部分。若已有中止标记，则返回它仍存活的普通所属工作（§5.5）。
- `sleeping` 表示尚无法唤醒。如果设置了 `until`，同时返回它（§5.6）。
- `pending` 表示下一次调度将预约该任务。如果定义版本更新且提供 `migrate`，则返回相应的 `migrates` 标记。
- `blocked` 表示任务处于阻塞状态（§5.4）。

调度器尝试迁移后，或者较新版本的定义没有 `migrate` 时，才会显示迁移失败。检查操作不会运行迁移来确定结果。阻塞原因由当前状态推导，不写入存储。排队和已放置的请求也包含在视图中。已完成的任务、已结算的请求、对话记录和文档通过各自的 API 访问。

`Conversation.watch()` 以原子方式捕获当前结构化挂载视图的不可变版本，并登记以接收后续精确反映完整提交的帧。其 `WatchHandle` 与 §9.2 中的 `watchDoc()` 遵守同样的串行异步和有界缓冲契约。该句柄不传递语义事件，也不拥有另一套持久化状态。

`close()` 停止接纳变更和预约任务，向调用发送中止信号，并在封闭入口时结束所有订阅（`ended`）。关闭过程中完成的提交不会向这些订阅发布，订阅保留最后的值。它在 Session mutation line 外等待已经接纳的存储提交结束，等待任务、工具和钩子调用退出，包括忽略中止信号的代码，然后关闭 Storage。等到 `close()` 返回时，此 Harness 的调用代码均已停止，处理函数也已释放 Storage，因此新的 Harness 可以打开同一个 Storage。已经运行的订阅回调仍归调用者所有，可以独立完成。关闭不会写入任务结果。它会将所停止的任务写回 `pending`，这样重新打开时不会为这些任务增加重启次数（§5.4）。取消一次 `close()` 调用只会取消该次等待，关闭流程仍会继续，此后每次调用 `close()` 都等待同一个关闭流程。

句柄属于当前打开的 Harness，重新打开后必须重新获取。关闭开始后，新发起的 Harness、对话和 Submission 操作都会拒绝，`resume()` 会抛出异常。对于封闭入口时已在 Session mutation line 中等待的操作，提交会结算（§4），读取会完成。等待、状态操作和订阅会拒绝，但有两个不需要等待后续提交的例外。已结算请求的 `Submission.wait()` 会正常返回，获取不存在的文档会返回 `undefined`。这时排队中的 `inspect()` 返回 `scheduling: "closing"`。

## 3. Document

### 3.1 定义

作用域直接决定文档的所有权和生命周期。只有 Conversation 文档声明历史和分叉行为。

```ts
type LatestConversationSemantics = {
  readonly scope: "conversation";
  readonly history: "latest";
  readonly fork: "current" | "initial";
};

type RewindableConversationSemantics = {
  readonly scope: "conversation";
  readonly history: "rewindable";
  readonly fork: "asOf" | "current" | "initial";
};

type DocumentSemantics =
  | { readonly scope: "session" }
  | LatestConversationSemantics
  | RewindableConversationSemantics
  | { readonly scope: "task" };

type CheckpointInfo = {
  /** Deltas already stored after the newest base, excluding this change. */
  readonly deltasSinceBase: number;
};

type CommonDocDefinition<T extends JsonObject> = {
  readonly kind: string;
  readonly version: number;
  initial(): T;
  migrate?(value: JsonObject, fromVersion: number): T;
  /** Required, no default: whether this change is stored as a complete base (section 3.5). */
  checkpointWhen(value: Readonly<T>, ops: readonly Op[], info: CheckpointInfo): boolean;
};

type DocDefinition<T extends JsonObject> =
  CommonDocDefinition<T> & DocumentSemantics;

type DocFamilyDefinition<T extends JsonObject, I extends JsonValue> =
  Omit<CommonDocDefinition<T>, "initial"> & DocumentSemantics & {
    readonly family: true;
    initial(seed: I): T;
  };

declare const docType: unique symbol;
interface DocToken<T extends JsonObject, D extends DocDefinition<T>> {
  readonly definition: D;
  readonly [docType]?: T;
}
interface DocFamilyToken<
  T extends JsonObject,
  I extends JsonValue,
  D extends DocFamilyDefinition<T, I>,
> {
  readonly definition: D;
  readonly [docType]?: T;
}

type SessionDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> & { readonly scope: "session" }
>;
type ConversationDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> & (LatestConversationSemantics | RewindableConversationSemantics)
>;
type RewindableConversationDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> & RewindableConversationSemantics
>;
type TaskDocToken<T extends JsonObject> = DocToken<
  T,
  CommonDocDefinition<T> & { readonly scope: "task" }
>;

type SessionDocFamilyToken<T extends JsonObject, I extends JsonValue> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> & { readonly scope: "session" }
>;
type ConversationDocFamilyToken<T extends JsonObject, I extends JsonValue> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> & (LatestConversationSemantics | RewindableConversationSemantics)
>;
type RewindableConversationDocFamilyToken<T extends JsonObject, I extends JsonValue> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> & RewindableConversationSemantics
>;
type TaskDocFamilyToken<T extends JsonObject, I extends JsonValue> = DocFamilyToken<
  T,
  I,
  DocFamilyDefinition<T, I> & { readonly scope: "task" }
>;

function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & { readonly scope: "session" },
): SessionDocToken<T>;
function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & LatestConversationSemantics,
): ConversationDocToken<T>;
function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & RewindableConversationSemantics,
): RewindableConversationDocToken<T>;
function defineDoc<T extends JsonObject>(
  definition: CommonDocDefinition<T> & { readonly scope: "task" },
): TaskDocToken<T>;

function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: Omit<CommonDocDefinition<T>, "initial"> & {
    readonly family: true;
    readonly scope: "session";
    initial(seed: I): T;
  },
): SessionDocFamilyToken<T, I>;
function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: Omit<CommonDocDefinition<T>, "initial"> & LatestConversationSemantics & {
    readonly family: true;
    initial(seed: I): T;
  },
): ConversationDocFamilyToken<T, I>;
function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: Omit<CommonDocDefinition<T>, "initial"> & RewindableConversationSemantics & {
    readonly family: true;
    initial(seed: I): T;
  },
): RewindableConversationDocFamilyToken<T, I>;
function defineDocFamily<T extends JsonObject, I extends JsonValue>(
  definition: Omit<CommonDocDefinition<T>, "initial"> & {
    readonly family: true;
    readonly scope: "task";
    initial(seed: I): T;
  },
): TaskDocFamilyToken<T, I>;
```

定义必须满足以下校验规则。

- 版本必须是正整数。
- 如果类型标记的作用域或对话的历史、分叉策略与持久化的文档实例不一致，带类型访问会拒绝。迁移不能改变这些生命周期语义。
- Session 文档只保存当前状态，归 Session 所有。关闭并重新打开 Session 不会使它们退役。
- Conversation 文档声明 `history` 和 `fork`。`fork: "asOf"` 要求 `history: "rewindable"`。
- Task 文档只保存当前状态，对话分叉时不会复制。任务进入终态时，其文档在同一原子提交中退役。
- `initial()` 和 `migrate()` 返回 JSON 对象。
- 每个 `defineDoc()` 和 `defineDocFamily()` 定义都必须提供 `checkpointWhen`。该字段没有默认值。若只需保存强制要求的 base，定义可写为 `checkpointWhen: () => false`。

`checkpointWhen()` 只决定何时在存储中写入完整 base，以限制回放量。它不会改变作用域、生命周期、历史或分叉语义。

内置文档的具体分组和语义在实现相应内置定义时声明。通用文档机制对模型、工具、收件箱和展示状态一视同仁。

### 3.2 记录与生命周期

每个持久化的文档实例对应一条 `DocumentRecord`。

```ts
type DocumentRecord = {
  readonly id: DocumentId;      // unique incarnation
  readonly kind: string;        // stable definition kind
  readonly key?: string;        // families only
  readonly createdAt: Seq;      // stamped by the committing storage
  readonly retiredAt?: Seq;
} & (
  | { readonly scope: { readonly kind: "session" } }
  | ({ readonly scope: { readonly kind: "conversation"; readonly conversationId: ConversationId } } & (
      | { readonly history: "latest"; readonly fork: "current" | "initial" }
      | {
          readonly history: "rewindable";
          readonly fork: "asOf" | "current" | "initial";
        }
    ))
  | { readonly scope: { readonly kind: "task"; readonly taskId: TaskId } }
);

type DocumentCreate = DocumentRecord extends infer Record
  ? Record extends DocumentRecord
    ? Omit<Record, "createdAt" | "retiredAt">
    : never
  : never;
```

`id` 永不复用。退役后用相同的逻辑种类、作用域和 Document family 键重建，会得到一个新实例。实例仅在半开区间 `createdAt <= at < retiredAt` 内有效。尚未退役的实例没有上界。同一次提交中创建又退役的实例，其有效区间为空。

单例的逻辑标识由种类和作用域组成。 Document family 成员的逻辑标识由种类、作用域和 `key` 组成。记录会保留作用域以及对话的历史和分叉语义，使扩展代码不可用时，已有数据仍然存在。定义版本保存在 base 和 delta 中，因为同一个实例可能包含多个定义版本写入的记录。`DocumentCreate` 是同一个按作用域区分的联合类型，省去了由存储分配的生命周期字段。它不会作为另一条记录持久化。

### 3.3 访问与创建

不存在可返回可变文档的 `session.document()` API。

```ts
type SessionEnd = { readonly kind: "closed" } | { readonly kind: "failed"; readonly error: unknown };

type CommitPersistence =
  | { readonly kind: "immediate" }
  | { readonly kind: "deferred"; readonly withinMs?: number };
type CommitOptions = { readonly persistence?: CommitPersistence };

/** One stored commit as `observeCommits()` publishes it (section 4.1); change order is unspecified. */
type CommitPublication = { readonly seq: Seq; readonly changes: readonly CommitChange[] };
type CommitChange =
  | Extract<StorageWrite, { readonly type: "conversation" | "entry" | "task" | "submission" }>
  | DocumentCommitChange;
/** A creation or update (`kind: "change"`), a retirement (`kind: "retire"`), or a definition-free copy. */
type DocumentCommitChange =
  | {
      readonly type: "document";
      readonly kind: "change";
      readonly record: DocumentRecord;
      readonly conversationId: ConversationId | undefined;
      readonly version: number;
      readonly value: JsonObject;
      /** Empty for a creation. */
      readonly ops: readonly Op[];
    }
  | {
      readonly type: "document";
      readonly kind: "retire";
      readonly record: DocumentRecord;
      readonly conversationId: ConversationId | undefined;
    }
  | {
      readonly type: "document.copy";
      readonly record: DocumentRecord;
      readonly conversationId: ConversationId;
      readonly source: { readonly id: DocumentId; readonly at: DocumentPoint };
    };
type CommitObserver = {
  advance(publication: CommitPublication, context: Context): void;
  end(end: WatchEnd): void;
};
type CommitObservation = { detach(): void };

interface Session extends DocumentObserver {
  /** `options.persistence` may defer storing the commit (section 4.1). */
  commit<T>(change: (tx: Tx) => T | Promise<T>, context: Context, options?: CommitOptions): Promise<T>;
  close(context: Context): Promise<void>;
  /** Settles once closed, Storage included: `{ kind: "closed" }`, or `{ kind: "failed", error }` (section 10.1). */
  readonly closed: Promise<SessionEnd>;
  observeCommits(observer: CommitObserver): CommitObservation;
  subscribeClose(listener: () => void): () => void;

  snapshot<T extends JsonObject>(token: SessionDocToken<T>, context: Context): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject>(token: ConversationDocToken<T>, conversationId: ConversationId, context: Context): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId, context: Context): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(token: SessionDocFamilyToken<T, I>, key: string, context: Context): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(token: ConversationDocFamilyToken<T, I>, conversationId: ConversationId, key: string, context: Context): Promise<Readonly<T> | undefined>;
  snapshot<T extends JsonObject, I extends JsonValue>(token: TaskDocFamilyToken<T, I>, taskId: TaskId, key: string, context: Context): Promise<Readonly<T> | undefined>;

  snapshotAsOf<T extends JsonObject>(token: RewindableConversationDocToken<T>, conversationId: ConversationId, at: EntryId, context: Context): Promise<Readonly<T> | undefined>;
  snapshotAsOf<T extends JsonObject, I extends JsonValue>(token: RewindableConversationDocFamilyToken<T, I>, conversationId: ConversationId, key: string, at: EntryId, context: Context): Promise<Readonly<T> | undefined>;

  /** A synchronous observer of one document address, for adapters (section 9.1); the scope arguments as for `snapshot()`. */
  observeDoc<T extends JsonObject>(token: SessionDocToken<T>, observer: Observer<Readonly<T>>, context: Context): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject>(token: ConversationDocToken<T>, conversationId: ConversationId, observer: Observer<Readonly<T>>, context: Context): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId, observer: Observer<Readonly<T>>, context: Context): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject, I extends JsonValue>(token: SessionDocFamilyToken<T, I>, key: string, observer: Observer<Readonly<T>>, context: Context): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject, I extends JsonValue>(token: ConversationDocFamilyToken<T, I>, conversationId: ConversationId, key: string, observer: Observer<Readonly<T>>, context: Context): Promise<Observation<Readonly<T>> | undefined>;
  observeDoc<T extends JsonObject, I extends JsonValue>(token: TaskDocFamilyToken<T, I>, taskId: TaskId, key: string, observer: Observer<Readonly<T>>, context: Context): Promise<Observation<Readonly<T>> | undefined>;
}

interface Tx {
  conversation(id: ConversationId): Promise<ConversationRecord | undefined>;
  entry(id: EntryId): Promise<EntryRecord | undefined>;
  /** Undefined when the entry is absent or has another kind. */
  entry<D extends JsonValue>(token: Entry<D>, id: EntryId): Promise<TypedEntry<D> | undefined>;
  task(id: TaskId): Promise<TaskRecord<JsonValue, JsonValue, JsonValue> | undefined>;
  scanConversations(query: ConversationQuery, limit: number, cursor?: Cursor): Promise<Page<ConversationRecord, Cursor>>;
  scanEntries(query: EntryQuery, limit: number, cursor?: Cursor): Promise<Page<EntryRecord, Cursor>>;
  scanTasks(query: TaskQuery, limit: number, cursor?: Cursor): Promise<Page<TaskRecord<JsonValue, JsonValue, JsonValue>, Cursor>>;
  submission(id: SubmissionId): Promise<SubmissionRecord | undefined>;
  submissionByRequest(conversationId: ConversationId, requestId: string): Promise<SubmissionRecord | undefined>;

  createConversation(options: { readonly ownership: ConversationOwnership }): Promise<ConversationRecord>;
  forkConversation(
    parentConversationId: ConversationId,
    at: EntryId,
    options: { readonly ownership: ConversationOwnership },
  ): Promise<ConversationRecord>;
  appendEntry(conversationId: ConversationId, value: EntryDraft): Promise<EntryRecord>;
  /** The token supplies `kind` and types `data`. */
  appendEntry<D extends JsonValue>(
    token: Entry<D>, conversationId: ConversationId, value: TypedEntryDraft<D>,
  ): Promise<TypedEntry<D>>;
  createTask<I, S extends { phase: string }, R, H extends object>(
    task: Task<I, S, R, H>, input: I, options: TaskOptions,
  ): Promise<TaskId<R>>;
  /** Raw submission record; no admission rules (busy check, inbox, placement). Hosts use `Conversation.submit()`. */
  createSubmission(create: SubmissionCreate): Promise<SubmissionRecord>;
  /** Settle a queued or placed submission; only a placed input or continue can be answered. A settled one stays unchanged. */
  settleSubmission(id: SubmissionId, settlement: SubmissionSettlement): void;
  /** Newest visible entry of the conversation that carries a `head`. */
  latestHeadMarker(conversationId: ConversationId): Promise<(EntryRecord & { readonly head: EntryId }) | undefined>;
  /** Record a queued submission's placement at `entry`: an input becomes `placed`, a write `done` (section 6). The caller appends the entry and edits `pi.inbox` and `pi.live`. */
  placeSubmission(id: SubmissionId, entry: EntryId): void;
  /** Deliver a signal to a task (section 5.7); reads the task, so it comes before the commit's first table write. */
  signal<T>(taskId: TaskId, token: SignalToken<T>, key: string, value: T): Promise<SignalResult>;

  doc<T extends JsonObject>(token: SessionDocToken<T>): Promise<Draft<T>>;
  doc<T extends JsonObject>(token: ConversationDocToken<T>, conversationId: ConversationId): Promise<Draft<T>>;
  doc<T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId): Promise<Draft<T>>;
  doc<T extends JsonObject, I extends JsonValue>(token: SessionDocFamilyToken<T, I>, key: string, seed: I): Promise<Draft<T>>;
  doc<T extends JsonObject, I extends JsonValue>(token: ConversationDocFamilyToken<T, I>, conversationId: ConversationId, key: string, seed: I): Promise<Draft<T>>;
  doc<T extends JsonObject, I extends JsonValue>(token: TaskDocFamilyToken<T, I>, taskId: TaskId, key: string, seed: I): Promise<Draft<T>>;

  retireDoc<T extends JsonObject>(token: SessionDocToken<T>): Promise<void>;
  retireDoc<T extends JsonObject>(token: ConversationDocToken<T>, conversationId: ConversationId): Promise<void>;
  retireDoc<T extends JsonObject>(token: TaskDocToken<T>, taskId: TaskId): Promise<void>;
  retireDoc<T extends JsonObject, I extends JsonValue>(token: SessionDocFamilyToken<T, I>, key: string): Promise<void>;
  retireDoc<T extends JsonObject, I extends JsonValue>(token: ConversationDocFamilyToken<T, I>, conversationId: ConversationId, key: string): Promise<void>;
  retireDoc<T extends JsonObject, I extends JsonValue>(token: TaskDocFamilyToken<T, I>, taskId: TaskId, key: string): Promise<void>;
}
```

创建 ID 的事务方法是异步的，因为远程存储可能需要以持久化方式分配全局唯一的数字 ID。创建对话时始终必须显式指定所有权。事务包装器不会自动注入正在执行的任务。选择任务所有权时，调用者只需提供带类型的任务 ID。Session 根据任务的最终候选记录推导要持久化的所有者对话。

所有者任务可以已经提交，也可以在同一事务的较早步骤中暂存。在进入 Storage 之前，Session 根据所有者在该事务中的最终候选记录进行校验。如果新任务或新对话的所有者缺失、处于 `completing`、已进入终态或已标记中止，就拒绝写入。因此，任务不能在使自身结束的提交中创建归它所有的工作。子任务显式指定的 `conversationId` 如果与所有者所属的对话不同，或者设置了 `background: true`，也会以同样方式被拒绝。已有的所有权关系在之后的所有者完成时仍然有效。创建对话返回一条普通记录，无操作方法。

`forkConversation()` 还会验证指定条目可见，并应用 §3.7 的规则。公开 API 中，只有带类型的 `tx.doc()` 会查找或创建文档。内部的分叉复制可以直接从已存储的值创建新实例，无需定义。`tx.doc()` 接收定义标记，由它提供静态类型、初始化函数、迁移函数和 checkpoint 策略。保留作用域的重载只要求调用者传入具体的对话或任务 ID。对于 Document family，还需提供键和创建用的种子。普通定义无须注册，打开时也不扫描普通文档。

- 已有实例按 §3.6 的规则按需重建和迁移。通过 `tx.doc()` 触发的迁移会暂存到所在事务中。
- 单例缺失时调用标记定义的 `initial()`。 Document family 成员缺失时调用 `initial(seed)`。创建时保存初始 base。
- 首次获取同一逻辑地址的结果会在异步等待前记入缓存。事务中后续获取返回同一个草稿。对于缺失的 Document family 成员，以首次调用传入并分离出的种子为准，后续种子会忽略。
- `snapshot()`、`snapshotAsOf()` 和 `watchDoc()` 都不会创建实例或持久化迁移。所请求的实例不存在时返回 `undefined`。迁移仅在内存中应用到重建后的值。
- 任务作用域的 `tx.doc()` 根据事务中该任务最新的候选记录进行校验。没有候选记录时才查询已提交状态。内部校验不算调用者读取表，因此不会触发 `ReadAfterWrite`。文档所属的对话由 Task 记录推导。
- `retireDoc()` 解析逻辑地址，无须为此创建文档。如果该地址已获取草稿，先持久化其最终内容，再退役。随后若在同一事务中再次对该地址调用 `tx.doc()`，会创建一个拥有新草稿和新 ID 的实例。
- 任务的候选记录一旦进入终态，后续访问其文档会被拒绝。终态结算会一并退役已有 Task 文档和同一事务中较早创建的 Task 文档。
- `snapshot()` 返回当前可共享的不可变版本。调用者不得修改该版本或保留的任何后代值。需要自己持有可变数据时，应先复制。
- `watchDoc()` 返回绑定到一个已提交实例的订阅（§9.2）。
- `tx.doc()` 为事务返回一个可撤销的 Astra 覆盖层 `Draft<T>`。
- 历史读取不会在过去创建文档。

`snapshotAsOf()` 只适用于可回退的 Conversation 文档。它先验证 `at` 在指定对话的继承历史中可见，再选出拥有该条目的祖先对话，并找到有效区间包含该条目提交点的逻辑单例或 Document family 成员实例。查找以历史提交点为准，且不会创建实例。该时点没有对应实例时返回 `undefined`。

假设 `B` 在条目 `E` 处分叉自 `A`。查询 `B` 在继承的条目 `E` 处的状态，会读取 `A` 当时的文档实例，因为 `B` 的副本是在之后创建的。若实例曾退役又重建，历史查询会选中目标提交时有效的实例。

### 3.4 变更的所有权

Durable 直接采用 Chord Delta 的不可变事务结构。

```ts
interface Prepared<T extends object> {
  readonly base: T;
  readonly value: T;
  readonly ops: readonly Op[];
  readonly baseRevision: number;
  abort(): void;
}
interface Change<T extends object> {
  readonly state: Draft<T>;
  prepare(): Prepared<T>;
  abort(): void;
}
interface Tracker<T extends object> {
  readonly value: T;
  readonly revision: number;
  beginChange(): Change<T>;
  prepareReplace(value: T): Prepared<T>;
  adopt(prepared: Prepared<T>): void;
}
```

每个已加载的文档都拥有一个 tracker，其 `value` 是当前的不可变版本。不可变性由可信的所有权契约保证，无须在运行时冻结。版本及其后代一经移交给 tracker，就不得再修改。`prepare()` 撤销草稿，生成已分离且自包含的操作，并在进入 Storage 之前使用经过优化的不可变应用器计算 `value`。未修改的子树与 `base` 共享结构。操作中要写入的数据也可能与 `value` 共享，调用者不得修改准备好的操作或不可变版本。Astra 能证明没有实际变更时，会保留一个空操作批次。对于非空的结构化批次，Durable 不会再对整个值做相等性比较。

`abort()` 可重复执行，效果相同。`adopt()` 只接受同一 tracker 基于其当前版本准备好的结果，然后同步将指针切换到已计算好的不可变 `value`。它不会计算差异、应用操作、分配内存或执行回调。Session mutation line 允许每个 tracker 最多有一个尚未结束的变更，确保准备好的结果在存储结算和接纳前不会过期。

第一次调用 `tx.doc()` 获取文档时，会调用 `tracker.beginChange()`。本次 Session 回调余下的执行过程都会复用该变更的草稿，即使回调是异步的。

事务按以下流程运行。

```text
开始事务
  按逻辑地址获取并缓存文档变更
  修改可撤销的 Astra 覆盖层草稿
回调结束
  封闭 Tx。同步准备或中止所有尚未结束的变更，撤销所有草稿
  如果仍有待完成的获取操作，中止已开始的变更并拒绝事务，随后等待并中止该获取操作
回调失败且没有待完成的获取操作
  中止所有尚未结束的变更，无持久化或发布
回调成功且没有待完成的获取操作
  准备所有尚未结束的变更，得到下一不可变版本和自包含的 Chord Op[]
  Session 对每项强制或普通文档写入恰好评估一次
提交标记为延迟且可以暂存（§4.1）
  进入写入器队列，暂不写入存储，释放变更队列
  之前的提交都已发布后，通过切换指针接纳每个准备好的变更
    按文档排入操作。订阅和视图挂载同步捕获这次提交，observeCommits() 此时不捕获
    稍后调用监听器
其他情况，在逻辑接纳时（§4）
  取出本次提交所获取的每个文档的暂存操作，放在本次提交自身的操作之前
  加入写入器待处理批次，释放变更队列
写入器的存储调用将提交持久化并取得回执，调用结束
  按序等待此前的提交，然后把这次提交应用到读缓存
  通过切换指针接纳每个准备好的变更，并记录其遥测事件
  排入一个微任务，以写入存储的内容调用 observeCommits() 的观察者
  Session 自身的观察者（包括订阅和视图挂载，见 §9.3）会同步捕获此次提交
    这些观察者解除的等待及排入的中止操作，均在上述微任务之后执行
  若自身观察者抛出异常，使 Session 失败。提交仍有效，同一次调用中余下的提交不发布
存储调用在写入提交后拒绝
  发布已写入的提交。存储错误使提交拒绝并使 Session 失败（§10.1）
  如果有自身观察者抛出异常，同时报告该异常
提交未写入存储（存储拒绝接纳、调用拒绝，或先前已失败）
  中止每项准备好的变更，使 Session 失败（§10.1），无发布
```

尚未完成的获取操作如果在封闭后完成，不会暴露草稿。它的变更会中止，其 Promise 会拒绝。Session 在释放 mutation line 前会观察每个此类操作的结算。初始化、迁移和替换的根值来自调用方代码。根值成为 tracker 的不可变版本之前，Session 会复制它，取得内核的独占所有权，并拒绝任何不符合严格 JSON 要求的值。加载或分叉复制所得的根值已经由 Storage 分离，且符合严格 JSON 要求，因此无须再复制即可交给 tracker。Chord 的 `track()` 和 `prepareReplace()` 以 O(1) 成本取得所有权，无须遍历，因此传入的根值必须来自上述来源之一。迁移回调始终不会收到 tracker 当前持有的版本。

准备、校验或确定 checkpoint 失败时，提交尚未进入 Storage，按正常流程回滚。根值在进入 Session 时已校验，Chord 也会校验每个写入草稿的值，因此每个版本、操作携带的数据和 base 在构建时就符合严格 JSON。Session 无须再遍历准备好的操作或选定的 base 进行校验。 tracker 的标记和 `baseRevision` 用于验证所有权和版本是否过期。Session 不会代入调用方自行创建的准备结果。接纳和发布直接使用准备好的不可变候选值。只有当 Session 选用 base 时，Storage 才会收到完整候选值，否则只接收准备好的操作批次。对于已经存在且处于当前定义版本的文档，空批次不会写入或发布。如果非空结构化批次的最终值与 base 深度相等，仍可作为合法的持久化变更写入和发布。创建和强制版本迁移在批次为空时仍然写入 base。值相同的版本 base 不会触发订阅更新。

赋给草稿的值会立即按值复制。多次赋值各自独立。Chord 在复制时校验每个赋值。如果值不符合严格 JSON，赋值会在修改草稿前抛出异常。非法值包括值为 `undefined` 的数组元素或嵌套对象属性值、非有限数、函数、符号、bigint、访问器、符号键、稀疏数组，以及原型既非 `Object.prototype` 也非 `null` 的对象。直接将 `undefined` 赋给对象属性会删除该属性。回调结束后，读取或写入草稿以及所有 `Tx` 操作都会失败。Session 为 checkpoint 和存储做准备时，仍可读取已经准备好的不可变值。

```ts
let escaped: Draft<LiveState> | undefined;
await session.commit(async tx => {
  escaped = await tx.doc(LiveDoc, conversationId);
}, context);
escaped!.generation = undefined; // throws: the draft was revoked
```

未等待的工作若在所属回调结束前修改草稿，变更可能悄然进入该事务。规范不支持这种用法。

### 3.5 Base 与 checkpoint

创建 Document 时始终写入完整 base。后续变更可以通过 checkpoint（检查点）再写一份完整 base，以限制重建文档时需要回放的 delta 数量。

对于之后的普通变更，由定义决定是否以 base 形式写入。

```ts
const useBase = definition.checkpointWhen(candidateValue, ops, { deltasSinceBase });
```

Session 在 tracker 准备结束后只评估一次这个判定函数。`deltasSinceBase` 统计该实例的最新 base 之后已写入的 delta 数，不含正在评估的变更。Storage 实体化当前值时会一并报告这个数值。Session 每接纳一次写入就将其推进，每次写入 base 后重置，因此评估无需读取 Storage。创建和版本迁移强制写入 base，无须调用判定函数。对于 deferred commit，也只在暂存时根据已经写入存储的计数评估一次。若选中 base，就连同暂存变更写入。暂存操作超出限制的情形也会触发写入（§4.1）。Session 只向 Storage 提供选定的表示。

```text
强制写入基底或判定为真 → 包含完整值的基底
其余情况 → 包含准备好的 Chord 操作批次的增量
```

Chord 的根替换操作仍作为 delta 保存，除非定义选中 checkpoint。仅凭根替换不能回收旧记录。判定函数失败时，在事务进入 Storage 前中止准备好的事务。Storage 不执行定义代码。选用 delta 时，Storage 仅接收 delta，无须接收完整候选值。

- 对于 Session 文档、 Task 文档和只保留最新状态的 Conversation 文档， base 一旦提交，就可以物理回收较早的记录。
- 对于可回退的 Conversation 文档， base 限制回放量，但不得移除仍可寻址的历史。
- 如果定义始终不设置 checkpoint，待回放的 delta 可能无限增长。定义负责控制这段历史的长度。
- Storage 不统计编码字节数、不与 `initial()` 比较，也不自行生成 checkpoint。

定义可以直接限制回放量。

```ts
checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 31
```

频繁变化的实时文档可以在清空时写入 checkpoint。

```ts
checkpointWhen: (value, _ops) =>
  value.generation === undefined &&
  value.tools === undefined
```

### 3.6 版本与迁移

一个迁移回调负责处理所有受支持的旧版本。

```text
存储版本等于标记版本 → 使用现有值
存储版本低于标记版本 → 调用 migrate(value, storedVersion)
存储版本高于标记版本 → 拒绝带类型访问
未定义 migrate → 拒绝存储的较低版本
```

`migrate()` 是纯函数，返回当前版本的完整值。迁移由访问触发。`tx.doc()`、`snapshot()`、`snapshotAsOf()` 和 `watchDoc()` 根据各次调用传入的标记重建并迁移文档。打开 Harness 时不会遍历普通文档。

- 只读访问只在内存中迁移，不执行写入。可以缓存 tracker 及旧的存储版本标记， tracker 持有迁移后的不可变版本。下一次成功的 `tx.doc()` 访问仍会写入强制要求的当前版本 base。缓存的 tracker 只服务于与其实体化版本一致的标记。如果访问时传入其他版本的标记，例如来自重新加载后的扩展代码，就丢弃 tracker 并重新加载存储值。这样每个标记都会从存储版本开始迁移，或者因存储版本较新而拒绝。迁移始终从已分离的存储值开始。`tx.doc()` 将迁移暂存在所在事务中。回调失败时不会持久化任何内容。之后对草稿的编辑会合并到同一个最终 base 中。
- 可回退的历史不重写。当前值和历史值都先回放重建，再迁移。
- 从存储版本迁移后，第一次使用 `tx.doc()` 的事务必须写入当前版本 base，即使迁移后的 JSON 与原值深度相等。
- 分叉从 Storage 取得选中的存储值和版本。子 Conversation 复制这一对值，之后带类型访问时才迁移。
- 未被访问的文档，以及定义不可用的文档，都保留其存储实例、版本和字节。

### 3.7 Fork（分叉）

对话在一个具体且可见的条目 `E` 处分叉。

子 Conversation 记录包含截至 `E` 的条目，即使同一次提交还追加了后续条目。`E` 对应的文档状态是包含 `E` 的那次提交的最终状态。需要不同文档状态时，必须分别提交。

每个 Conversation 文档都遵循自身 `DocumentRecord` 中持久化的历史和分叉策略。

| 对话设置 | 子 Conversation 的值 |
|---|---|
| `fork: "asOf"` | 父 Conversation 在 `E` 所属提交点的值 |
| `fork: "current"` | 分叉提交运行时选定的、父 Conversation 已提交的值 |
| `fork: "initial"` | 无副本，子 Conversation 首次访问时调用初始化函数 |

`current` 和 `asOf` 会复制逻辑上存在的对话单例及 Document family 成员，即使定义未知，也会保留其存储版本。复制的值成为子 Conversation 的独立实例，拥有新的 ID 和初始 base。`initial` 无须复制，子 Conversation 首次访问时通过提供的定义创建实例。分叉不会复制任务或 Task 文档。Session 文档仍然共享，且无法回退。

分叉复制读取已提交的存储值。如果创建分叉的事务还写入了父 Conversation 的任意一个 `fork: "current"` 文档，事务会被拒绝。应先提交父 Conversation 的变更，使分叉拥有一个明确的存储源版本。

分叉暂存由后端执行的 `document.copy` 命令，携带子实例的创建记录以及确切的源实例和时间点。Storage 实体化各源，并将其存储值和版本持久化为子实例的独立初始 base。远程 Storage 在服务端完成此操作。无论写入数组如何排序，每次复制都读取批次执行前已经提交的源状态。同一批次不得创建、修改或退役选中的源。复制与对话记录、覆盖项、 Registry 写入及其他变更一同原子提交。

尚未访问的复制实例在 Session 内存中仅保留描述信息。在创建事务内通过带类型方式访问时，按需读取已分离的源值，必要时迁移，然后用一次普通的子实例创建替换复制操作，该创建包含最终准备好的值。无须定义的复制会发布明确的 `document.copy` 元数据。该元数据声明 Storage 支撑的初始状态，文档值须另行读取。订阅和已挂载视图在 Session mutation line 上原子获取基线并注册订阅，从而加载初始状态。登记时已经存在的后续提交纳入基线，登记之后提交的变更通过订阅投递。发布和订阅用于让读者收敛到最新状态。挂载了多个文档的聚合视图必须在 mutation line 上的同一次操作中获取所有文档基线并订阅提交，防止同一次提交只在部分文档中可见。

## 4. 事务与 Storage 所有权

Session 将加载或创建的文档以 Chord tracker 的形式保存在内存中，读取和变更无须访问 Storage。缓存按使用情况管理。如果没有订阅观察某个文档，并且它在 `documentRetentionMs` 内既未被读取也未被写入，就会被移出缓存。默认保留十分钟，设为 `0` 则用完立即移出。下次访问时从 Storage 加载。正在被观察的文档始终保留。每次提交后，以及为下一次到期设置的后台计时器触发时（§5.6），都会在 mutation line 上执行淘汰。计时器对应最早到期的空闲文档，缩短保留时间后可以更早触发。这样事务不会失去自己持有的 tracker。保留时间必须是大于或等于 `0` 的毫秒数，无效值使用默认值。`Infinity` 永久保留文档。观察者会将观察的实例固定在缓存中，在实例退役时释放它。如果宿主拒绝后台计时器，例如 Cloudflare Workers 的默认行为，则只有提交会触发淘汰。反复访问的文档在每个时间粒度内最多被移到淘汰队列末尾一次。该粒度为保留时间的十分之一，最长一秒。 Task 文档还会随任务一同退役（§5.5）。普通 Session 可由 `createSession(storage, { documentRetentionMs, setTimer })` 设置这些选项。Harness 每次使用时都读取设置。

Session 的提交回调可以是异步的。Session mutation line 每次执行一个作业，包括提交回调及其结算，或者队列上的读取。有写入的提交随后进入待处理批次，即 logical admission，队列继续执行下一项作业。存储可与队列并行执行，这称为 group commit。队列之外的写入器把没有存储调用正在执行时已接纳的提交合成一次 `Storage.commit()` 调用（§10）。每个提交都有自己的 `seq`，逐个按队列顺序发布。内存反映日志的完整前缀，以及 deferred commit 中暂存的内容（§4.1）。模型、进程、工具、网络和人工操作等外部副作用都在队列之外执行。

作业只能观察已发布的提交写入。作业中的每次读取或写入都会访问一个键，包括任务、对话、条目、 Submission、 Conversation 作用域的请求 ID 等记录，一个文档地址或实例，一个作用域下的文档，或某个对话的最新条目。调度器还会访问所有权节点下的存活工作、无所有者的根节点和取消意图集合。无法按键确定范围的扫描会访问全部键。若某个已接纳但尚未发布的提交写入了相同的键，作业等待该提交完成存储和发布，再继续。等待期间作业占用 mutation line，因此未发布的写入只会减少。第一次访问此类键之前的代码可以提前运行，例如前一个提交仍在写入时启动下一个回调。取消在作业开始时检查。调度器在会记录所读键的代码区域内做决策，经过上述等待后重新运行该区域（§5.4）。提交发布后才交付其结果。各作业的结果都按队列顺序交付，包括有写入和无写入的提交、读取、 deferred commit 和回调错误。没有写入且未在任何门控点等待的调度器提交，会立即将结果交给调度器。如果 Session 失败，之后的结果均为 `SessionFailed`。回调自身的错误、取消或只读提交被拒绝只影响各自的作业。最多允许 256 个已接纳的作业等待结果，超出时队列就等待。等待数据的规模由单次提交可容纳的数据量乘以该数量决定。工具输出受各自的输出限制约束。

写入提交的存储调用结束后，才发布该提交，因此所有视图会随内存一起更新。支持 `publishing()` 的 Storage 会在自己的作用域内发布每个提交。store 后端在所连接宿主的批次中发布，使 Durable 视图上的 Chord 源按每次提交各自标记为一个批次。发布先将提交应用到 Session 的读缓存并在内存中接纳，然后发出这次提交的遥测事件（`pi.durable.entry`、`pi.durable.submission`），再同步通知 Session 自身的观察者。观察者包括文档订阅、 Conversation view 挂载、 Task graph、调度器、 Submission 的等待，以及适配器通过 `observeDoc()`、`observeConversation()`、`observeTaskGraph()` 附加的观察者（§9.1）。它们推进订阅、解除等待，但不运行任务代码。此次提交新标记的任务会在后续微任务中收到中止信号。发布后的一个微任务运行宿主的 `observeCommits()` 观察者，先于此次提交解除的等待和排入的中止。这些后续操作由 Session 自身的观察者在分发微任务入队后排入。宿主监听器、订阅监听器和 `onWake` 是独立的观察者，相互之间没有固定顺序。若早先一帧的订阅投递已经入队，它可能率先投递此次提交。同一次存储调用中的相邻提交间隔一个宏任务发布，因此前一次提交的宿主监听器和由它解除的等待（`commit()`、`Submission.wait()`、`waitForTask()`）的后续操作，都在下一次提交发布前运行。

```text
commit([.., 41, 42]) 结束
发布 41：缓存、跟踪器、遥测事件、自身观察者（推进视图、解除等待）
微任务：observeCommits() 观察者
之后的微任务：等待的后续操作、session.commit() 返回、中止监听器
与以上微任务无固定顺序的微任务：订阅监听器、onWake
宏任务：发布 42
```

发布本身不会抛出异常。遥测适配器抛出的异常会以 `host_error` 报告，回调名为 `telemetry`。普通 Session 会丢弃所有报告，包括这类报告。提交仍正常返回。宿主监听器抛出的异常会被报告（§10.1）。适配器观察者若抛出异常，也会被分离并结束（§9.1）。Session 自身观察者抛出的首个异常会被保留，其他观察者和宿主监听器仍然收到提交。等宿主监听器收到后，Session 因该异常失败。该提交仍有效且正常返回，同一次存储调用中后续的提交不再发布（§10.1）。如果在内存接纳提交时抛出异常，则立即停止此次提交的发布，使 Session 失败，该提交以此错误拒绝。如果 Storage 已持久化提交，但调用之后拒绝，则提交仍会发布，已经解除的等待仍然有效，提交以存储错误拒绝，Session 也因此失败。这次提交中 Session 自身观察者抛出的异常则以 `listener_error` 报告。

`observeCommits(observer)` 观察已写入存储的提交。每个观察者在队列上同步收到一次 `observer.advance(publication, context)` 调用，内容与对应存储事务实际写入的内容一致（§4.1）。注册同步完成，返回带有幂等 `detach()` 的 `CommitObservation`。此接口没有 `value`，因为提交是离散事件，且 Session 在自身第一次提交前不知道 Storage 的最新 `seq`。发布时只有在存在观察者的情况下才会把一次分发排入队列。分发调用执行当时仍处于附加状态的观察者。因此，在发布和分发之间才附加的观察者，只有在发布时已经存在另一个观察者的情况下才会收到该提交。在这期间分离或在分发之后附加的观察者都不会收到它。`observer.end(end)` 只调用一次，传入 `WatchEnd`。正常关闭时在最后一次发布之后传入 `ended`，失败时传入包含 Session 失败原因的 `failed`。调用 `detach()` 后不再调用 `end`。观察者的 `advance` 抛出异常或返回拒绝的 Promise 时，会报告错误（§10.1），分离该观察者并以 `listener_error` 结束它，其他观察者仍收到该提交。

`subscribeClose()` 在关闭开始且接纳入口封闭后同步观察关闭，失败引发的关闭也一样。Harness 此时结束等待、订阅和流，并在所有关闭监听器运行完毕后才通知任务调用中止，使任务持有的资源以 Session 的结束原因结束。该方法返回可重复调用的解除注册函数。其监听器不得阻塞或调用 Session API。监听器抛出的异常会被报告，其他监听器继续运行（§10.1）。订阅监听器仍在之后的微任务中运行， mutation line 不会等待它们（不变量 7）。

```ts
await session.commit(async tx => {
  const conversation = await tx.conversation(conversationId); // table read
  const live = await tx.doc(LiveDoc, conversationId);

  await tx.appendEntry(conversationId, message);     // first table write
  delete live.generation;                            // document mutation remains valid
  await tx.createTask(Follow, {}, { ownership: { kind: "conversation" }, conversationId }); // further table writes are fine
}, context);
```

Session 在 mutation line 上接纳变更，然后才启动提交回调。关闭会封闭变更接纳和任务预约，运行关闭监听器，并向每个任务调用发送中止信号。已接纳的回调会运行完毕，包括访问键时的等待。所有待处理和执行中的存储调用都会结算并发布。关闭时产生的写入和暂存的变更都经过同一个写入器，然后存储关闭。提交一经接纳，调用者取消也不会中断存储结算或撤销提交。取消等待关闭不会恢复接纳入口。`unloadDocuments()`、为其他定义版本重新加载，以及在暂存文档到期时写入存储，都要等每个已接纳的提交发布，再经写入器存储当时暂存的内容。

表访问遵循以下规则。

- 表包括对话、条目、任务和 Submission。
- 第一次写表前可以读表。
- 第一次写表后，任何读表都抛出 `ReadAfterWrite`。
- 写表后仍可访问文档，也仍可读取事务自己对文档的写入。
- 创建方法直接返回创建的 ID 或记录，调用者无须再读回。
- `Conversation.admit(tx, draft)` 和 `ConversationHandle.admit(tx, draft)` 必须在本次提交第一次写表之前调用。之前的另一次接纳也可能产生写入。无论这次接纳是否需要读表，先写后接纳一律抛出 `ReadAfterWrite`（§6）。`tx.signal()` 会读取 Task 记录，因此遵循同样的规则（§5.7）。

Storage 所有权遵循以下规则。

- 在 `Storage.commit()` 结束前，提交参数由 Storage 借用。
- 调用结束后需要保留的数据，必须预先与原数据分离。
- 内存存储递归复制需要保留的 JSON 容器。
- JSONL 和 SQLite 通过序列化和解码后的索引分离数据。
- 每次存储读取都返回已分离的 JSON 值。
- 不可变字符串可以共享，可变数组和对象必须分离。

### 4.1 Deferred commits（延迟提交）

当一次提交只包含丢失成本较低的写入，例如流式回答或运行中的工具输出，可以先显示，稍后再存储。

```ts
await runtime.commit(
  async (tx) => { (await tx.doc(LiveDoc, conversationId)).generation!.message = partial; },
  context,
  { persistence: { kind: "deferred", withinMs: 1_000 } },
);
```

`Session.commit()`、`Conversation.commit()`、`TaskRuntime.commit()` 和工具的 `api.commit()` 都接受此选项。省略选项或指定 `{ kind: "immediate" }` 时，提交须先写入存储才返回。`withinMs` 必须是大于或等于 `0` 的毫秒数。`Infinity` 表示等待下文的其他触发条件。无效值会以 `TypeError` 拒绝。省略时，Harness 使用 `settings.progress.persistWithinMs`，普通 Session 使用其 `persistWithinMs` 选项，两者默认均为 1,000。

`{ kind: "deferred" }` 允许 Session 暂存提交。回调、结算和只读检查完成后，只有当所有写入都修改已有的 Conversation 文档，且文档定义版本与存储版本一致、策略为 `history: "latest"` 和 `fork: "initial"` 时，这次 deferred commit 才成为 held commit（已暂存的提交）。写入 Entry、Task 状态、Submission 或其他文档，以及创建、迁移或退役文档，都会使这次提交立即写入。Session 通过切换指针在内存中接纳 held commit，随后返回，并向自身的观察者发布，包括文档订阅和 Conversation view（§9）。其存储版本和 delta 计数保持原值。其操作通过 Chord 的 `PendingOps` 按实例归并，等待写入。实例此时固定在缓存中，空闲淘汰会跳过它，不受保留时间设置影响。

以下条件中最先发生的一项会触发暂存内容的存储。

1. 一次普通提交通过 `tx.doc()` 获取该文档，并写入任意数据。无论该提交修改文档还是仅读取文档，都在同一个存储事务中写入该实例的内容。暂存操作放在普通提交自己的操作之前。如果写入 delta， delta 总是以暂存操作开头。如果写入 base， base 已包含这些操作产生的状态。
2. 文档到期，即其所有 held commit 按 Session 时钟计算的 `withinMs` 截止点中最早的一个。一个前台计时器负责触发（§5.6）。到期时在同一个存储事务中写入所有暂存文档。截止点是最晚写入时间，此时顺便写入其他暂存文档的额外成本很小。
3. `close()` 执行。完成关闭时的写入后，在丢弃 tracker 前写入暂存内容。这次存储失败会使 Session 失败，后端仍会关闭。
4. 持有暂存操作的 tracker 被丢弃。`unloadDocuments()` 会丢弃 tracker。其他定义版本的标记会使文档从 Storage 重新加载，也会丢弃原 tracker。退役按第 1 项处理。

只有在所有可能失败的步骤完成、普通提交进入 logical admission 时，暂存操作才会离开暂存队列（§4）。普通提交的回调、结算或 checkpoint 失败都会保留它们。提交也不会存储按队列顺序在它之后才接纳的暂存内容。此前的提交都发布后， held commit 才被内存接纳并发布。在此之前，它的写入一直处于未发布状态，读取该文档的提交需要等待。暂存内容的写入失败与其他存储写入失败一样，都会使 Session 失败（§10.1）。如果暂存操作超过 Chord 的 `MAX_PENDING_OPS`（10,000），或某次 held commit 的 `checkpointWhen` 选中了 base，则写入当前值的 base。失败的 Session 不再写入存储，重新打开后没有暂存的变更。

Session 自身的观察者会在内存接纳时看到每次 held commit。对于将暂存变更一并写入的普通提交，这些观察者只看到该提交自身的操作。`observeCommits()` 会在写入存储后收到每个存储事务实际写入的内容（§4）。暂存本身不会触发它。普通提交或截止点触发写入时，收到的操作以暂存操作开头。对于该提交退役的文档，只发布其退役。退役前写入的暂存操作和此次提交自身的变更均不发布。副本等消费者将 `observeCommits()` 的发布应用于已存储状态后，每份存活文档都与 Storage 一致。未发布的位置会使其 `seq` 不连续。

每份已存储文档都是它曾在内存中达到的状态。普通提交通过 `tx` 读取暂存文档后，会把暂存内容与据此推导出的结果一同写入。崩溃会丢失 held commit 的变更，丢失窗口最多为 `withinMs` 加上队列和 I/O 延迟。在提交之外读取的值，例如通过 `snapshot()` 或订阅得到的值，可能领先于 Storage。需要据此生成持久化结果时，必须在提交内读取。其他读取 Storage 的消费者，例如另一个进程、副本或导出操作，只会在暂存变更实际写入后看到它们。

Harness 只延迟两类提交，分别是生成中的部分结果（§8.3）和运行中工具的进度（§7.3）。任何消费或清除它们的提交都会读取 `pi.live`，因此会先写入它们（§8.2）。
