# 架构图

9 张 SVG 都根据本分支 `2b51668` 的 spec、README 和源码绘制。GitHub 可以直接预览，VS Code 里也可以打开。

**用法**：先看图、对着图提问，再去读当天的资料。读完之后**合上图，自己重画一遍**，画不出来的地方就是还没懂的地方。

| 图 | 内容 | 配合 | 读完要能回答 |
|---|---|---|---|
| [01 整体架构](01-architecture.svg) | 宿主、Harness、Session、Storage 四层 | D1 开始前 | 宿主调用的每个 API 落在哪一层？为什么所有写入都要经过 Session？ |
| [02 数据模型](02-data-model.svg) | Session 里的 conversation、entry、document、task、submission | D1 | entry 和 document 分别适合存什么？ |
| [03 一次回答的流转](03-run-flow.svg) | submit → inbox → generation → 模型 → tool → answer | D1 下午、D2 | 在每个箭头处崩溃，重启后分别会发生什么？ |
| [04 group commit](04-group-commit.svg) | 提交线、writer 合批、按序发布 | D4 | B 为什么要等？C、D 为什么不用等？ |
| [05 Task 状态机](05-task-state-machine.svg) | 6 种状态、5 种结局、恢复与 restarts | D1 | 每条边分别由谁触发：phase、调度器，还是 open？ |
| [06 Effect sandwich](06-effect-sandwich.svg) | 意图 → 副作用 → 结果，以及两个崩溃点 | D1 crash-lab | naive 写法错在哪里？ |
| [07 持久等待](07-durable-waits.svg) | sleep、signal、wait、park，以及 onWake | D3 | 审批等待的 4 小时里，进程在做什么？ |
| [08 所有权树](08-ownership-tree.svg) | 结构化并发、abort 传播、background 边界 | D2 | 用户按 Stop 时，哪些节点会被取消？ |
| [09 Sider Bot 参考架构](09-sider-bot-target.svg) | 网关、Session 分片、Outbox、自建部分 | D2–D5 | **这是草案**。到 D5 时，请用你的结论修改它 |

> 图里的结论都可以在 spec 或 README 里找到出处。如果你发现图和 spec 对不上，**以 spec 为准**，并记在 `answers/` 里，我来修图。
