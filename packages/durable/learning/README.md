# pi-durable 一周冲刺：为 Sider Bot 做准备

> **2026-12-03 起改为按 demo 学，从 [`demos/`](demos/README.md) 开始。** 下面的原计划保留，作为参考题库。

> 分支：`learn/week1`，锁定在 `main@2b51668`（2026-12-02，`@earendil-works/pi-durable` 1.7.0 + Unreleased）。整周都不要和上游同步。
> 目标产品：**Sider Bot**，一个永远在线（always-on）的 Agent，形态类似 Muse 或 Grok bot：常驻在聊天平台，多人多线程同时找它，有记忆，会主动提醒和跟进，能在后台做长任务。
> 学习方式：**带着问题找答案**。每天先读问题、写下预测，再到 spec、示例、源码和实验里找证据。

## 一周终点

到周五下班，你应该能做到：

1. **会用**：不看文档写出一个能扛崩溃的 Bot，具备多线程对话、去重、忙碌策略、提醒、等 webhook、后台任务。
2. **讲得清**：用 15 分钟向团队讲清 pi-durable 的 5 个核心机制，包括为什么这样设计、代价是什么：
   - commit-before-show
   - 单写者 mutation line + group commit
   - phase 状态机和 effect sandwich
   - 持久等待（sleep、signal、park）
   - 所有权树
3. **能决策**：交出一份《Sider Bot on pi-durable 架构方案 v1》和一个能演示的 POC。

## 一图看懂

![pi-durable 整体架构](diagrams/01-architecture.png)

共 9 张架构图，见 [diagrams/](diagrams/README.md)。durable 的每一部分在哪天学、学到什么程度，见 [coverage.md](coverage.md)。

## 目录

```
learning/
├── README.md                 ← 你在这里：总览和工作流程
├── sider-bot-lens.md         ← 用 Sider Bot 的视角看 pi-durable：能力对照表 + 一周要回答的设计问题
├── coverage.md               ← 知识覆盖地图：README / spec / 示例 / 源码，每一项在哪天学、学到什么程度
├── diagrams/                 ← 9 张架构图（PNG + SVG）
├── day1/README.md            ← 心智模型 + 崩溃恢复
├── day1/crash-lab.ts         ← 崩溃实验室（可运行）
├── day2/README.md            ← 对话、Inbox、多线程、记忆、工具
├── day2/sider-bot-sim.ts     ← Sider Bot 最小模拟器（可运行，带 TODO）
├── day3/README.md            ← 主动性：sleep / signal / park / 回复投递
├── day4/README.md            ← 内核：提交线、group commit、调度器
├── day5/README.md            ← 陷阱、存储、托管、架构方案 + POC
├── answers/TEMPLATE.md       ← 答题模板
└── review/                   ← 我的批改和第二天的调整（每天晚上更新）
```

Day 3–5 的代码骨架我会在前一天晚上根据你的进度推上来，问题清单已经全部写好。

## D0：开工前准备（约 40 分钟）

```bash
git clone https://github.com/yi7xx/pi-durable.git && cd pi-durable
git checkout learn/week1
node -v                        # 需要 >= 22.19.0
npm install
npm run hydrate:model-data     # 不做这一步，build 会报 "Model data is missing or stale"
npm run build:offline          # 构建依赖包（pi-ai 等），示例运行时要用到它们的 dist
cd packages/durable
node --conditions=source --experimental-strip-types test/examples/12-recovery.ts   # 最后打印 counted to 5 就说明环境没问题
node --conditions=source --experimental-strip-types learning/day1/crash-lab.ts naive
```

> 以上步骤我已经在 Linux + Node 24 上跑通。下文用 `run` 代替 `node --conditions=source --experimental-strip-types`，建议在 shell 里加一个 alias：
> `alias run='node --conditions=source --experimental-strip-types --no-warnings'`

## 每天的学习循环

```
08:30  读当天 README：目标 → 主问题 → 问题清单（只读问题，不查答案）
08:45  在 answers/dayN.md 里给每个 ⭐ 问题写「预测」（猜错没关系，猜错才记得住）
09:00  按时间表找证据：spec / 示例 / 源码 / 实验
       每个问题都要填：答案 + 证据（文件:行号 或 实验输出）
       卡住 30 分钟就标 ❓ 跳过
17:30  做「离场检测」：合上所有资料，写 3 道题的答案
17:45  更新 sider-bot-lens.md 的「设计决策」小节
18:00  git push，然后告诉我「DN 完成」
晚上   我在 review/dayN.md 里批改，回答你的 ❓，并据此调整第二天的内容
```

**规则**：
- 先预测，再求证。没有证据的答案不算答案。
- 证据的优先级是：**实验输出 > 测试用例 > spec > 源码注释 > README**。README 写得最友好，但最不精确。
- 看到 spec 里的 MUST/never/only 一类措辞，先问自己：违反了会怎样？能不能写个实验让它出错？

## 进度表

| 天 | 主问题 | ⭐ 问题 | 动手 | 离场检测 | 状态 |
|---|---|---|---|---|---|
| D1 | Bot 进程随时会死，凭什么不丢消息、不重复执行副作用？ | 8 | crash-lab 5 个实验 | 3 | ☐ |
| D2 | 成千上万个 thread 同时找 Bot，消息怎么路由、排队、记住？ | 9 | sider-bot-sim TODO 1–4 | 3 | ☐ |
| D3 | Bot 怎么"主动"：3 天后提醒、等审批、等外部系统回调？ | 9 | 提醒 + 审批 + 回复投递 + 混沌测试 | 3 | ☐ |
| D4 | 单写者为什么还能高吞吐？调度器怎么保证"决策只执行一次"？ | 8 | 断点跟读 + mini-durable（选做） | 3 | ☐ |
| D5 | Sider Bot 怎么部署、分片、运维？哪些坑会咬我们？ | 8 | 架构方案 v1 + POC | 3 | ☐ |

**底线**（时间不够也不能砍）：D1 的 crash-lab、D3 的回复投递和混沌测试、D4 的 group commit、D5 的 §12 和架构方案。
