# D1：心智模型 + 崩溃恢复

## 今日主问题

> **Sider Bot 的进程随时会死（OOM、发版、宿主被回收），凭什么不丢消息、不重复执行副作用？**

## 先看图

开始之前先花 10 分钟看下面 4 张图，带着"这里为什么这样设计"的疑问去读资料。

![整体架构](../diagrams/01-architecture.svg)

![数据模型](../diagrams/02-data-model.svg)

![Task 状态机](../diagrams/05-task-state-machine.svg)

![Effect sandwich](../diagrams/06-effect-sandwich.svg)

## 今日目标

学完你应该能做到：
- [ ] 不看资料画出 pi-durable 的对象模型：Session → conversation → entry / task / document / submission
- [ ] 解释 commit-before-show，并说出唯一的例外（deferred commit）
- [ ] 写出一个能扛崩溃的 task：至少两个 phase，副作用恰好一次
- [ ] 解释 `restarts` 和 `restartLimit`，预测一个崩溃循环任务的结局
- [ ] 说清楚为什么 phase 中间不能 sleep

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–10:00 | README：Quick Start、Concepts、Persist and Resume（Sleeping 和 Signals 先跳过）、Failures and Recovery | Q1、Q7 |
| 10:00–10:30 | spec §1 的 8 条不变量，每条用一句中文复述，写进答题文件 | Q1、Q10 |
| 10:30–12:00 | 示例 00–04：conversation、documents、forks、owned conversations、watches | Q2、Q9、Q10 |
| 13:30–14:30 | 示例 05–10：Harness、configuration、context、registry reload、extension state | Q3 |
| 14:30–16:30 | **示例 11、12 + spec §5.1、§5.2 + crash-lab**（今天的重点） | Q4–Q8 |
| 16:30–17:15 | 示例 13、14：chat、system prompt。用自己的话写出一次回答经过哪些 entry 和 task | 交付物 1 |
| 17:30 | 离场检测 + push | |

示例的运行方式：`cd packages/durable && run test/examples/00-conversation.ts`

## 问题清单

> 每题都要给出**答案 + 证据**（文件:行号或实验输出）。⭐ 必答，其余选答。

### 存储与可见性

**⭐Q1. Bot 流式输出回答时，用户已经看到的文字一定已经落盘了吗？崩溃后会不会"看到过的字消失了"？**
- 线索：spec §1 不变量 2、3；§4.1 Deferred commits；README「Watching a Conversation」末段（partial answers）；README「Your Own State」后半段；README「Settings」里的 `progress`
- 追问：哪些写入**允许**先显示、后落盘？为什么只开放给这一类？

**⭐Q2. 聊天记录为什么设计成不可变的 entry，Bot 的"记忆"却适合放在 document 里？**
- 线索：spec §1；§2.1 Entries and context；§3.1；示例 `00-conversation.ts`、`01-documents.ts`
- 追问：document 用 Chord ops 记录变更，而不是每次存整个 JSON。这样做对存储量和 watch 有什么好处？

**⭐Q3. 存储里保存的是扩展的代码，还是扩展的名字？Bot 发了新版本，旧任务在新进程里会怎样？**
- 线索：示例 `09-registry-reload.ts`、`10-extension-state.ts`；README「Failures and Recovery」里的 Blocked tasks；spec §7.1
- 追问：如果新版本**删掉**了一个仍有活跃任务的扩展，会发生什么？（关键词：`orphaned`、`task_outdated`）

### Task 与恢复

**⭐Q4. 一个 phase 在什么情况下会被重跑？重跑从哪里开始？**
- 线索：spec §5.1；示例 `11-tasks.ts`；实验：`run learning/day1/crash-lab.ts naive`
- 先在答题文件里写下预测：naive 实验会扣款几次？

**⭐Q5. effect sandwich 的三步是什么？Sider Bot"把回答发到平台"属于哪一步？如果平台不支持幂等键，你打算怎么办？**
- 线索：spec §5.2；示例 `11-tasks.ts` 的注释；动手实验 `fixed`
- 追问：三步之间有两个崩溃点，分别会导致什么后果？

**⭐Q6. memo 是什么语义？它什么时候消失？为什么 spec 说"大量进度应该放 document"？**
- 线索：spec §5.2 最后一段；示例 `12-recovery.ts` 里的 `printed-${n}`
- 追问：两个并发的候选值同时写同一个 memo，谁赢？为什么能保证这一点？

**⭐Q7. 一个 phase 每次都崩溃会怎样？`restarts` 怎么计数、什么时候清零？正常 close 和崩溃，计数有区别吗？**
- 线索：README「Failures and Recovery」→ Crash loops；`src/types.ts` 里 `restarts` 字段的注释；实验 `crashloop`
- 先预测：第几次启动时任务结束？结局是什么？

**⭐Q8. 为什么 phase 中间不能 `await sleep()`？**
- 线索：spec §5.6 第二段；README「Sleeping and Waking Up」；实验 `sleepy`
- 先预测：sleepy 实验总耗时是 3 秒、4.5 秒，还是别的？

### 选答

**Q9.** fork 的 `current`、`initial`、`asOf` 三种语义有什么区别？Sider Bot 的"从这条消息重新回答"功能该用 fork 还是 reset？（示例 `02-forks.ts`；README「More Conversations and Forks」「Reset and Handoff」）

**Q10.** watch 能不能看到其他 commit 还没发布的写入？用户回调在什么时机执行？（spec §1 不变量 7；示例 `04-watches.ts`）

## 动手：crash-lab

```bash
cd packages/durable
run learning/day1/crash-lab.ts naive        # 观察：重复扣款
run learning/day1/crash-lab.ts crashloop    # 观察：restarts 计数和最终结局
run learning/day1/crash-lab.ts sleepy       # 观察：截止时间在重启后漂移
```

然后**修改 `crash-lab.ts`**，实现两个 TODO：

| 实验 | 验收标准 |
|---|---|
| `fixed` | 在"扣款之后、提交之前"崩溃一次，最终 `外部扣款 1 笔` |
| `sleepy-fixed` | 在等待途中崩溃一次，总耗时约 3 秒（不是约 4.5 秒） |

加分项：在 `fixed` 里再加一个崩溃点，放在"幂等键已经生成、但还没提交"的位置，证明这个位置崩溃也安全。

## 当天交付

1. `answers/day1.md`：Q1–Q8 的预测、答案、证据
2. 两张图（手绘拍照或 mermaid 都行）：
   - 一次回答的流转：`pi.user → pi.generation → pi.assistant → pi.tool… → 回答`
   - Task 状态机：`pending / running / waiting / sleeping / completing / terminal`，标出每条边是谁触发的
3. `crash-lab.ts` 的两个 TODO 实现
4. 在 `sider-bot-lens.md` 的 D1 小节写至少 2 条设计决策

## 离场检测（合上资料作答）

1. 画出 effect sandwich，标出 2 个崩溃点，分别写出重启后会发生什么。
2. 一个任务已经 `restarts = 4`，接着成功提交了一个新的 checkpoint，然后又崩溃了。现在 `restarts` 是几？
3. 产品经理问："Bot 回答到一半崩溃了，用户已经看到的内容会不会'倒退'？"用两三句话回答：哪些内容不会倒退，哪些可能会，为什么。
