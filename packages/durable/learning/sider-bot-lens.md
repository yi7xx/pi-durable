# 用 Sider Bot 的视角看 pi-durable

> 这份文档全周都会用到：每天学完，就在第 3 节"设计决策"里补上当天的结论。到 D5，它就是架构方案的骨架。

## 1. Always-on Agent 的能力需求 → pi-durable 提供什么

| # | Sider Bot 需要 | pi-durable 里对应的机制 | 在哪天学 | 还需要我们自己做的 |
|---|---|---|---|---|
| 1 | 进程崩溃或发版重启时，不丢消息、不丢回答 | commit-before-show、Submission、`resume()` | D1 | 无 |
| 2 | 平台 webhook 重复投递时只回答一次 | `requestId` 去重 | D2 | 选好平台消息 ID 和 requestId 的映射规则 |
| 3 | 用户在 Bot 思考时连发、插话、撤回 | Inbox：steer / followUp / write / withdraw | D2 | 定义 Bot 的忙碌策略 |
| 4 | 多平台、多 thread 同时对话 | 一个 conversation 对应一个 thread，Session 里有多个 conversation | D2 | thread→conversation 路由、跨 Session 路由 |
| 5 | 长期对话不爆上下文 | compaction、reset/handoff | D2、D5 | 压缩策略和成本预算 |
| 6 | 记忆（用户偏好、事实） | Document：session / conversation / task 三种 scope | D2 | 跨 Session 的全局记忆、检索 |
| 7 | 主动行为：提醒、定时、跟进 | sleeping task、`sleepUntil`、`onWake` | D3 | 产品层的"主动消息"策略和频控 |
| 8 | 等外部事件：webhook、人工确认、外部任务完成 | Signal、parked tool、`notify` | D3 | 网关鉴权（Signal 不检查发送者） |
| 9 | 后台长任务（调研、生成报告） | background 子 Agent、child task、所有权树 | D2、D3 | 并发上限、配额 |
| 10 | 副作用安全（发消息、发帖、下单） | effect sandwich、memo、`replay` 策略 | D1、D3 | **回复投递 outbox**、平台幂等 |
| 11 | 不停机更新人设和工具 | Registry reload、扩展按名字解析 | D2 | 发布流程、灰度 |
| 12 | 可观测、成本 | `onReport`、telemetry、`usage()` | D5 | 告警、计费、看板 |
| 13 | 托管：常驻进程或可休眠实例 | 常驻 Node；或 `onWake` + 闹钟（例如 Cloudflare DO） | D3、D5 | 选型 |
| 14 | 水平扩展 | 每个 Session 单写者，**不支持多写者合并**（spec §13） | D4、D5 | **Session 分片方案** |

## 2. 一周要回答的 6 个架构问题

每个问题都标了"在哪天可以回答"。答案写在第 3 节。

- **A1 Session 粒度**（D2 开始想，D4 定下来）：一个 Session 对应一个用户？一个 thread？一个工作区？还是全局只有一个？
  要考虑的约束：单写者、单条提交线的吞吐、跨 thread 共享记忆（session 级文档只在同一个 Session 内可见）、存储大小、休眠和唤醒的粒度。
- **A2 消息入口**（D2）：平台 webhook → 网关 → 路由到哪个 Session 的哪个 conversation？requestId 怎么定？忙碌策略是什么？
- **A3 回复出口**（D3）：assistant 的回答提交之后，怎样**恰好一次**发回平台？靠 watch？`observeCommits()`？还是一个投递任务（outbox）？平台的 API 超时了怎么办？
- **A4 主动行为**（D3）：提醒、跟进、定时摘要分别用什么建模？进程休眠时谁来唤醒？
- **A5 部署形态**（D5）：常驻 Node + SQLite，还是 Durable Object 一类的可休眠实例？怎么保证单写者？
- **A6 运维与演进**（D5）：版本锁定、扩展升级（task version 和 migrate）、存储失败后怎么重开、告警看哪些信号？

## 3. 设计决策记录（每天补充）

> 格式：**决策**、**理由（含证据）**、**放弃的方案**、**风险**。

### D1
- （例）所有对外副作用必须走 effect sandwich：先在 checkpoint 里持久化幂等键，再调用外部系统，最后提交结果。证据：crash-lab 的 naive 和 fixed 两个实验。

### D2
-

### D3
-

### D4
-

### D5
-
