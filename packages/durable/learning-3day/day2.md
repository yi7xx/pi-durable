# D2：用法——Sider Bot 的每项能力用什么实现？

## 今日主问题

> **成千上万个 thread 同时找 Sider Bot，用户还会连发、插话、重复投递；Bot 还要 3 天后提醒用户、等人工审批、等外部回调。这些分别用 durable 的哪个能力实现？哪些要我们自己做？**

今天内容最多，节奏要快：每个能力**先知道怎么用、有什么边界**，不追究内部怎么实现。

## 先看图

![一次回答的流转](../learning/diagrams/03-run-flow.svg)

![持久等待](../learning/diagrams/07-durable-waits.svg)

![所有权树](../learning/diagrams/08-ownership-tree.svg)

## 今日目标

- [ ] 说清楚 Submission 的生命周期，以及 requestId 怎么去重
- [ ] 给 Sider Bot 定一套**忙碌策略**（steer / followUp / write / reject）
- [ ] 知道"发消息"这类工具在执行途中崩溃时会怎样（`replay`）
- [ ] 知道记忆文档放在哪个 scope，以及它的局限
- [ ] 会用 sleep 做提醒，用 Signal 和 park 做"等外部事件"，用 hook 做审批门
- [ ] 填完能力对照表

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–09:30 | 运行 `learning/day2/sider-bot-sim.ts`，读懂它，记下你看到的 2 个 bug | |
| 09:30–10:45 | **消息入口**：示例 19、20（先预测输出再运行）；README「Busy Conversations」「Persist and Resume」；spec §6 开头 | Q1–Q3 |
| 10:45–11:30 | **能力和配置**：README「Extensions」「Tools」（含 `replay: "safe"`）「Per-Conversation Agent」；示例 06、14 | Q4 |
| 11:30–12:00 | **记忆和后台任务**：README「Your Own State」「Abort and Subagents」；示例 22 | Q5 |
| 13:30–14:30 | **时间和外部事件**：README「Sleeping and Waking Up」「Signals」；spec §5.6、§5.7；示例 38、39 | Q6–Q8 |
| 14:30–15:00 | **停泊和审批**：README「Tools that park」「Gates before a tool runs」；示例 40、44 | Q9 |
| 15:00–16:30 | **动手**（见下） | |
| 16:30–17:00 | 填 [`capability-map.md`](capability-map.md) | |
| 17:00–17:20 | 离场检测 + push + 给老板一句进展 | |

## 问题清单

### 消息入口

**⭐Q1. `submit()` 返回什么？`wait()` 有哪几种结局？Bot 重启后怎么找回一次提交？**
- 线索：README Quick Start、「Persist and Resume」；示例 `13-chat.ts`；`harness.submission(id)`

**⭐Q2. requestId 是在哪个范围内去重的：整个 Session，还是单个 conversation？Sider Bot 应该怎样从平台消息构造 requestId？**
- 线索：spec §6（搜索 "deduplicates within one conversation"）；spec §12（搜索 "stable `requestId`"）
- 追问：同一条平台消息因为路由出错，被投到了两个 conversation，去重还能生效吗？

**⭐Q3. steer、followUp、write、`whenBusy: "reject"` 分别在什么时候用？一次 run 失败后，排在后面的消息会怎样？**
- 线索：示例 `19-inbox.ts`；README「Busy Conversations」；README「Failures and Recovery」→ Queued inputs after a failed run；`settings.afterFailedRun`
- 产出：Sider Bot 的忙碌策略表。行是场景：同一用户连发补充信息、群里其他人插话、用户说"停"、用户撤回消息；列是用哪种模式、理由。

### 能力与配置

**⭐Q4. extension、tool、hook 之间是什么关系？工具执行到一半时进程崩溃，重启后会怎样？"发消息到平台"这个工具能声明成 `replay: "safe"` 吗？**
- 线索：README「Extensions」「Tools」（搜索 `replay: "safe"`）「Tasks a restart abandons」；示例 `06-configuration.ts`
- 追问：怎样让私聊和群聊用不同的人设和工具？（README「Per-Conversation Agent」）

**⭐Q5. Bot 的记忆文档该放在哪个 scope？`session` 级文档能被其他 Session 看到吗？前台子 Agent 和后台子 Agent 有什么区别，用户按 Stop 时哪些会被取消？**
- 线索：README「Your Own State」「Abort and Subagents」；示例 `22-subagent-background.ts`；图 08 所有权树
- 追问：Sider Bot 的"后台调研 30 分钟再汇报"应该用哪一种？

### 主动性：时间和外部事件

**⭐Q6. `runtime.sleepUntil()` 和提交 `{ status: "sleeping", ... }` 有什么区别？任务睡眠期间进程在做什么？**
- 线索：spec §5.6；README「Sleeping and Waking Up」；你在 D1 看到的 `sleepy` 实验
- 追问：怎样用假时钟测试"3 天后提醒"？（README「Sleeping and Waking Up」倒数第二段，`HarnessOptions.now`）

**⭐Q7. Signal 有哪几种投递结果？signal 比 sleep 早到会怎样？平台 webhook 重试一次，第二次得到 `duplicate`，网关该返回什么？**
- 线索：spec §5.7 Delivery；README「Signals」；示例 `38-signals.ts`

**⭐Q8. 谁来校验 Signal 的发送者？**
- 线索：README「Signals」（搜索 `Nothing checks who sends a signal`）
- 这是一条重要的**边界**：durable 不管，Sider Bot 的网关必须自己做。记进能力对照表的"我们要自建"一栏。

**⭐Q9. 停泊的工具等待期间，用户按 Stop 会发生什么？审批门等待 4 小时超时，截止时间要从哪一刻算起，才不会在重启后被重新计时？**
- 线索：README「Tools that park」「Gates before a tool runs」；示例 `40-tool-waits-for-webhook.ts`、`44-approval-gate.ts`
- 追问：`cancel` 为什么必须幂等？

## 动手

**任务 1：sider-bot-sim**

```bash
run learning/day2/sider-bot-sim.ts                     # 重复的 m1 被回答了几次？
run learning/day2/sider-bot-sim.ts --crash             # 在模型回答途中崩溃
SIDER_BOT_SECOND_RUN=1 run learning/day2/sider-bot-sim.ts --crash   # 重启：之前的消息还会被回答吗？回答了几次？
```

| TODO | 验收标准 |
|---|---|
| D2-1 去重（必做） | 重复投递的 m1 不产生第二次回答；transcript 里 m1 只出现一次 |
| D2-2 忙碌策略（必做） | 按你在 Q3 写的策略表实现，在代码注释里写清规则 |
| D2-3 崩溃恢复（选做） | `--crash` 后重启，所有消息都恰好被回答一次 |

**任务 2：提醒和审批（读示例 + 改一处参数）**

```bash
run test/examples/39-ask-a-person.ts      # 问一个人，等答案或等到截止时间
run test/examples/44-approval-gate.ts     # 审批门：批准、拒绝、超时
```

每个示例**先读注释、预测输出，再运行**。然后各改一处参数，比如截止时间、Signal 发送两次、批准改成拒绝，先预测结果再运行验证。

## 当天交付

1. `answers/day2.md`：Q1–Q9
2. 忙碌策略表（Q3）
3. sider-bot-sim 的 D2-1、D2-2
4. [`capability-map.md`](capability-map.md) 填完
5. 给老板的一句进展

## 离场检测

1. 同一条平台消息被投递 3 次，其中第 2 次投递时 Bot 正在回答第 1 次。写出每次投递调用 `submit()` 的结果。
2. 用户说"3 天后提醒我"，进程在这 3 天里重启了 2 次。是什么让提醒准时触发？截止时间为什么不会漂移？
3. 列出今天学到的 3 条"durable 不管、我们必须自己做"的事。
