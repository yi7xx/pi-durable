# D4：内核——提交线、group commit、调度器、生成

## 今日主问题

> **每个 Session 只有一个写者、一条提交线，凭什么还能扛住高并发？调度器怎么保证每个决策只执行一次？这些机制决定了 Sider Bot 的 Session 该切多大。**

今天要定下架构问题 **A1（Session 粒度）**。

## 先看图

![group commit](../diagrams/04-group-commit.svg)

![整体架构（重看 Session 层）](../diagrams/01-architecture.svg)

## 今日目标

- [ ] 讲清楚 mutation line 和 group commit：回调串行执行、存储重叠进行、结果按线序发布
- [ ] 说出 commit 回调里不能做哪 3 件事，以及各自的原因
- [ ] 讲清楚"存储失败对 Session 是致命的"，以及 durable-but-unpublished 是什么意思
- [ ] 跟读一次完整路径：open → 恢复 → 调度 → phase → commit → publish
- [ ] 讲清楚一次 generation 怎样拆成持久化的步骤
- [ ] 给出 A1 的结论，并附上量化依据

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–10:00 | spec §4、§4.1 | Q1、Q3 |
| 10:00–11:00 | `docs/group-commit.md` §1–§5 | Q1、Q2 |
| 11:00–12:00 | spec §5.4、§5.5（重读）、§8.2–§8.4 | Q6、Q7 |
| 13:30–15:30 | **断点跟读**（见下方路线） | Q2、Q4–Q7 |
| 15:30–16:30 | 读测试：每个文件挑 2～3 个用例 | 用测试作为各题的证据 |
| 16:30–17:15 | 跑基准测试，回答 A1 | Q8 |
| 晚上（选做） | mini-durable | |

## 断点跟读路线

```bash
cd packages/durable
node --inspect-brk --conditions=source --experimental-strip-types test/examples/12-recovery.ts
# 在 Chrome 中打开 chrome://inspect，依次在下列位置下断点：
```

| 顺序 | 文件 | 行数 | 关注什么 |
|---|---|---|---|
| 1 | `src/session/writer.ts` | 361 | **精读**。批次怎样形成、`receive(index, seq)` 在什么时候被调用、发布顺序 |
| 2 | `src/session/transaction.ts` | 1360 | `Tx` 的公开方法；"写后读"检查（`ReadAfterWrite`）在哪里抛出 |
| 3 | `src/session/session.ts` | 2129 | 只看 `commit()` 主路径、publish、failure；`observeCommits()` 在第 901 行附近 |
| 4 | `src/harness/scheduler.ts` | 3401 | 预约（reserve）、执行 phase、open 时的恢复（`restarts`）、`completing`、abort 协议 |
| 5 | `src/harness/generation.ts` | 1369 | 一轮生成怎样拆分成 phase、怎样创建 tool 任务、重试和退避 |
| 6 | `src/harness/tool.ts` | 1501 | execute、park、cancel、replay |

用作证据的测试：`session-group-commit`、`session-deferred-commits`、`harness-group-commit`、`harness-deferred-progress`、`harness-tasks-recovery`、`harness-generation-recovery`、`harness-nested-tools-restart`（都在 `test/` 下，文件名后缀为 `.test.ts`）。运行方式：`npx vitest --run test/session-group-commit.test.ts`

## 问题清单

**⭐Q1. "提交线一次只执行一个 commit 回调，但存储是重叠进行的"是什么意思？为什么这样既保证了串行语义，又提高了吞吐？**
- 线索：spec §1 不变量 7；`docs/group-commit.md` §1 Problem、§4 The line；`src/session/writer.ts`

**⭐Q2. 一个回调读到另一个"已执行但还未发布"的 commit 写过的 key 时，为什么要等待？如果不等，会出现什么异常？**
- 线索：`docs/group-commit.md` §4.2 Keys、§4.3；`session-group-commit.test.ts`
- 追问：哪些读取不需要等待（liveness-only reads）？为什么？

**⭐Q3. 存储失败之后，为什么整个 Session 必须重新打开，而不是重试那一个 commit？"已落盘但未发布"的 commit 重开之后会怎样？**
- 线索：spec §1 不变量 2、8；§10.1 Failures；README「Errors」规则 1
- 追问：重开之后，怎样确认失败前提交的那条用户消息是否已经被接收？（提示：requestId）

**⭐Q4. commit 回调里不能做哪 3 件事？分别违反了哪条不变量，或者会引发什么问题？**
- 提示：外部 I/O、嵌套 commit、回调 settle 之后再使用 tx
- 线索：spec §1 不变量 4、6；spec §12 Detached draft work；group-commit 的 §4 The line
- 加分：写一个最小实验，演示其中一种错误，并记录报错信息

**⭐Q5. 为什么表读必须在第一次表写之前完成？为什么文档草稿不受这条限制？**
- 线索：spec §12 Read after write、Admission inside a commit；`src/session/transaction.ts`（搜索 `ReadAfterWrite`）

**⭐Q6. 调度器怎样保证一个 phase 不会在同一个进程里被并发执行两次？abort 是怎样自底向上传播的？`completing` 状态解决了什么问题？**
- 线索：spec §5.4、§5.5；`src/harness/scheduler.ts`；`harness-tasks-recovery.test.ts`

**⭐Q7. 一次 generation 被拆成了哪些持久化的步骤？`pi.live` 里记录了什么？模型请求进行到一半时崩溃，重启后是重发请求还是继续？**
- 线索：spec §8.2、§8.3、§8.4；README「Failures and Recovery」→ Crash loops 第一段；`src/harness/generation.ts`；`harness-generation-recovery.test.ts`

**⭐Q8.（A1 决策）Sider Bot 的 Session 应该怎样切分：一个用户、一个 thread、一个工作区，还是全局一个？**
- 依据：Q1–Q3 的结论；spec §13 Non-goals（不支持多写者合并）；session 级文档只在本 Session 内可见；休眠和唤醒的粒度（Day 3 Q8）
- 数据：运行 `npm run bench:scheduler-fanout` 和 `npm run bench:storage`，记录对你的决策有意义的数字（注意这是你本机的数据，生产环境要重新测）
- 产出：A1 决策，写明选择、理由、放弃的方案、风险，以及"跨 Session 的记忆"怎么做

## 选做：mini-durable（约 250 行）

用 SQLite 单表 + 一条 Promise 链实现：
- `commit(fn)`：原子写入，落盘之后才发布
- `defineTask({ phases })`；`runtime.commit` 可以返回 running、sleeping 或 terminal
- open 时把 running 改回 pending 并让 `restarts + 1`，达到上限后判为 faulted
- first-writer-wins 的 memo

验收：把 Day 1 的 crash-lab 改成跑在你自己的实现上，结果和 pi-durable 一致。

## 当天交付

1. `answers/day4.md`：Q1–Q8
2. 源码笔记：每个文件写三行——它负责什么、它维护哪条不变量、哪个测试证明了这条不变量
3. 一张 group commit 时序图：3 个并发 commit 的执行、批量存储和按序发布
4. `sider-bot-lens.md` 的 D4 小节：A1 的最终决策

## 离场检测

1. commit A 和 commit B 依次进入提交线，B 读了 A 写的 key。画出 B 从开始到结束的时间线。
2. 存储在批量写入 3 个 commit 时报错，其中前 2 个已经落盘。重开 Session 后，你会看到哪几个 commit？
3. 给新同事写 3 条"commit 回调禁令"，每条附一句原因。
