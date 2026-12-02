# D5：陷阱、存储、托管 → Sider Bot 架构方案 v1 + POC

## 今日主问题

> **Sider Bot 怎么部署、分片、升级和运维？哪些坑会咬到我们？上线前需要先证明什么？**

今天要回答 **A5（部署形态）**和 **A6（运维与演进）**，并把一周的结论整理成方案。

## 先看图

![Sider Bot 参考架构（今天用你的结论改写它）](../diagrams/09-sider-bot-target.svg)

## 今日目标

- [ ] 把 spec §12 的所有条目按"和 Sider Bot 的相关程度"分成三类
- [ ] 为 Sider Bot 选定存储后端和托管形态，并说出代价
- [ ] 写出存储失败后的恢复代码
- [ ] 制定版本策略：锁定版本、扩展升级、task 和 doc 的版本迁移
- [ ] 列出告警信号和成本控制点
- [ ] 完成架构方案 v1，并演示 POC

## 时间表

| 时间 | 内容 | 对应问题 |
|---|---|---|
| 09:00–10:15 | spec §12 API footguns，逐条分类 | Q1 |
| 10:15–11:00 | spec §10、§10.1、§11、§13；README「Storage」「Errors」 | Q2、Q3、Q6 |
| 11:00–11:30 | spec §3.6 Versions and migrations；README「Failures and Recovery」→ Reports；CHANGELOG（看最近 3 个版本的 Breaking Changes） | Q5 |
| 11:30–12:00 | README「Usage and Cost」、spec §8.6、§8.7；README 开头的 telemetry 部分（搜索 `pi.durable.`） | Q7、Q8 |
| 13:30–15:00 | **写架构方案 v1**（模板见下） | |
| 15:00–17:00 | **POC**：在 Day 2 和 Day 3 的代码基础上拼装（范围见下） | |
| 17:00–17:30 | 演示彩排 + 离场检测 + push | |

## 问题清单

**⭐Q1. spec §12 的每一条，对 Sider Bot 来说属于哪一类：①必须写进团队规范；②了解即可；③不相关？**
- 产出：一张表，列为"条目、类别、在 Sider Bot 里会怎样踩到、规避办法"
- 提示：Writing to a busy conversation、Queued items after a failed run、Double-counted subagent spend 这几条，对多人群聊尤其相关

**⭐Q2. SQLite、JSONL（`fsync` 开或关）、Cloudflare DO SQLite 三种后端，分别保证什么？断电时会丢什么？哪一种适合"长期运行的 Agent"？**
- 线索：README「Storage」表格（注意 JSONL 那一行的最后一句）；spec §11

**⭐Q3. Harness 因存储错误失败后，宿主应该怎样恢复？写出代码。**
- 线索：README「Errors」（`harness.closed`）；`onReport` 中的 `storage_failed`；Day 4 Q3
- 要求：代码里包含重建 Harness、调用 `resume()`、网关重放未确认的消息（依靠 requestId 去重）

**⭐Q4. 给 Web 控制台或运营后台加一个"只读观察者"，需要注意什么？为什么 JSONL 要在两个地方都设置 readOnly？**
- 线索：README「Persist and Resume」第二段；README「Storage」中关于 readOnly 的段落

**⭐Q5. Sider Bot 发布新版本时：task 的 `version` 加 1 需要做什么？doc 的 `version` 加 1 呢？如果线上还有旧版本的任务在睡眠（例如 3 天后的提醒）怎么办？**
- 线索：spec §3.6；`defineTask` 的 `version`（以及 migrate，见 `src/types.ts` 中的 `TaskDefinition`）；README Reports 里的 `task_outdated`、`migration_failed`
- 产出：发布检查清单

**⭐Q6. spec §13 的非目标里，哪些会直接约束 Sider Bot 的架构？**
- 提示：重点看 CRDT/offline multi-writer merge 和 forced termination of non-cooperative extension code 这两条。后者意味着一个卡死的工具会怎样？

**⭐Q7. 成本：怎样按用户或 thread 统计花费？哪些情况会多花钱，或者把钱算重？**
- 线索：README「Usage and Cost」；spec §12 Compaction spend、Double-counted subagent spend；`harness.usage()`

**⭐Q8. 上线后你会配置哪些告警？**
- 线索：README「Failures and Recovery」→ Reports 的所有 `kind`；telemetry 的 span 和 metric 名称
- 产出：告警表，列为"信号、阈值、含义、处理手册"

## 架构方案 v1 模板（写到 `learning/sider-bot-architecture.md`）

```markdown
# Sider Bot on pi-durable：架构方案 v1

1. 目标与范围：always-on Agent 的能力清单（引用 lens 第 1 节），MVP 做哪些、不做哪些
2. 总体架构图：平台适配层 → 网关（鉴权、去重、路由）→ Session 分片 → Harness → 工具和外部系统；回复投递链路
3. A1 Session 粒度与分片：选择、理由、跨 Session 记忆方案
4. A2 消息入口：requestId 规则、忙碌策略表、afterFailedRun 设置
5. A3 回复出口：投递方案、时序图、所有崩溃点分析
6. A4 主动行为：提醒、跟进、定时摘要的建模；频控
7. A5 部署形态与存储：常驻 Node 还是 DO；单写者怎样保证（租约、锁、路由）；备份
8. A6 运维与演进：版本锁定、发布检查清单、告警表、恢复手册
9. 扩展和工具开发规范：effect sandwich、幂等键、memo、replay、cancel、命名前缀、禁止在回调里做 I/O
10. 安全：Signal 和 webhook 鉴权、工具权限、审批门
11. 成本：统计口径、压缩策略、子 Agent 预算
12. 风险清单（来自 §12、§13、Experimental 状态）及应对
13. POC 结论：证明了什么、没证明什么、下一步
```

## POC 范围（最小可演示）

要演示的场景："Alice 在私聊里让 Bot 3 天后提醒她，同时在群里让 Bot 发公告（需要审批）。期间进程被杀了 5 次。"

| 能力 | 来源 | 演示时怎样证明 |
|---|---|---|
| 多 thread 路由 + 去重 | D2-1、D2-4 | 重复投递只得到 1 次回答 |
| 忙碌策略 | D2-2 | 连发的消息按策略被合并或插入 |
| 提醒 | D3-1 | 假时钟快进 3 天后，提醒恰好送达 1 次 |
| 审批门 | D3-2 | 批准后执行 1 次；超时则拒绝 |
| 回复投递 | D3-3 | 平台侧每条消息恰好收到 1 条回复 |
| 崩溃韧性 | D3-4 | 混沌测试 50 轮全部通过 |
| 存储失败恢复 | Q3 | 注入一次存储错误，自动重建后继续 |

## 当天交付

1. `answers/day5.md`：Q1–Q8
2. `learning/sider-bot-architecture.md`：架构方案 v1
3. POC 代码 + 演示脚本（一条命令能跑完）
4. 15 分钟分享提纲：5 个核心机制 + 架构方案 + POC 演示

## 离场检测（也是这一周的结业题）

1. 用 5 句话向 CTO 解释：为什么选择（或者不选择）pi-durable 做 Sider Bot 的运行时。
2. 列出 Sider Bot 上线前必须自己补齐、而 pi-durable 不提供的 5 项能力。
3. 如果 pi-durable 下个版本又有 Breaking Change，你的升级流程是什么？
