# pi-durable 3 天冲刺：为 Sider Bot 做技术判断

> 分支：`learn/week1`，锁定在 `main@2b51668`（durable 1.7.0）。三天内都不要和上游同步。
> 目标产品：**Sider Bot**，一个 always-on Agent，形态类似 Muse 或 Grok bot：常驻在聊天平台，多人多线程同时找它，有记忆，会主动提醒和跟进，能在后台做长任务。
> 起点：零基础。只知道 pi-durable "能做长任务"。

## 这 3 天学什么、不学什么

| 学 | 不学 |
|---|---|
| **原理**：它凭什么扛得住崩溃 | 源码的完整实现（调度器、存储内部） |
| **用法**：Sider Bot 的每项能力用 durable 的哪个 API 实现 | 编程类 Agent、Code Mode、图片等与 Sider Bot 无关的部分 |
| **边界**：它保证什么、**不保证什么**、哪些要我们自己做 | 自定义存储后端 |

为什么这样分：写代码可以交给 Codex 这类 Agent，人要负责的是判断它写得对不对。判断依靠的是原理和边界，不是源码细节。

## 3 天的终点

第 3 天下班时交出两样东西：

1. **给老板的一页结论**（[`one-pager.md`](one-pager.md)）：pi-durable 适不适合做 Sider Bot、它解决了什么、我们要自建什么、风险在哪、下一步和工期。
2. **一份 demo 审查报告**（[`demo-review.md`](demo-review.md)）：用这 3 天学到的东西，审查 Codex 生成的 always-on agent demo，指出哪些地方上线后会出问题。

## 日程

| 天 | 主题 | 主问题 | 当天产出 |
|---|---|---|---|
| [D1](day1.md) | **原理** | 进程随时会死，Bot 凭什么不丢消息、副作用不重复？ | 能画出架构图、讲清崩溃恢复；crash-lab 的 `fixed` 实验 |
| [D2](day2.md) | **用法** | Sider Bot 的核心能力，分别用 durable 的哪个能力实现？ | [`capability-map.md`](capability-map.md) 能力对照表 |
| [D3](day3.md) | **边界和决策** | 它保证什么、不保证什么？Sider Bot 该怎么搭？ | demo 审查报告 + 一页结论 |

**底线**（时间不够也不能砍）：D1 的 crash-lab、D2 的能力对照表、D3 的 spec §12 和一页结论。

## 开工前准备（D0，约 40 分钟，可以在 D1 早上做）

```bash
git clone https://github.com/yi7xx/pi-durable.git && cd pi-durable
git checkout learn/week1
node -v                        # 需要 >= 22.19.0
npm install
npm run hydrate:model-data     # 必须在 build 之前；不做会报 "Model data is missing or stale"
npm run build:offline
cd packages/durable
alias run='node --conditions=source --experimental-strip-types --no-warnings'
run test/examples/12-recovery.ts          # 最后打印 after reopen: ... counted to 5，说明环境没问题
run learning/day1/crash-lab.ts naive      # D1 的实验能跑起来
```

卡住了直接把报错发给我。

## 每天的学习循环

```
开始      读当天的文件：主问题 → 问题清单。只看问题，先别查答案
+15 分钟  把 answers/TEMPLATE.md 复制成 answers/dayN.md，给每道 ⭐ 题写下「预测」（猜错没关系，猜错才记得住）
白天      按时间表去 README、spec、示例里找证据，并动手做实验
          每题都写：答案 + 证据（文件:行号，或命令加输出）
          自己想 30 分钟还想不通，就标 ❓ 跳过，晚上我来回答
收尾      合上所有资料，做「离场检测」的 3 道题
          git push，然后告诉我「DN 完成」
晚上      我在 review/dayN.md 里批改、回答你的 ❓，并根据进度调整第二天
```

**三条规则**：
1. **先预测，再求证。** 没有证据的答案不算答案。证据的可信度：实验输出 > 测试 > spec > README。
2. **问 AI 时问概念，不让它替你想。** 问"为什么 phase 里不能 sleep"，而不是"帮我把这个报错修好"。研究表明，把思考整个交给 AI 的人学得最差，调试能力差距最大。
3. **每天给老板一句进展。** 比如 D1 结束时："原理已经搞清楚，明天出能力对照表。"

## 进度

| 天 | ⭐ 问题 | 动手 | 离场检测 | 状态 |
|---|---|---|---|---|
| D1 | 7 | crash-lab：3 个观察实验 + `fixed` | 3 | ☐ |
| D2 | 9 | sider-bot-sim：去重 + 忙碌策略；跑通提醒和审批示例 | 3 | ☐ |
| D3 | 7 | 审查 Codex demo，跑 4 个关键场景 | 3 | ☐ |

## 目录

```
learning-3day/
├── README.md            ← 你在这里：总览、准备、学习循环
├── day1.md              ← 原理：心智模型 + 崩溃恢复
├── day2.md              ← 用法：对话、Inbox、记忆、工具、持久等待
├── day3.md              ← 边界和决策：group commit、存储失败、陷阱、回复投递
├── capability-map.md    ← D2 产出：Sider Bot 需求 → durable 能力 → 我们要自建的部分
├── demo-review.md       ← D3 产出：Codex demo 审查清单
├── one-pager.md         ← D3 产出：给老板的一页结论
├── answers/TEMPLATE.md  ← 答题模板
└── review/              ← 我的批改（每天晚上更新）
```

## 复用的资料（在 `../learning/` 里，不用改动）

- **架构图**：[`../learning/diagrams/`](../learning/diagrams/README.md)，9 张 SVG，每天的文件里会指明看哪几张
- **实验代码**：`learning/day1/crash-lab.ts`（D1）、`learning/day2/sider-bot-sim.ts`（D2）
- **知识覆盖地图**：[`../learning/coverage.md`](../learning/coverage.md)。想知道某个主题算不算重点时查它；3 天版只覆盖其中标"精读"的核心部分
- `../learning/` 里原来的 5 天计划保留不动，3 天版是它的压缩版。以后需要深入某个主题（比如调度器源码），可以回到那里找对应的那一天
