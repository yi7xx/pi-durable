# D3：主动性——sleep、signal、park，以及回复投递

## 今日主问题

> **Sider Bot 怎么做到"主动"：3 天后提醒用户、等人工审批、等外部系统回调，而且等待期间不占进程？它的回答又怎样恰好一次送回聊天平台？**

这是和 Sider Bot 关系最大的一天。今天要回答架构问题 **A3（回复出口）**和 **A4（主动行为）**。

## 先看图

![持久等待](../diagrams/07-durable-waits.png)

![Sider Bot 参考架构（看 Outbox 部分）](../diagrams/09-sider-bot-target.png)

## 今日目标

- [ ] 写出一个能扛重启、截止时间不漂移的提醒任务
- [ ] 说出 Signal 的 5 种投递结果，以及宿主应该怎样回复发送方
- [ ] 写出一个停泊（park）的工具：等 webhook，Stop 时幂等地 cancel
- [ ] 给"高风险工具"加一个人工审批门
- [ ] 设计并实现一个**恰好一次**的回复投递方案
- [ ] 说清楚可休眠宿主（例如 Cloudflare DO）为什么必须自己管闹钟

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–09:45 | README「Sleeping and Waking Up」+ spec §5.6 | Q1、Q2、Q8 |
| 09:45–11:00 | README「Signals」+ spec §5.7；`src/signals.ts`（319 行，可以读完）；示例 38、39 | Q3、Q4 |
| 11:00–12:00 | README「Tools that park」；`src/harness/parks.ts`；示例 40、41、43；CHANGELOG 1.6.1 里 park 改为 tagged 的 Breaking Change | Q5、Q9 |
| 13:30–14:15 | README「Hooks」→ Gates before a tool runs、Work at the end of a run；spec §7.2；示例 44、46 | Q6 |
| 14:15–15:00 | **设计回复投递**（Q7），先写方案再写代码 | Q7 |
| 15:00–17:15 | **动手**：提醒 + 审批 + 投递 + 混沌测试（骨架今晚推送） | |
| 17:30 | 离场检测 + push | |
| 选读（不计入当天 7 小时） | `docs/suspendable/book.md`：signal、park、审批门的设计动机与被否决的方案（这是设计稿，以 spec.md 为准） | |

## 问题清单

### 时间

**⭐Q1. `runtime.sleepUntil()` 和提交 `{ status: "sleeping", ... }` 有什么区别？任务睡眠期间进程在做什么？`harness.wake()` 返回什么？**
- 线索：spec §5.6；README「Sleeping and Waking Up」；Day 1 的 `sleepy-fixed`
- 追问：`sleepUntil()` 的 promise 在什么时候 resolve？在醒来的时候吗？

**⭐Q2. 为什么所有打开同一个存储的进程都必须使用同一个 `now`？怎样用假时钟测试"3 天后提醒"？**
- 线索：README「Sleeping and Waking Up」倒数第二段；`HarnessOptions.now`、`setTimer`（`src/harness/types.ts`）

### 外部事件

**⭐Q3. Signal 的 5 种结果分别是什么？signal 比 sleep 早到会怎样？同一个 key 能等两次吗？**
- 线索：spec §5.7 Delivery；README「Signals」的要点列表；示例 `38-signals.ts`
- 追问：平台的 webhook 重试了一次，第二次投递得到 `duplicate`。你的网关应该给平台返回 200 还是 4xx？

**⭐Q4. 谁来校验 Signal 的发送者？Sider Bot 的网关需要做什么？**
- 线索：README「Signals」（搜索 `Nothing checks who sends a signal`）
- 产出：网关的鉴权方案，比如 HMAC 签名、按 taskId 和 key 做白名单、设置过期时间

**⭐Q5. 停泊的工具：`{ kind: "sleep" }` 和 `{ kind: "wait" }` 有什么区别？停泊期间用户按 Stop 会发生什么？进程在停泊前崩溃会怎样？**
- 线索：README「Tools that park」；示例 `40-tool-waits-for-webhook.ts`（重点）、`41-tool-polls.ts`
- 追问：`cancel` 为什么必须幂等？

**⭐Q6. 怎样给"在群里发公告"这类高风险工具加人工审批？审批等待 4 小时超时，这 4 小时要从哪一刻算起，才不会在重启后被重新计时？**
- 线索：README「Gates before a tool runs」；spec §7.2；示例 `39-ask-a-person.ts`、`44-approval-gate.ts`；Day 1 的 memo

### 回复出口（今天的核心）

**⭐Q7. assistant 的回答提交之后，怎样恰好一次地发回聊天平台？**
- 候选方案（每一种都要评估）：
  1. 宿主 watch conversation，看到新的 `pi.assistant` 就调用平台 API
  2. 宿主用 `observeCommits()` 读已经落盘的提交，再调用平台 API
  3. 用 `afterRun` hook 创建一个投递 task，在 task 里按 effect sandwich 发送
  4. 让模型调用一个 `send_message` 工具来发送
- 线索：spec §1 不变量 2、3（watch 看到的可能还没落盘）；spec §3.3 `observeCommits`；README「Work at the end of a run」（搜索 `such as delivering it`）；Day 2 Q9（工具的 replay）
- 评估维度：会不会丢、会不会重复、崩溃点在哪里、平台 API 超时或限流怎么处理、流式消息的"边打字边编辑"怎么实现
- 产出：A3 的决策 + 时序图

**⭐Q8. 可休眠的宿主（例如 Cloudflare DO）为什么要自己管理闹钟？为什么"在 submit 之前先 arm"？"早响的闹钟无害，少响的闹钟会让工作卡死"指的是什么？**
- 线索：README「Sleeping and Waking Up」里的 Durable Object 示例代码及其注释；`onWake`

**⭐Q9. 一个工具要等子 Agent 的结果，怎样做到等待期间不占进程？**
- 线索：README「Signals」最后一条（`notify`）；`SubmissionSettled`；示例 `43-subagent-waits.ts`

## 动手（骨架今晚推送到 `learning/day3/`）

| 任务 | 验收标准 |
|---|---|
| D3-1 `remind_me` 工具 | 模型调用后创建一个提醒任务；用假时钟快进 3 天，提醒以 write 或 follow-up 的形式出现在原 thread；中途重启 2 次，截止时间不变 |
| D3-2 审批门 | `post_announcement` 工具必须经过审批 Signal；超时 4 小时自动拒绝；截止时间用 memo 固定；重复的审批 Signal 返回 `duplicate` |
| D3-3 回复投递 | 实现你在 Q7 选定的方案；假的平台 API 有 30% 概率超时，并且支持幂等键 |
| D3-4 混沌测试 | 随机在 10 个位置调用 `process.exit`，循环 50 次。断言：每条用户消息恰好收到 1 条平台回复；每个提醒恰好送达 1 次；审批要么执行 1 次，要么被干净地取消 |

## 当天交付

1. `answers/day3.md`：Q1–Q9
2. A3 决策 + 时序图，A4 决策（提醒、跟进、定时摘要分别怎样建模）
3. D3-1 到 D3-4 的代码 + 混沌测试输出
4. 一页《外部副作用接入规范》草稿：幂等键、memo、cancel、Signal 鉴权、replay 声明

## 离场检测

1. 一个审批 Signal 在任务开始 sleep **之前**就到了。会怎样？如果在任务被 abort **之后**才到呢？
2. 写出你的回复投递方案里所有的崩溃点，以及每个崩溃点重启后的行为。
3. 一个 DO 实例在任务 sleep 期间被回收了。是什么让它在截止时间被唤醒？如果宿主忘了 arm 闹钟会怎样？
