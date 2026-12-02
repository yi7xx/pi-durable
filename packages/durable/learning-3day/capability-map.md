# Sider Bot 能力对照表（D2 产出）

> 每一行填三列：durable 用什么能力实现、证据在哪、还有什么要我们自己做。
> 前 5 组对应 Claude 那篇 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) 文章里的 5 个原语：event inbox、timers、memory、permissions、outbox。
> **先自己填，填完再对照** [`../learning/sider-bot-lens.md`](../learning/sider-bot-lens.md) 第 1 节的参考答案，不一致的地方记下来，晚上我来批改。

| # | 原语 | Sider Bot 需要 | durable 的能力（API / 机制） | 证据（文件:行号 / 示例） | 我们要自建 |
|---|---|---|---|---|---|
| 1 | Event inbox | 进程崩溃或发版重启时，不丢消息、不丢回答 | | | |
| 2 | Event inbox | 平台 webhook 重复投递时只回答一次 | | | |
| 3 | Event inbox | 用户在 Bot 思考时连发、插话、撤回 | | | |
| 4 | Event inbox | 多平台、多 thread 同时对话，同一 inbox 只有一个活跃 worker | | | |
| 5 | Timers | 一次性跟进："3 天后提醒我" | | | |
| 6 | Timers | 周期任务："每天早上 9 点发摘要" | | | |
| 7 | Memory | 用户指令、用户画像、任务进度 | | | |
| 8 | Memory | 长对话不爆上下文 | | | |
| 9 | Permissions | 高风险操作要人工审批，等待期间不占进程 | | | |
| 10 | Permissions | 外部回调（webhook、审批结果）的发送者鉴权 | | | |
| 11 | Permissions | 凭据不进入 Agent 环境 | | | |
| 12 | Outbox | 回答**恰好一次**送达聊天平台 | | | |
| 13 | Outbox | 控制主动消息的频率，避免打扰 | | | |
| 14 | 其他 | 副作用安全：发消息、发帖、下单不重复 | | | |
| 15 | 其他 | 后台长任务：调研 30 分钟再汇报 | | | |
| 16 | 其他 | 不停机更新人设和工具 | | | |
| 17 | 其他 | 水平扩展：用户量上来后怎么拆 | | | |
| 18 | 其他 | 可观测、成本统计 | | | |

## 填完后回答

1. 哪几行 durable **完全覆盖**，我们几乎不用做？
2. 哪几行 durable **只给了基础能力**，产品层还要做不少工作？
3. 哪几行 durable **完全不管**？
