# D2：对话、Inbox、多线程、记忆、工具

## 今日主问题

> **成千上万个 thread 同时找 Sider Bot，用户还会连发、插话、重复投递。消息怎么路由、排队、去重？Bot 怎么记住事情？**

## 先看图

![一次回答的流转](../diagrams/03-run-flow.png)

![所有权树](../diagrams/08-ownership-tree.png)

![Sider Bot 参考架构（草案）](../diagrams/09-sider-bot-target.png)

## 今日目标

- [ ] 说清楚 Submission 的生命周期，以及 `wait()` 会有哪几种结局
- [ ] 给 Sider Bot 定一套**忙碌策略**（steer / followUp / write / reject），并说出理由
- [ ] 知道 requestId 去重的**作用域**和用法，能正确地把平台消息 ID 映射成 requestId
- [ ] 能给不同 thread 配置不同的人设和工具（per-conversation agent）
- [ ] 分清前台和后台子 Agent，知道 abort 时哪些会被取消
- [ ] 知道"发消息"这类工具在执行途中崩溃时会怎样（`replay`）
- [ ] 初步回答架构问题 **A1（Session 粒度）**和 **A2（消息入口）**

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–09:30 | 先跑 `learning/day2/sider-bot-sim.ts`，读懂它，记下你看到的 2 个 bug | Q7 |
| 09:30–10:30 | 示例 13、19、20 + README「Busy Conversations」+ spec §6 开头 | Q1–Q5 |
| 10:30–11:30 | README：Extensions、Tools（含 Who may call a tool）、Per-Conversation Agent、Settings；示例 06、14、29 | Q6、Q9 |
| 11:30–12:00 | README「Your Own State」+ spec §3.1；示例 10 | Q11 |
| 13:30–14:45 | README「Abort and Subagents」「Child Tasks」+ spec §5.5；示例 21、22、23、42 | Q8 |
| 14:45–15:15 | README「Compaction」「Reset and Handoff」；示例 24 | Q10 |
| 15:15–17:15 | **动手**：sider-bot-sim 的 TODO 1–4 | |
| 17:30 | 离场检测 + 更新 lens + push | |

## 问题清单

### 消息入口

**⭐Q1. `submit()` 返回什么？`wait()` 有哪几种结局？Submission 的记录存在哪里，Bot 重启后怎么找回它？**
- 线索：README Quick Start、「Persist and Resume」；示例 `13-chat.ts`；`harness.submission(id)`

**⭐Q2. requestId 是在哪个范围内去重的：整个 Session，还是单个 conversation？Sider Bot 应该怎样从平台消息构造 requestId？**
- 线索：spec §6（搜索 `requestId deduplicates`）；README「Persist and Resume」；spec §12（搜索 `stable requestId`）
- 追问：同一条平台消息因为路由出错，被投到了两个 conversation，去重还能生效吗？

**⭐Q3. steer、followUp、write、`whenBusy: "reject"`、`whenIdle: "reject"` 分别在什么时候被放置或拒绝？**
- 线索：示例 `19-inbox.ts`（先预测它的输出，再运行）；README「Busy Conversations」；spec §6 的 InboxItem
- 产出：Sider Bot 的忙碌策略表。表格的行是场景，比如同一用户连发补充信息、群里其他人插话、用户说"停"、用户撤回消息；列是用哪种模式、理由。

**⭐Q4. 一次 run 失败后（例如模型报错），排在后面的消息会怎样？这对 always-on 的 Bot 意味着什么？**
- 线索：README「Failures and Recovery」→ Queued inputs after a failed run；`settings.afterFailedRun`；spec §12 Queued items after a failed run
- 追问：Sider Bot 的 `afterFailedRun` 应该设成什么？为什么？

**⭐Q5. 输入可以带自定义 entry（例如 `chat.message`）。模型看到的是什么？UI 看到的又是什么？**
- 线索：README「Busy Conversations」最后一段；`sider-bot-sim.ts` 打印出来的 transcript

### 能力与配置

**⭐Q6. extension、section、tool、hook 之间是什么关系？怎样让私聊和群聊用不同的人设和工具？**
- 线索：README「Extensions」「Per-Conversation Agent」；示例 `06-configuration.ts`、`14-system-prompt.ts`、`26-plan-mode.ts`、`29-tool-override.ts`

**⭐Q7. `sider-bot-sim.ts` 的 `conversationFor()` 是"先查再建"。崩溃或并发时会出什么问题？`init` 回调帮你解决了哪一半，还剩哪一半？**
- 线索：README「More Conversations and Forks」（`init` 在创建的同一个 commit 里执行）；spec §12 Admission inside a commit、Read after write
- 提示：同一个新 thread 的两条消息同时到达时，单进程内和多进程分别会怎样？

**⭐Q8. 前台子 Agent 和后台子 Agent 有什么区别？用户按 Stop（`abort()`）时，哪些会被取消？父 conversation 什么时候才算 idle？**
- 线索：README「Abort and Subagents」；spec §5.5；示例 `21-subagent-foreground.ts`、`22-subagent-background.ts`
- 追问：Sider Bot 的"后台调研 30 分钟再汇报"应该用哪一种？汇报怎么回到原 thread？

**⭐Q9. 工具执行到一半时进程崩溃，重启后会怎样？`replay: "safe"` 改变了什么？"发消息到平台"这个工具能声明成 replay-safe 吗？**
- 线索：README「Tools」（搜索 `replay: "safe"`）；README「Calling tools from tools」；「Tasks a restart abandons」

### 选答

**Q10.** 自动压缩什么时候触发？每次压缩都要花一次模型调用的钱吗？压缩期间到达的编辑会丢吗？（README「Compaction」；spec §12 Compaction spend、Heads and edits during compaction；示例 24）

**Q11.** Bot 的记忆文档该用什么 scope？`session` 级文档在 fork 时会怎样？conversation 级文档的 `fork: "initial"` 和 `"current"` 怎么选？（README「Your Own State」；spec §3.1）

## 动手：sider-bot-sim

```bash
run learning/day2/sider-bot-sim.ts                     # 先读输出：重复的 m1 被回答了几次？
run learning/day2/sider-bot-sim.ts --crash             # 在模型回答途中崩溃
SIDER_BOT_SECOND_RUN=1 run learning/day2/sider-bot-sim.ts --crash   # 重启：之前的消息还会被回答吗？回答了几次？
```

| TODO | 验收标准 |
|---|---|
| D2-1 去重 | 重复投递的 m1 不产生第二次回答；transcript 里 m1 只出现一次 |
| D2-2 忙碌策略 | 按你在 Q3 写的策略表实现；在代码注释里写清规则 |
| D2-3 崩溃恢复 | `--crash` 后重启，所有消息都恰好被回答一次（可以和 D2-1 一起验证） |
| D2-4 路由竞态 | 用 `Promise.all` 同时为同一个新 thread 发两条消息，最终只有一个 conversation |
| D2-5（选做）| 加一个后台调研工具 `research`，调研结果以 follow-up 的形式回到原 thread |

## 当天交付

1. `answers/day2.md`：Q1–Q9
2. Sider Bot 忙碌策略表（Q3）
3. `sider-bot-sim.ts` 的 TODO 1–4
4. `sider-bot-lens.md` 的 D2 小节：A1、A2 的初步结论
5. 一张所有权树图：conversation → generation → tool → 子 conversation → …，标出 background 边界

## 离场检测

1. 同一条平台消息被投递 3 次，其中第 2 次投递时 Bot 正在回答第 1 次。写出每次投递调用 `submit()` 的结果。
2. 一个 tool 没有声明 `replay`，执行到一半时进程崩溃。重启后模型会看到什么？
3. 用户按了 Stop。一个前台子 Agent 和一个 `background: true` 的子任务分别会怎样？
