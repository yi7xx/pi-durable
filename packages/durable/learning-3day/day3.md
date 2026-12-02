# D3：边界和决策——它保证什么、不保证什么？Sider Bot 该怎么搭？

## 今日主问题

> **pi-durable 保证什么、不保证什么？Codex 生成的 demo 哪些地方上线后会出问题？Sider Bot 该不该用它、怎么用？**

上午补齐最后几块原理和边界，下午**用学到的东西审查 Codex demo**，最后写给老板的一页结论。

## 先看图

![group commit](../learning/diagrams/04-group-commit.svg)

![Sider Bot 参考架构（草案）](../learning/diagrams/09-sider-bot-target.svg)

图 09 是我根据分析画的草案，今天用你的结论检验它：哪里对、哪里要改。

## 今日目标

- [ ] 讲清楚单写者为什么还能高吞吐（group commit 的原理，不读源码）
- [ ] 讲清楚存储失败后为什么要重开整个 Session
- [ ] 把 spec §12 的陷阱按"和 Sider Bot 的相关程度"分类
- [ ] 选定回复投递方案，说清它的崩溃点
- [ ] 决定 Session 怎么切分（按用户、按 thread，还是别的）
- [ ] 完成 demo 审查和一页结论

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–09:45 | `docs/group-commit.md` §1 Problem、§2 Semantics、§4 The line（只看文字，跳过实现细节）；对照图 04 | Q1 |
| 09:45–10:30 | spec §10.1 Failures；README「Storage」「Errors」；spec §13 Non-goals | Q2、Q3 |
| 10:30–11:30 | spec §12 API footguns，逐条分类 | Q4 |
| 11:30–12:00 | 回复投递：README「Work at the end of a run」；评估 4 个方案 | Q5 |
| 13:30–15:30 | **审查 Codex demo**：按 [`demo-review.md`](demo-review.md) 逐项检查，跑 4 个关键场景 | |
| 15:30–16:00 | Session 切分决策 | Q6、Q7 |
| 16:00–17:00 | 写 [`one-pager.md`](one-pager.md) | |
| 17:00–17:30 | 演示彩排 + 离场检测 + push | |

## 问题清单

**⭐Q1. 每个 Session 只有一个写者、一条提交线，为什么还能高吞吐？一个 commit 读到另一个"已执行但还未发布"的 commit 写过的 key 时，为什么要等？**
- 线索：spec §1 不变量 7；`docs/group-commit.md` §1、§4.1、§4.2；图 04
- 只要能讲清原理：回调一个个串行执行，存储写入批量重叠进行，结果按顺序发布。

**⭐Q2. 存储失败之后，为什么整个 Session 必须重开，而不是只重试那一个 commit？重开后怎样确认失败前那条用户消息有没有被接收？**
- 线索：spec §1 不变量 8；spec §10.1 Failures；README「Errors」
- 提示：requestId

**⭐Q3. SQLite、JSONL、Cloudflare DO SQLite 三种存储，分别保证什么？断电时会丢什么？spec §13 的非目标里，哪些直接约束 Sider Bot 的架构？**
- 线索：README「Storage」的表格（注意 JSONL 那一行的最后一句）；spec §11；spec §13（重点看多写者合并和强制终止扩展代码这两条）
- 追问：不支持多写者合并，意味着 Sider Bot 水平扩展时必须保证什么？

**⭐Q4. spec §12 的每一条，对 Sider Bot 来说属于哪一类：①必须写进团队规范；②了解即可；③不相关？**
- 产出：一张表，列为"条目、类别、在 Sider Bot 里会怎样踩到、规避办法"
- 提示：Writing to a busy conversation、Queued items after a failed run、Double-counted subagent spend 这几条，对多人群聊尤其相关

**⭐Q5. assistant 的回答提交之后，怎样恰好一次地发回聊天平台？评估下面 4 个方案：**
1. 宿主 watch conversation，看到新的 `pi.assistant` 就调用平台 API
2. 宿主用 `observeCommits()` 读已经落盘的提交，再调用平台 API
3. 用 `afterRun` hook 创建一个投递 task，在 task 里按 effect sandwich 发送
4. 让模型调用一个 `send_message` 工具来发送
- 线索：spec §1 不变量 2、3（watch 看到的可能还没落盘）；README「Work at the end of a run」（搜索 `such as delivering it`）；D1 的 effect sandwich；D2 Q4 的 replay
- 评估维度：会不会丢、会不会重复、崩溃点在哪里、平台 API 超时怎么处理

**⭐Q6. Sider Bot 的 Session 应该怎样切分：一个用户、一个 thread、一个工作区，还是全局一个？**
- 依据：Q1 的单写者吞吐；Q3 的"不支持多写者合并"；D2 Q5 的"session 级文档只在本 Session 内可见"（跨 thread 的记忆怎么办）
- 对照：Claude 那篇 always-on agents 文章建议"从每个用户一个 inbox 开始，需要更多并行时再拆"
- 产出：选择、理由、放弃的方案、风险

**⭐Q7. 列出 Sider Bot 上线前必须自己补齐、而 pi-durable 不提供的能力。**
- 来源：D1–D3 各题里标出的"边界"
- 这份清单直接进入一页结论的"需要自建的部分"

## 下午：审查 Codex demo

按 [`demo-review.md`](demo-review.md) 进行：
1. 先通读 demo 代码，回答清单第 1 部分的结构问题（约 30 分钟）
2. 再跑第 2 部分的 4 个关键场景，记录实际结果（约 1.5 小时）

> 这是检验这 3 天学得怎么样的最好方式：你能不能在 AI 写的代码里，找出它在崩溃、重复、并发时的问题。

## 当天交付

1. `answers/day3.md`：Q1–Q7
2. spec §12 分类表（Q4）
3. `demo-review.md` 填完
4. `one-pager.md` 填完
5. 演示：demo 跑一遍，加上你发现的问题和修改建议

## 离场检测（也是这 3 天的结业题）

1. 用 5 句话向老板解释：为什么选择（或者不选择）pi-durable 做 Sider Bot 的运行时。
2. 列出 pi-durable **保证**的 3 件事和**不保证**的 3 件事。
3. 如果 pi-durable 下个版本有 Breaking Change，你的升级流程是什么？
