# Durable Session 的 Group commit（组提交）

本文为设计稿第 2 版，已完成三轮评审。分支为 `durable-perf`，工作树位于 slayer 的 `~/pi-perf`。设计基于以下尚未提交的前置改动：记录缓存、Conversation 尾部缓存、在发布时推进保留的上下文范围，以及 Task 文档索引、延迟存储工具槽位的 `running` 状态和生成尝试。结合规范的 §1、§4、§4.1、§5、§8 和 §10.1 阅读。[英文规范](spec.md)

## 1. 问题

一个 Session 有一条 mutation line（串行执行变更的队列，即 `SessionImpl.#tail`）。每次 commit 都占用 mutation line，直到回调运行并结算、`Storage.commit()` 完成、内存接纳结果。于是所有 Conversation 的存储往返都被串行化。完成前置改动后，正常 run（从输入到回答的一次运行）在队列内无需读 Storage，但调用一次工具的 run 仍要存储 12 个 commit。在 slayer 上用一个 Harness、模拟模型、每次调用模拟一次往返的 MemoryStorage，以及 32 个并发 Conversation 实测。往返延迟为 4 ms 时是 26.8 runs/s，1 ms 时是 84 runs/s，0 ms 时达到 895 runs/s（单核 CPU 上限）。吞吐量受 mutation line 限制。

Group commit 把一次写入执行期间积累的 commit 合并到一次存储调用中。按结果有序交付的模型估算，run 的关键路径上每个 job（队列中的执行单元）约等待一次存储往返。32 个 Conversation 在 4 ms 延迟下可达到约 250 runs/s，并发更多时逐步接近 CPU 上限。冲突探测（`/tmp/conflict`）按 run 统计需要等待的写入 job：单次工具调用和流式回答均为 0，三个并行工具调用为 0.13。

## 2. 语义

### 延续的契约

- 每个逻辑 commit 保留自己的 `seq`。历史读取（`snapshotAsOf`、fork 的 `asOf` 副本、`createdAt`／`retiredAt`）保留每次 commit 的边界。
- commit 的 Promise 要等到持久化并发布后才 resolve。结果按 mutation line 顺序交付（§5.1）。
- 发布按 mutation line 顺序进行，deferred commit（延迟提交）也遵循这一顺序（§5.2）。每次 commit 分别处理遥测事件、Session 监听器、`observeCommits()` 分发、等待和中止。commit A 的宿主观察者先运行，由 A 解除的公开 API 等待也先恢复，然后才发布 B（§5.3）。
- 回调只能观察已写入存储的状态（§4）。内存在发布时接纳 commit。
- Storage 已接纳但其调用随后 reject 的 commit 仍会发布，对应 Promise 仍会 reject，沿用现有行为（§3.4）。
- 存储故障会使 Session 失败。告知调用者的结果必须与 Storage 中的状态一致。

### 已采纳的变更

1. 先前 commit 的存储调用尚未完成时，后续回调可以开始运行。首次访问某个由尚未发布的 commit 写入的 key 时，回调等待该 commit 的存储调用结算并发布，然后继续。访问前的代码可以提前执行，包括给调用方变量赋值。commit 返回前使用这些值原本就有风险，因为回调自己的写入也可能无法存储。
2. job 开始时检查取消。job 现在可能更早开始。
3. 若一批写入使 Session 失败，后续回调可能已经运行，其结果为 `SessionFailed`（§5.1）。
4. Session 失败后，已经存储的前缀会保留下来。每个调用者收到的结果与实际存储状态一致。如果出现内部错误，例如 part i 在内存接纳时抛出异常，或内部监听器抛出异常，后续 part 可能已持久化但未发布。相应 commit 以 `SessionFailed` reject，重新打开后可恢复。如果另一个错误先使 Session 失败，随后结算的调用及失败时仍未发布的 part 也属于已持久化但未发布的情况。这些 commit 以首个错误对应的 `SessionFailed` reject，副本等 `observeCommits()` 的消费者在重新打开前看不到它们。
5. `tx.task()`、`tx.conversation()`、`getTask()`、`runtime.entry()` 的读结果，以及已发布 commit 中的 Entry，都是冻结后的共享对象。修改时会抛出异常，详见 `Tx` 的文档。
6. 前置改动调整了展示状态的写入方式（规范 §8.2、§8.4 已更新）。工具槽位的 `running` 状态、嵌套槽位的最终参数和生成尝试均按进度数据存储。崩溃后，槽位可能显示为 `pending`，而 Task 的 checkpoint 已是 `execute`。安全重跑会重新设置该状态。
7. 如果 close 开始时，某项等待对应的 commit 仍在写入，该等待会以关闭错误结束。关闭流程仍会排空写入并发布该 commit。现有实现中，close 先于内存接纳时也会发生这种情况。
8. 需要更新规范不变量 7、§4（mutation line 仍被占用时运行宿主监听器）、§4.1（原在调用 `Storage.commit()` 前的最后一步提取暂存变更，现改为 logical admission，即加入待写批次的时刻）、§10.1（逐 part 的结果），以及 `observeCommits` 文档、`SessionImpl` 类文档和 scheduler 类的不变量。scheduler 的决策仍然串行，存储操作可以重叠。

## 3. Storage

### 3.1 `commit`

```ts
/**
 * Persist `batches` in order, each as one ordinary atomic commit with its own seq, checked against the state the
 * earlier ones left, in as few round trips as the backend can. Stops at the first batch Durable's own checks refuse:
 * the batches before it are durable, it and the ones after are not. Calls `receive(index, seq)` once per durable batch,
 * in order, synchronously, after all of them are durable and before the next commit starts. Resolves with the number of
 * durable batches and the refusal, if any. Rejects for an unknown outcome (connection lost, statement or commit
 * failed); `receive` calls made before the rejection still stand.
 */
commit(
	batches: readonly (readonly StorageWrite[])[],
	receive: (index: number, seq: Seq) => void,
	context: Context,
): Promise<
	| { readonly kind: "stored"; readonly stored: number }
	| { readonly kind: "refused"; readonly stored: number; readonly refused: unknown }
>;
```

`commit` 按顺序持久化 `batches`。每个 batch 都是自带 `seq` 的原子 commit，校验依据是前面各 batch 执行后的状态，后端尽可能减少存储往返。Durable 自身的校验首次拒绝某个 batch 时，写入截止于该 batch 之前的前缀。全部可写入的 batch 持久化后、下一次 commit 开始之前，同步按顺序为每个已持久化 batch 调用一次 `receive(index, seq)`。返回值包含成功存储的数量以及可能的拒绝原因。连接断开、语句失败或 commit 失败等导致结果未知的情况会使调用 reject。reject 之前已完成的 `receive` 仍然有效。

`receive` 是 durability receipt（持久化回执），Session 稍后才执行 publication（发布，§5.3）。`commit` 是 Storage 唯一的写入方法，沿用并取代原来一次只写一个 batch 的 `commit(writes, adopt, context)`。所有后端都直接实现它。直接写入一个 batch 的测试使用 `@earendil-works/pi-durable/testing` 的 `commitWrites()`，遇到拒绝时该方法会抛出拒绝原因。

例如写入 `[A, B, C, D]` 时，C 被拒绝。A 和 B 持久化并发布，C 以拒绝原因 reject，D 以 `SessionFailed` reject，Session 失败。这与现有行为一致：A 和 B 写入存储，C 失败，D 未进入存储。

### 3.2 存储后端

每个 batch 写入前，Durable 的 `checkGlobalIds`、`checkDocumentActions` 和复制源解析都会根据该事务当时的状态校验。校验不通过属于 refusal（明确拒绝），其余错误意味着写入结果未知。Durable Objects 的 SQL API 不支持 savepoint，因此此方案没有使用 savepoint。

- SQLite 在一个事务中逐个处理 batch。每次读取 `next_seq`、校验、应用写入并推进序号。遇到拒绝就停止并提交此前的前缀。每个 batch 都有自己的 `prepareDocumentActions` 和 `candidateNextId`。
- MemoryStorage 为每个 batch 先运行 `prepareCommit()`，执行校验并分离数据，此时状态保持原样。然后应用写入。遇到首次拒绝即停止，符合只保留已写入前缀的语义。
- JSONL 根据内存状态逐个校验 batch，用一次写入追加整个前缀的 commit 标记。如果追加中途断开，恢复时可保留更短的完整前缀。
- IndexedDB 的每次调用对应一个 `readwrite` 事务。元数据只读取一次，在最后写入一次。每个 batch 先完成读取和校验，依次执行 `checkGlobalIds`、`checkDocumentActions` 和 `resolveCopies`。每项复制根据之前各 batch 留下的状态读取源。校验完成后才执行该 batch 的写入。遇到拒绝即停止发出写入，事务提交已有前缀。IndexedDB 自身的错误会中止事务，整次调用 reject，且无数据写入。这包括 `DOMException` 或请求、事务失败却没有附带错误的情况，也包括这些情况作为校验错误底层原因时。
- StoreStorage 是 p3 的主要存储。每次调用在 Chord store 的 commit 队列中执行一个 `ChordStore.commitSeries`。所有 batch 共用一个后端事务，每个 batch 各有一个 seq 和一个 outbox commit，store 元数据 `last_seq`、`next_id` 每次调用只写一次。每个 batch 的 `DurableCommit.check(step)` 在写入前执行。它通过该 step 的 reader 读取 ID、文档和复制源，因此能观察到较早的 batch，读取内容与单个 commit 一致。校验抛出异常时，该 batch 被拒绝，series 提交已有前缀。如果是校验过程中的语句执行失败，store 会通过监控校验使用的 executor 发现它，回滚整个 series 并 reject。写入抛出异常同样会回滚。如果 `COMMIT` 失败，结果未知，store 停止运行。回执在 `COMMIT` 之后、队列运行下一 step 之前发出。Session 随后在各 commit 自己的宿主 batch 中发布（`publishing`）。单次调用保留其暂存的 commit，以及每个 batch 的一条回执。只有在某个 batch 修改表记录时才复制 catalog。

Storage 也可以实现 `publishing?(publish: () => void, context: Context): void`。Session 发布每个 part 时调用它，由 Storage 在自己的作用域里运行 `publish`。StoreStorage 通过附加宿主的 `batch.within(...)` 实现这一点，使 Durable 视图上的 Chord source 按每次 commit 在同一 batch 中完成标记。

### 3.3 包装层

- `CachedStorage` 在发布时同步更新缓存（§5.3）。读取开始时记录 `version(key)`，只有在此期间没有已发布的 commit 写入该 key，才保留读取结果。只有读取中的 key 才有版本记录，在读取开始时登记，结束时删除。因此映射大小受进行中的读取数量限制。
- `GuardedStorage.commit` 负责保护调用。调用 reject 时，由 writer（写入器）在发布已收到回执的 part 后使 Session 失败（§3.4）。

### 3.4 每个逻辑 commit 的结果

writer 为每次调用记录哪些 part 已收到 `receive` 回执。

- 已收到回执的 part 先发布（§5.3），再按顺序交付结果。
- `commit` resolve 且报告 part k 被拒绝时，k 之前的 part 按已收到回执处理。k 以拒绝原因 reject，k 之后的 part 和所有排队 job 均以 `SessionFailed` 结束。发布完已收到回执的 part 后，Session 失败。
- `commit` reject 时，先发布已收到回执的 part，再以该错误 reject 这些 part，沿用先接纳后拒绝的行为。未收到回执的 part 也以该错误 reject，Session 失败。
- part i 的内存接纳过程或内部监听器抛出异常时，part i 沿用现有行为，Session 在其存储调用结束后失败。i 之后的 part 不再发布，并以 `SessionFailed` reject。

## 4. Mutation line

### 4.1 执行机制

- Mutation line 每次运行一个 job，各回调中的同步代码不会交错执行。
- 带写入的 job 在回调和结算成功后，通过 `takeHeld` 取走这次要存储的暂存变更，再进入待写 batch，即完成 logical admission。结果暂缓交付（§5.1）。
- Writer 在 mutation line 之外运行。没有调用正在执行，且上一次调用的各 part 已经发布时，writer 通过 `commit` 发送待处理 batch。job 等待 gate（放行条件）时，writer 可以继续工作。
- 背压按 job 数量计算。已接纳但尚未交付结果的 job 最多有 `MAX_OUTSTANDING` 个，初始值为 256，有无写入都计入。达到上限后 mutation line 等待。
- 未发布写入集合（unpublished write set）为每个 key 记录最新的未发布 writer。立即写入的 commit 在 logical admission 时登记，deferred commit 在回调结束时登记，并留在集合中直到发布。发布时仅当该 key 仍指向当前 writer 才删除记录。
- 每次访问（touch），也就是 job 执行读或写时，都检查对应的 key。命中未发布写入时，job 等待该 key 最新 writer 的 gate，再继续。对应 commit 发布且其存储调用结算后，gate 放行，等待随之解除。

### 4.2 Keys

| Key | 读取方 | 写入方 |
|---|---|---|
| `task:<id>` | `tx.task`、已提交 Task 的读取，以及 scheduler 的决策区域读取的每条 Task 记录，包括正在决策的 Task、等待集合的成员及其 `on`、环路遍历中的 Task | 创建或写入 Task |
| `owned:<node>` | 遍历存活子节点时展开的每个节点，包括 mutation line 上的 `#hasOwnedLive`、`#ownedLive`、`#walkDown`、`#waitCycle`、`ownedTasks` 和 `#idle` | 创建 Task 或使 Task 进入终态时，从其父节点向上，涵盖直至最近的存活 Task 或根 Conversation 的所有节点，包括终点。这些是 `#relist` 加入或移出列表的节点，必要时在 admission 加载链。由 Task 创建 Conversation 时写入该 Task 的链 |
| `roots` | mutation line 上通过 `#idle(undefined)` 检查全局空闲 | 创建所有权链可以到达无所有者 Conversation 的 Task，以及这类 Task 进入终态。所有权链既可以直达，也可以经过终态 Task 和 Conversation。这样保守处理是因为待发布的 commit 可能改变根节点是否在列表中 |
| `intent` | 每次取消检查，包括 `#belowCancelled`、`#cancellingOwner`，以及无取消意图时的快速路径、`#inScope` 和 `#nearestLiveAbove` | 设置、升级或清除 abort 标记，写入非 `completed` 的暂存结果或终态结果，设置重启标记 |
| `conv:<id>` | `tx.conversation`、`#requireConversation`、加载所有权边 | 创建 Conversation |
| `entry:<id>` | `tx.entry(id)`、`storage.entry(conv, id)` | 追加 Entry |
| `entry-append:<conv>` | `latestEntryId`、`latestHeadMarker`、扫描 Entry、确定上下文范围 | 追加 Entry（blind write） |
| `sub:<id>` | `tx.submission`、确定 Submission 的结算或放置 | 创建或写入 Submission |
| `req:<conv>:<requestId>` | `submissionByRequest` | 创建带请求 ID 的 Submission |
| `doc:<address>` | `tx.doc`、`retireDoc`、冷加载、`conversationDocumentOnLine`、fork 时复制源文档 | 在该地址创建、修改、退役或复制 Document，以及本次 commit 取走的暂存变更 |
| `docscope:<scope>` | `scanDocuments`、读取 Task 文档索引 | 在该 scope 内创建或退役 Document（blind write） |
| `*` | 无法确定具体 key 的扫描，例如 `scanTasks`、按状态查询的 `scanSubmissions`、`scanConversations`，以及 `unloadDocuments`、close、因版本变化而重新加载 | 与所有未发布的写入冲突 |

Blind write 指无需读取该 key 的写入，与该 key 上的读取冲突。多次 blind write 可以同时存在，例如追加已分别分配不同 ID 的 Entry，或在同一 scope 下创建多个记录。新记录使用普通 key。如果调用方变量在发布前泄漏了新分配的 ID，读取该 ID 会等待发布。

### 4.3 只影响调度时机的读取

读取旧状态如果只会让工作晚一点执行，就无须登记 key。包括以下情况。

- 一次预约扫描没有看见某个待发布 commit 刚变为可运行的 Task。
- 等待方检查依赖是否仍然存活。
- 加载所有权链时读取不可变的 `owner`、`conversationId`、`background` 字段。`#loadChain` 其余部分仍须检查 key，因为它会在检查后安装已结算的节点和空边。
- 预约扫描发现 Task 已有 invocation（正在执行的调用），直接跳过并且没有读取 Task 记录。

取消决策和将 Task 置为终态始终需要按 key 检查。

### 4.4 `tx` 之外的队列内读取

`readOnLine(job)` 改为 `readOnLine((storage) => job)`。job 得到一个受 gate 约束的 Storage 视图，其读取会记录 key 并按需等待。现有的 `readOnLine` 调用点全部改用这个视图，包括 `harness.ts`、`scheduler.ts` 中的 runtime 读取、`submissions.ts`、`task-graph.ts`、`view.ts` 和 `captureContextBounds`。Session 的队列内辅助方法也会检查 gate，包括 `latestEntryId`、`latestHeadMarker`、`conversationDocumentOnLine` 和冷加载。mutation line 之外的读取继续直接使用 Storage。

## 5. 结果交付与发布

### 5.1 Outcome fences（结果交付顺序）

所有 job 的结果都按 mutation line 的顺序交付，包括带写入或无写入的 commit、`readOnLine` job、deferred commit 和回调错误。使 Session 失败的错误会让后续所有 job 以 `SessionFailed` 结束。回调自身的错误、取消、校验失败或 `ReadOnlySession` 等非致命拒绝只影响当前 job。Outcome fence 会延后结果交付，mutation line 可以继续执行。

scheduler 内部 job 若只向 scheduler 代码交付结果，没有写入，而且所访问的 key 均未命中未发布写入，则立即交付结果。这等同于在所有未发布的 commit 之前运行。带写入的 job 始终先等自己的 commit 发布再交付结果，例如预约、使 Task 故障结束的步骤或一次协调扫描。这样 invocation 只会在预约持久化后启动。

### 5.2 Deferred commits

Deferred commit 的回调和结算与其他 job 一样执行。此前所有未发布的 commit 发布后，它才能被内存接纳和发布，顺序约束与立即写入的 commit 相同。在此之前，它访问的写入 key 留在未发布写入集合中。暂存变更在 logical admission 时提取，因此一次 commit 不会存储按 mutation line 顺序在它之后才被接纳的暂存变更。

### 5.3 发布单次调用中的各个 part

`commit` 结算后，或已收到回执的前缀已知时（§3.4），先发布 part 0。依次将写入同步到缓存、更新 Conversation 尾部缓存、在内存接纳、运行 Session 监听器、执行宿主分发并解除等待。然后切换到下一个宏任务，环境支持时使用 `setImmediate`，否则通过 `MessageChannel` 发消息。接下来发布 part 1，依此类推。宏任务之间的切换使 part i 解除的公开等待（`Submission.wait()`、`waitForTask()`、`commit()`）能在 part i+1 发布前继续执行。测试使用公开 API 验证此行为。

### 5.4 Close、卸载、暂存和淘汰

- Close 先封闭 admission，再运行关闭监听器，并通过 scheduler 向所有 invocation 发送信号。等待已接纳的回调完成，包括它们在 gate 上的等待。排空待处理和进行中的调用及发布工作，等待 invocation 结束，再通过 writer 运行 `writeAtClose()`、写入剩余暂存变更，随后结束观察者并关闭 Storage。
- `unloadDocuments()`、定义版本变化引起的重新加载（包括嵌套在回调中的调用），以及暂存计时器触发的存储，都经由 writer 等待 `*` 屏障。屏障通过后才提取暂存变更。
- 有未发布变更的 Document 固定在缓存中。

## 6. Scheduler

Scheduler 状态沿用现有行为，在发布时更新。回调内的决策同步读取该状态。每项决策重构为一个无副作用的计划。

1. 运行 decision region（决策区域）时，同步打开记录标记。辅助方法只在标记启用时记录 key（§4.2）。同一批辅助方法也会在发布时由 `#observe` 调用，此时不记录。
2. Region 读取状态、记录 key，并计算一份计划或一个错误。此时不暂存写入，也不修改 scheduler 状态。
3. 如果某个已记录的 key 有未发布的 writer，就丢弃本次计划或错误。等待 gate，调用 `#loadScopes` 重新加载 scope，用 `overlayOf` 和 `#links` 重建 overlay（覆盖层），再运行 region。等待中的 job 占用 mutation line，未发布写入只会减少，因此重跑会收敛。
4. 所有 key 都通过检查后才应用计划。此时暂存写入、修改 scheduler 的集合、创建或结束 invocation、执行 `migrate`、获取 Registry 快照并报告。以上操作在 region 外执行，因此重跑 region 时不会重复执行这些操作。

以下是要重构的位置，按难度从高到低排列。

- `#reserve`：遍历可运行 Task、处理废弃标记和触及限制的故障、执行涉及 `migrate` 和报告的 `#resolve`，以及创建 invocation。
- `#step`／`#decide`：刷新 Registry、报告 `task_outdated`、处理取消及 `#end`。
- `#finalize`：处理各轮、修改 overlay，并在轮与轮之间等待 `#settleOutcome`。每轮使用一个 region。
- `#validateWait`／`#waitCycle`：异步加载成员。检测到环路后的错误与计划一样要经过 gate 检查。
- `abort`。
- `#commitState` 的终态处理：按 overlay 中的 Task 加载链并遍历。
- `#reconcile`：遍历取消意图并处理标记。当前在 commit 前提取并清空工作列表，改为在 commit 内通过检查后提取。

`abortConversation` 和级联中止使用 `*` 进行扫描。

`#sweep` 和 `#scheduleSweep` 会保留尚未发布 commit 的 job 所加载的节点。加载链时，job 记录自己装入的节点，直到该 commit 发布或失败才释放。

后续可以把所有权索引移入 Session，通过 `tx` 读取，并继续使用同样的 key。

## 7. 容量上限

- 未完成 job 的数量最多为 `MAX_OUTSTANDING`。限制按数量计算，待写入数据的上限为单次 commit 可容纳的数据量乘以该数量。工具输出受自身的输出限制约束。
- 未发布写入集合中，每个 key 只记录最新 writer，在发布时删除。
- 缓存版本只为有读取正在进行的 key 保留。
- Outcome fence、gate 和回执记录都在发布或 Session 失败时结算，关闭后不再保留。
- 现有上限包括记录缓存中的 4,096 个 Conversation 和 256 个 Submission。Task 缓存包括所有存活 Task、正等待或刚恢复的 Task 所引用的已结束 Task，再加上 256 个已结束 Task。Conversation 尾部缓存保留 4,096 个 ID 和 256 个标记。Task 文档索引保留存活的 Task 及其文档。上下文范围在 Conversation 忙碌期间或保留期内保留。空闲范围到期后，若新 Entry 原本会扩展该范围，就丢弃它。到期时间在开始空闲时固定，计时器使用当前设置。要记录并测试这一行为。Document 缓存则受保留时间限制。

## 8. 测试

- 每个后端的 `commit` 一致性测试覆盖前缀写入、拒绝位置、每个 batch 的 seq、基于先前 batch 状态做复制，以及 JSONL 追加中途断开。IndexedDB 测试覆盖调用中途拒绝复制时保留前缀，以及校验或写入遇到 IndexedDB 错误时整体 reject 且无写入。StoreStorage 测试验证每次调用只使用一个后端事务。Chord 的 `commitSeries` 测试覆盖拒绝、校验语句失败或写入抛错时回滚，以及回执抛错时停止 store。
- 按 key 类别用确定性的执行交错测试 gate。覆盖记录、祖先链成员关系（存活 P → 终态 B → 终态 A → 空 C，在 C 中创建与 P 进入终态并发）、空根集合下的全局空闲、待发布的 abort 标记与子 Task 的步骤并发（无取消意图的快速路径）、并发的相互等待、`tx.entry` 读取提前泄漏的 Entry ID、请求 ID、不存在的地址、暂存 Document（读方已完成准备后才出现暂存变更）、`*` 屏障，以及未等待的 commit 之后执行 `readOnLine`。
- Outcome fence 测试验证无写入的 job、读取、deferred commit 和回调错误都按 mutation line 顺序交付。非致命拒绝只影响当前 job，致命错误影响后续结果。
- 测试 deferred commit 的发布等待前面的立即 commit，以及该立即 commit 失败时的行为。
- 分别测试 part 被拒绝、收到回执后存储调用 reject（先发布收到回执的 part，再使其 reject），以及内存接纳失败。
- 通过公开等待验证发布顺序。A 的 `Submission.wait()` 或 `waitForTask()` 恢复后，看到 B 尚未发布。
- 测试存储调用进行中 close，而某个 invocation 正在等待自身信号的情形。还要覆盖调用进行中的卸载、版本重新加载、暂存计时器，以及按所有未完成 job 计数的背压。
- 测试 scheduler 重跑时，`migrate`、Registry 快照、报告和清理均只执行一次。覆盖 sweep 与加载链交错的情况。
- 随机交错测试使用 key 有重叠的随机 commit、随机延迟和拒绝。Storage 状态应与按 seq 顺序回放已存储的 commit 一致。用带观测点的判定逻辑确认回调没有观察到未发布状态，并检查交付结果与实际存储一致。
- 测试前置改动。覆盖工具在意图 commit 的前后崩溃（同级任务先把展示状态写入存储）、返回保留的上下文范围之后但安装前发生发布、运行时修改保留时间、缓存淘汰和 close、尾部缓存淘汰及 fork 标记。
- 验证空闲时，未完成 job 数、写入集合、缓存版本和 outcome fence 数均归零。
- 运行现有 Durable 测试套件的两种保留模式，以及 Workers 套件。

## 9. 基准测试

并发探测采用 0／1／4／20 ms 的延迟以及 1／8／32／64／128 个 Conversation，覆盖单次工具调用、三个并行工具调用和流式输出。运行 dpetrou 的复现用例，分别使用原始条件和已预热的 Document。报告吞吐量、run 延迟的 p50／p95、batch 大小、每次 run 等待的 gate 数量，以及 outcome fence 带来的延迟。
