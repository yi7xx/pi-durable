# 一条消息的完整旅程

```bash
cd packages/durable
alias run='node --conditions=source --experimental-strip-types --no-warnings'
run learning/lab/journey.ts               # 每一幕停下来，按回车继续
run learning/lab/journey.ts --no-pause    # 一口气跑完，约 15 秒
```

用户在飞书群里发了一句：

> @Sider Bot 明天上海会下雨吗？要是下雨，下午提醒我带伞

Bot 要做的事：查天气 → 设提醒 → 回复 → 到点发提醒。**中间进程被 kill -9 五次**，一共 6 个进程接力才把这件事做完。每个进程死后，脚本直接用 SQL 打开数据库文件，打印磁盘上真正有什么。

建议的看法：**先完整跑一遍，只看「📌 回看」；再跑一遍，逐行看 💾**。然后读这份文档，最后再回去读 spec §1 和 README。

---

## 1. 全景：6 个进程，5 次死亡

```
进程 1  webhook 到达 ─ commit: 消息+submission+generation任务+待投递 ─💀 还没回 200
           │
进程 2  飞书重发 webhook ─ 去重，0 条写入 ─ 回 200
        resume ─ generation 调模型 ─ 模型要 get_weather ─ 创建 pi.tool ─ 开始请求天气 API ─💀
           │
进程 3  open: 把死在 running 的 pi.tool 改回 pending（restarts=1）
        resume ─ get_weather 重跑（replay: safe）─ 模型要 set_reminder ─ 创建 bot.reminder（sleeping）
               ─ 模型最终回答 ─ submission done ─ 回复发到飞书 ─💀 还没从「待投递」划掉
           │
进程 4  启动时检查「待投递」─ 用同一个 uuid 补发 ─ 飞书去重 ─ 划掉
        无事可做，提醒在数据库里睡着 ─💀 发版
           │
进程 5  resume ─ 提醒到点 ─ 发到飞书 ─💀 还没记下「已完成」
           │
进程 6  open: 把死在 running 的 bot.reminder 改回 pending
        deliver 从头重跑 ─ 飞书去重 ─ 记下完成 ─ 正常退出

用户看到：1 条回复 + 1 条提醒，不多不少
```

---

## 2. 存储结构：数据库里有哪几张表

SQLite 文件里的表就这几张（建表语句在 `src/storage/sqlite/migrations.ts`）。脚本里 💾 下面每行开头的 `[方括号]` 就是表名。

| 表 | 一行是什么 | 能改吗 | 这次旅程里的例子 |
|---|---|---|---|
| `conversations` | 一个对话 | 创建后不变 | #1，这个飞书群 |
| `entries` | 对话记录里的一条 | **只追加，永不修改** | #7 用户消息、#12 模型要调工具、#14 天气结果、#21 最终回答…… |
| `submissions` | 一次投递 | 状态会变：`placed` → `done` | #8，`request_id=om_7f3a9c` |
| `tasks` | 一个任务：状态 + 存档（checkpoint）+ 崩溃次数 | **每走一步就整行更新** | #9 #15 #20 pi.generation、#13 #17 pi.tool、#18 bot.reminder |
| `documents` | 一个文档的身份：种类、属于谁 | 创建后不变 | pi.live、pi.inbox、bot.outbound…… |
| `document_revisions` | 文档内容：一个 base + 若干增量 | 追加新版本 | bot.outbound：base `{pending:[#8]}`，然后增量 `pending=[]` |
| `durable_metadata` | 下一个 ID、下一个 commit 序号 | 每次 commit 都更新 | |

两个规律：

- **所有 ID 共用一个计数器**：entry #7、submission #8、task #9、document #10……编号交错，而且永不复用（不变量 5）。
- **`entries.commit_seq` 记着这条是第几次 commit 写的**。#7 是 seq=2，#21 是 seq=27，中间那 25 次 commit 大多是任务在存档。

> `pi.live` 改了十几次，但 📦 里只显示 1 版：它是 `history: "latest"` 的文档，durable 会把旧版本合并成一个新的 base。你自己的 `bot.outbound` 也是 latest，所以能看到 base + 1 个增量。

---

## 3. 什么时候存：每一次 💾 在干什么

把进程 2、3 的 💾 按顺序排出来，就是一次完整的「模型 → 工具 → 模型」：

| # | 谁写的 | 写了什么 | 为什么要存这一次 |
|---|---|---|---|
| 1 | 你的 webhook 代码 | entry 用户消息 + submission placed + generation pending + pi.live + bot.outbound | **先记下来再干活**。这一次落盘后，消息就丢不了 |
| 2 | pi.generation | 自己 → running | 认领这个任务 |
| 3 | pi.generation | entry pi.system + checkpoint → `request` | 记下「要发什么请求」，**然后才调模型** |
| — | | 🧠 调模型（不在任何 commit 里） | 外部调用，不变量 4 |
| 4 | pi.generation | entry 模型回答（要调工具）+ 自己 → waiting + **创建** pi.tool + 花费 | 模型的回答一到就落盘。同一个 commit 创建工具任务 |
| 5 | pi.tool | 自己 → running | 认领 |
| 6 | pi.tool | checkpoint → `execute`，带着参数 | 记下「要用什么参数调工具」，**然后才执行** |
| — | | 🌐 调天气 API（不在任何 commit 里） | 外部调用 |
| 7 | pi.tool | entry 工具结果 + 自己 → terminal | 结果和「我做完了」一起写 |
| 8 | pi.generation | 自己 → running，开始下一轮 | 工具都完成了，被唤醒 |
| 9 | pi.generation | **创建**新的 generation + 自己 → terminal | 一轮一个任务，接力 |

看出规律了吗？**每次外部调用前后各有一次 💾**：

```
💾 记下「我要做 X，参数是 …」  →  做 X（调模型 / 调工具 / 发飞书）  →  💾 记下「X 的结果是 …」
```

这就是 effect sandwich（副作用三明治）。崩溃发生在哪里，重启后就从前一个 💾 接着走。

---

## 4. 什么时候恢复：新进程打开数据库时做了什么

| 进程死时任务的状态 | 新进程 `Harness.open()` 时 | `resume()` 之后 | 本次旅程里 |
|---|---|---|---|
| `pending`（还没开始） | 什么都不用做 | 直接开始跑 | 进程 2 的 generation #9 |
| `running`（做到一半） | **写一次：改回 `pending`，`restarts` + 1** | 从 checkpoint 所在 phase 的**开头**重跑 | 进程 3 的 pi.tool #13，进程 6 的 reminder #18 |
| `sleeping` | 什么都不用做 | 到点就醒；已经过点就立刻醒 | 进程 5 的 reminder #18 |
| `waiting`（等子任务） | 什么都不用做 | 子任务结束后被唤醒 | 进程 3 的 generation #9 |
| `terminal` | 不管 | 不管 | |

工具有一个特殊规则：

- 声明了 `replay: "safe"` 的工具（比如只读的 get_weather），被打断后**会重跑**。
- 没声明的工具（默认 `unsafe`），被打断后**不会重跑**。模型收到一个 `interrupted` 错误结果，由它决定怎么办。因为 durable 不知道你的工具重跑会不会出事（比如扣两次钱）。

`restarts` 连续达到 `settings.restartLimit`，任务就不再重跑，以 `restart_limit` 结束。这是为了防止一个每次都会让进程崩溃的任务无限重启。

---

## 5. 哪些是 durable 做的，哪些是我们 Bot 自己做的

这是这次旅程**最重要**的一张表，也是你给老板写结论时要用的。

| 环节 | durable 保证 | Bot 代码要自己做（`journey.ts` 里怎么做的） |
|---|---|---|
| 消息入库 | commit 原子：消息、submission、任务要么都在，要么都不在 | **入库成功之后才给飞书回 200**（`onWebhook`） |
| 重复 webhook | 同一个 `requestId` 只处理一次 | **用飞书的 `message_id` 当 requestId**，不能用随机数或时间戳 |
| 模型和工具的进度 | 每一步都存档，崩溃后接着跑 | 给只读工具声明 `replay: "safe"` |
| 回复发到飞书 | 回答一定在数据库里（submission done + entry） | **怎么发、发没发成功，durable 不管。** 我们自己维护「待投递」列表（`bot.outbound`），和用户消息在**同一个** commit 里写；每次启动都补发（`deliverReplies`） |
| 外部副作用不重复 | 不保证。phase 重跑时，副作用会再做一次 | **用重跑时不变的值当去重键**：回复用 submission ID，提醒用任务 ID |
| 提醒定时 | sleep 存在数据库里，重启后照常触发，过点立刻补 | 保证进程死了有人把它拉起来（systemd / k8s） |
| 存储故障 | 让 Session 报废，不带着脏状态继续跑 | 监控到失败后重新 `Harness.open()`（见 `bot-lab.ts` 场景 7） |

---

## 6. 动手改一改，验证你的理解

改完重新跑 `journey.ts`，先预测再看结果：

1. **删掉 get_weather 的 `replay: "safe"`。** 进程 3 里会发生什么？模型收到了什么？最后用户看到的回复会变吗？
2. **把飞书去重键改成 `` `reply-${Date.now()}` ``。** 用户会看到几条回复？
3. **把 `bot.outbound` 的写入挪到另一个单独的 commit 里**，放在 `admit` 那次 commit 之后，在两次 commit 之间加一个 `crashIf("between", ...)`，让进程 1 死在那里；再假设飞书不重发，把进程 2 里的 `onWebhook` 去掉。这条消息的回复还会发出去吗？这说明了「为什么要放在同一个 commit」？
4. **把 `REMIND_AFTER_SECONDS` 改成 2**，比进程 4 等待的时间还短。提醒会在哪个进程里发出？
5. **进程 1 改成在 `harness.commit` 里面 kill**，也就是还没落盘就死。重启后数据库里有什么？飞书重发时会怎样？

做不出来或者结果和预测不一样，把输出发给我。

---

## 7. 回到 spec §1

现在每条不变量都能对上你亲眼看到的画面：

| 不变量 | 在旅程里的哪一刻 |
|---|---|
| 1 一次 commit 是原子的 | 进程 1：5 样东西一次写进去 |
| 2 落盘之后才发布 | 每个 💾 都要等到 ✅ |
| 3 看得到的进度都已经持久化 | 每一幕的 📦 和 💾 完全对得上，内存里没有「只有界面知道」的状态 |
| 4 外部副作用不在事务里 | 🧠 🌐 📤 都在两次 💾 之间，从来不在 💾 里面 |
| 5 entry 和 ID 不可变、不复用 | entries 表只增不改；ID 一路递增 |
| 6 draft 在回调结束时作废 | `onWebhook` 和 `deliverReplies` 里，draft 只在 `harness.commit` 回调里使用 |
| 7 回调一次一个 | 所有 💾 按顺序一个接一个出现 |
| 8 存储出错 Session 就报废 | 这里没演示，见 `bot-lab.ts` 场景 7 |
