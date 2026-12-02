# D1：原理——进程随时会死，凭什么不丢、不重复？

## 今日主问题

> **Sider Bot 的进程随时会死（OOM、发版、机器被回收），凭什么不丢消息、不重复执行副作用？**

pi-durable 的答案可以先记成一句话：**每一步都先写进存储，再继续往下走。**进程死了，重启后从存储里接着做。今天就是把这句话拆开：写的是什么、什么时候写、写完之前崩溃会怎样。

## 先看图（15 分钟）

先看图，带着"这里为什么这样设计"的疑问去读资料。看不懂没关系，下午再回来看。

![整体架构](../learning/diagrams/01-architecture.svg)

![数据模型](../learning/diagrams/02-data-model.svg)

![Task 状态机](../learning/diagrams/05-task-state-machine.svg)

![Effect sandwich](../learning/diagrams/06-effect-sandwich.svg)

## 今日目标

学完你应该能做到：
- [ ] 不看资料画出对象模型：Session → conversation → entry / document / task / submission
- [ ] 解释 commit-before-show（先落盘，再让人看见），并说出唯一的例外
- [ ] 解释 effect sandwich：外部副作用怎样做到恰好一次
- [ ] 预测一个反复崩溃的任务最后会怎样（`restarts`、`restartLimit`）
- [ ] 说清楚为什么 phase 中间不能 sleep

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–09:40 | 环境准备（见总 README 的 D0），没做的话先做 | |
| 09:40–10:00 | 看上面 4 张图 | |
| 10:00–11:00 | README：Quick Start、Concepts、Persist and Resume（其中的 Sleeping、Signals 留到 D2）、Failures and Recovery；运行示例 00、01、13 | Q1、Q2、Q6 |
| 11:00–12:00 | spec §1 的 8 条不变量，每条用一句中文复述，写进答题文件 | Q1 |
| 13:30–14:00 | 示例 09（registry reload），了解"存储里存的是扩展的名字" | Q3 |
| 14:00–16:00 | **今天的重点**：示例 11、12 + spec §5.1、§5.2 + crash-lab | Q4–Q7 |
| 16:00–16:30 | 回头再看 4 张图，补全答题文件 | |
| 16:30–17:00 | 离场检测 + push + 给老板一句进展 | |

示例的运行方式：`cd packages/durable && run test/examples/00-conversation.ts`

## 问题清单

> 每题都要给出**答案 + 证据**（文件:行号或实验输出）。全部是 ⭐ 必答。

### 存储与可见性

**⭐Q1. Bot 流式输出回答时，用户已经看到的文字一定已经落盘了吗？崩溃后会不会出现"看到过的字消失了"？**
- 线索：spec §1 不变量 2、3；spec §4.1 Deferred commits；README「Watching a Conversation」末段（partial answers）
- 追问：哪些写入**允许**先显示、后落盘？为什么只开放给这一类？

**⭐Q2. 聊天记录为什么设计成不可变的 entry，而 Bot 的"记忆"适合放在 document 里？**
- 线索：spec §1；示例 `00-conversation.ts`、`01-documents.ts`

**⭐Q3. 存储里保存的是扩展的代码，还是扩展的名字？Bot 发了新版本，旧任务在新进程里会怎样？**
- 线索：示例 `09-registry-reload.ts`；README「Failures and Recovery」里的 Blocked tasks
- 追问：如果新版本**删掉**了一个仍有活跃任务的扩展，会发生什么？

### Task 与恢复（今天的重点）

**⭐Q4. 一个 phase 在什么情况下会被重跑？重跑从哪里开始？**
- 线索：spec §5.1；示例 `11-tasks.ts`；实验 `run learning/day1/crash-lab.ts naive`
- 先在答题文件里写下预测：naive 实验会扣款几次？

**⭐Q5. effect sandwich 的三步是什么？Sider Bot"把回答发到聊天平台"属于哪一步？如果平台不支持幂等键，你打算怎么办？**
- 线索：spec §5.2（包括最后一段关于 memo 的说明）；示例 `11-tasks.ts` 的注释；你自己写的 `fixed` 实验
- 追问：三步之间有两个崩溃点，分别会导致什么后果？

**⭐Q6. 一个 phase 每次都崩溃会怎样？`restarts` 怎么计数、什么时候清零？**
- 线索：README「Failures and Recovery」→ Crash loops；`src/types.ts` 里 `restarts` 字段的注释；实验 `crashloop`
- 先预测：第几次启动时任务结束？结局是什么？

**⭐Q7. 为什么 phase 中间不能 `await sleep()`？**
- 线索：spec §5.6 第二段；实验 `sleepy`
- 先预测：sleepy 实验总耗时是 3 秒、4.5 秒，还是别的？

## 动手：crash-lab

```bash
cd packages/durable
run learning/day1/crash-lab.ts naive        # 观察：重复扣款
run learning/day1/crash-lab.ts crashloop    # 观察：restarts 计数和最终结局
run learning/day1/crash-lab.ts sleepy       # 观察：截止时间在重启后漂移
```

每个实验**运行前先写预测**，运行后对照。

然后修改 `learning/day1/crash-lab.ts`，实现 `fixed` 实验：

| 实验 | 验收标准 |
|---|---|
| `fixed`（必做） | 在"扣款之后、提交之前"崩溃一次，最终 `外部扣款 1 笔` |
| `sleepy-fixed`（选做） | 在等待途中崩溃一次，总耗时约 3 秒（不是约 4.5 秒）。D2 学完 sleep 之后做会更容易 |

> 自己写，不要让 AI 直接写。卡住时可以问 AI 概念，比如"为什么幂等键要先持久化"。

## 当天交付

1. `answers/day1.md`：Q1–Q7 的预测、答案、证据
2. 一张手绘图（拍照即可）：Session 对象模型，或者 effect sandwich 加两个崩溃点
3. crash-lab 的 `fixed` 实现
4. 给老板的一句进展

## 离场检测（合上资料作答）

1. 画出 effect sandwich，标出 2 个崩溃点，分别写出重启后会发生什么。
2. 一个任务已经 `restarts = 4`，接着成功提交了一个新的 checkpoint，然后又崩溃了。现在 `restarts` 是几？
3. 产品经理问："Bot 回答到一半崩溃了，用户已经看到的内容会不会'倒退'？"用两三句话回答：哪些内容不会倒退，哪些可能会，为什么。
