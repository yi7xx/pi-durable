# pi-durable 知识覆盖地图

> 问题：一周的学习路径覆盖了 durable 的全部内容吗？
> 回答：**没有逐字覆盖，但每一部分都有明确的去处。** 下面的表格把 durable 的全部资料逐项列出：README 的 30 多个章节、spec 的 13 章和各小节、48 个示例、`src/` 下的所有模块，以及设计文档。每一项都标明在哪天学、学到什么程度，或者为什么可以跳过。
>
> 标记说明：
> - **精读**：必须读懂，会出题
> - **通读**：知道它讲了什么、遇到时去哪里查
> - **补充**：不在一周计划内，Sider Bot 用到时再学，见文末
> - **跳过**：和 Sider Bot 无关，需要时再看
>
> 按这个地图走完一周，你能覆盖 durable 的**全部核心机制**。剩下的内容属于"知道在哪、用时再查"。

## 1. README（packages/durable/README.md）

| 章节 | 天 | 程度 | 备注 |
|---|---|---|---|
| Installation / Quick Start / Concepts | D1 | 精读 | |
| Persist and Resume | D1 | 精读 | requestId、readOnly 在 D2、D5 再读 |
| ↳ Sleeping and Waking Up | D3 | 精读 | 含 Durable Object 示例代码 |
| ↳ Signals | D3 | 精读 | |
| ↳ Failures and Recovery | D1、D5 | 精读 | Crash loops 在 D1，Reports 在 D5 |
| Extensions | D2 | 精读 | |
| Tools（含 Calling tools from tools / Who may call / Tasks a restart abandons） | D2 | 精读 | |
| ↳ Tools that park | D3 | 精读 | |
| Code Mode | 补充 | 通读 | 模型写脚本来调用工具。Sider Bot 工具多时值得学 |
| System Prompt | D1、D2 | 通读 | 配合示例 14 |
| Per-Conversation Agent / Settings | D2 | 精读 | |
| Environment | 补充 | 通读 | 文件和 shell 环境，编程类 Agent 用 |
| Reload | D2 | 通读 | 配合示例 09、30 |
| Watching a Conversation | D1、D5 | 通读 | 流式 partial 的持久化窗口在 D1 Q1 |
| Busy Conversations | D2 | **精读** | Sider Bot 的核心 |
| Reset and Handoff | D2 | 通读 | |
| Compaction | D2、D5 | 通读 | |
| Hooks（Gates / End of run / onYield / afterTools） | D3 | 精读 | 回复投递要用 afterRun |
| More Conversations and Forks | D1、D2 | 通读 | |
| Abort and Subagents / Child Tasks / Task Graph | D2 | 精读 | |
| Your Own State | D2 | 精读 | 记忆文档 |
| Usage and Cost | D5 | 通读 | |
| Storage / Errors | D5 | 精读 | |
| Examples / Design Documents | — | 索引 | |

## 2. spec（docs/spec.md，约 7370 行）

| 章节 | 天 | 程度 | 备注 |
|---|---|---|---|
| §1 Terms and invariants | D1 | **精读** | 8 条不变量，整周反复用到 |
| §2 Core records | 补充 | 通读 | 记录的字段定义，当参考手册查 |
| §2.1 Entries and context | D1 | 通读 | context 推导规则（head、edits） |
| §2.2 Public Harness surface | — | 参考 | API 签名大全，写代码时查 |
| §3.1 Definitions | D2 | 精读 | scope、history、fork |
| §3.2–§3.5 Records / Access / Mutation ownership / Checkpoints | 补充 | 通读 | 设计复杂业务状态时读 |
| §3.6 Versions and migrations | D5 | 精读 | 发布流程 |
| §3.7 Forks | D1 | 通读 | |
| §4 Transactions and storage ownership | D4 | **精读** | |
| §4.1 Deferred commits | D1、D4 | 精读 | |
| §5.1 Definition | D1 | **精读** | |
| §5.2 Effect sandwich | D1 | **精读** | |
| §5.3 Terminal tasks | D1 | 精读 | |
| §5.4 Scheduler, abort, and ownership | D4 | 精读 | |
| §5.5 Structured concurrency | D2、D4 | 精读 | |
| §5.6 Sleeping, timers, and wakeups | D3 | **精读** | |
| §5.7 Signals | D3 | **精读** | |
| §6 Submissions and inbox | D2 | **精读** | |
| §7.1 Extensions, registry, agent resolution | D2 | 精读 | |
| §7.2 Hooks | D3 | 精读 | |
| §7.3 Tools | D2、D3 | 精读 | 篇幅长（约 900 行），重点看 execute、replay、park |
| §7.4 System prompt and dynamic tools | 补充 | 通读 | |
| §7.5 Extension reload | D2 | 通读 | |
| §7.6 Code mode | 补充 | 跳过 | 用到 Code Mode 时再读 |
| §8.1 Built-in entries | D1 | 精读 | 6 种内置 entry |
| §8.2 Live document | D4 | 精读 | |
| §8.3 Generation / §8.4 Tool | D4 | 精读 | |
| §8.5 Tool rounds | D4 | 通读 | |
| §8.6 Usage | D5 | 通读 | |
| §8.7 Compaction | D5 | 通读 | |
| §9.1–§9.4 Watches / watchDoc / Conversation view / Task graph | 补充 | 通读 | **做 Sider Bot Web UI 时必读** |
| §10 Storage contract | D5 | 通读 | 自定义存储时精读 |
| §10.1 Failures | D4、D5 | **精读** | |
| §11 Backends | D5 | 精读 | |
| §12 API footguns | D5 | **精读** | 逐条分类 |
| §13 Non-goals | D5 | 精读 | |

## 3. 其它设计文档

| 文档 | 天 | 程度 | 备注 |
|---|---|---|---|
| `docs/group-commit.md` | D4 | **精读** §1–§6 | §7 及之后（Bounds、Tests、Benchmark）通读 |
| `docs/suspendable/spec.md` + `book.md` | D3（晚上） | 通读 | signal、park、审批门的**设计动机**：为什么不新增 task 状态、被否决的方案。文件头标着"Nothing here is built"，但其中大部分已在 1.6.x 实现，**以 spec.md 为准** |
| `CHANGELOG.md` | D5 | 通读 | 看最近 3 个版本的 Breaking Changes，了解 API 的变化速度 |

## 4. 示例（test/examples/，00–47）

| 编号 | 主题 | 天 | 程度 |
|---|---|---|---|
| 00–04 | conversation、documents、forks、owned、watches | D1 | 运行 + 读 |
| 05–10 | harness、configuration、conversations、context、registry reload、extension state | D1 | 运行 + 读 |
| 11–12 | tasks、recovery | D1 | **运行 + 改写** |
| 13–14 | chat、system prompt | D1 | 运行 |
| 15–18 | real model、coding tools、print、json | D2 | 15 需要 API key；16–18 只读注释 |
| 19–20 | inbox、late join | D2 | **运行 + 预测输出** |
| 21–24 | 前台和后台子 Agent、child tasks、compaction | D2 | 运行 + 读 |
| 25–33 | coding agent、plan mode、reviewer、sandbox、tool override、reload、transcript、tests after edits、turn limit | D2 | 26、29 精读，其余读注释 |
| 34–37 | submit in commit、durable on the store、views、harness registry | D4（选读） | 嵌入 Chord 宿主的方式，读注释 |
| 38–41 | signals、ask a person、tool waits for webhook、tool polls | D3 | **运行 + 读** |
| 42–46 | parallel children、subagent waits、approval gate、review on yield、after tools terminate | D2、D3 | 运行 + 读 |
| 47 | fit images | 跳过 | 图片缩放 |

## 5. 源码（src/）

| 模块 | 行数 | 天 | 程度 | 内容 |
|---|---|---|---|---|
| `tasks.ts`、`harness/define.ts` | 10 + 66 | D1 | 精读 | defineTask、defineExtension、defineTool |
| `types.ts` | — | D1 | 查阅 | TaskDefinition、TaskState、TaskRecord |
| `documents.ts`、`entries.ts`、`ids.ts`、`errors.ts` | — | D1、D2 | 查阅 | |
| `signals.ts` | 319 | D3 | 精读 | |
| `harness/parks.ts` | 60 | D3 | 精读 | |
| `harness/inbox.ts`、`submissions.ts` | 200 + 319 | D2 | 精读 | |
| `harness/registry.ts`、`registry-reader.ts`、`agent.ts` | 114 + 34 + 391 | D2 | 精读 | |
| `harness/harness.ts` | 633 | D2、D4 | 通读 | 对外 API 的入口 |
| `session/writer.ts` | 361 | D4 | **精读** | group commit |
| `session/transaction.ts` | 1360 | D4 | 通读 | Tx、ReadAfterWrite |
| `session/session.ts` | 2129 | D4 | 只看主路径 | commit、publish、failure、observeCommits |
| `session/keys.ts`、`cached-storage.ts`、`forks.ts`、`conversation-tails.ts` | — | 补充 | 通读 | 门控 key、缓存、fork 复制 |
| `harness/scheduler.ts` | 3401 | D4 | 只看主路径 | 预约、恢复、abort、completing |
| `harness/generation.ts` | 1369 | D4 | 只看主路径 | |
| `harness/tool.ts` | 1501 | D4 | 只看主路径 | execute、park、cancel、replay |
| `harness/live.ts`、`usage.ts`、`provider.ts` | 484 + 74 + 44 | D4、D5 | 通读 | 内置文档 |
| `harness/compaction.ts` | 522 | 补充 | 通读 | |
| `harness/context.ts`、`prompt.ts`、`transcript.ts` | 382 + 158 + 285 | 补充 | 通读 | context 推导、system prompt |
| `harness/view.ts`、`task-graph.ts`、`partial-changes.ts` | 416 + 347 + 185 | 补充 | 通读 | **做 UI 时读** |
| `harness/telemetry.ts` | 139 | D5 | 通读 | span 和 metric 名称 |
| `storage/memory.ts`、`storage/sqlite/*` | — | D5 | 通读 | 存储契约的参考实现 |
| `storage/jsonl/*`、`indexeddb.ts`、`storage/store/*` | — | 跳过 | | 除非选用这些后端 |
| `testing/`（storage conformance） | — | D5 | 通读 | 自定义存储时用 |
| `env/`、`tools/`（bash、read、edit、write） | — | 跳过 | | 编程类 Agent 用 |
| `codemode/`、`tool-search/` | — | 补充 | | 工具很多时用 |
| `images/` | — | 跳过 | | |

## 6. 测试（test/）：当作"可执行的规范"

D4 用来作证据的测试：`session-group-commit`、`session-deferred-commits`、`harness-group-commit`、`harness-deferred-progress`、`harness-tasks-recovery`、`harness-generation-recovery`、`harness-nested-tools-restart`。

其余测试的用法：遇到边界问题时，先执行 `grep -rln "关键词" test/`，找到相应用例再看。

## 7. 按需补充（不在一周计划内，用到时再学）

| 主题 | 资料 | 什么时候需要 | 预计时间 |
|---|---|---|---|
| Web UI：流式显示、对话视图、任务面板 | spec §9；`harness/view.ts`、`task-graph.ts`；示例 20、31、36 | 做控制台或 App 时 | 1 天 |
| 复杂业务状态 | spec §3.2–§3.5 | 记忆和画像结构变复杂时 | 0.5 天 |
| 动态工具、Code Mode、tool search | spec §7.4、§7.6；README「Code Mode」；`tool-search/` | 工具超过 30 个时 | 0.5 天 |
| 压缩内部 | spec §8.7；`harness/compaction.ts` | 调优长对话的成本时 | 0.5 天 |
| 自定义存储后端 | spec §10；`testing/` conformance | 不用 SQLite 或 DO 时 | 1 天 |
| 设计动机 | `docs/suspendable/book.md` | 要向团队讲"为什么这样设计"时 | 0.5 天 |

## 8. 架构图

见 [`diagrams/README.md`](diagrams/README.md)。共 9 张 SVG，已经嵌入到对应那天的 README 里。
