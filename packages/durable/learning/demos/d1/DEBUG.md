# D1 调试指南

demo 都是**直接跑 `src/` 下的 TypeScript 源码**（`--conditions=source --experimental-strip-types`），不是编译后的 dist。所以你在 `src/` 里下的断点会直接命中，行号就是文件里的行号，不需要 sourcemap。

## 配调试器（任选一种）

### 方式 A：VS Code 的 JavaScript Debug Terminal（推荐，零配置）

1. VS Code 打开仓库根目录。
2. `Cmd+Shift+P` → `Debug: JavaScript Debug Terminal`，会开一个新终端。
3. 在这个终端里启动：
   ```bash
   cd packages/durable
   node --conditions=source --experimental-strip-types --no-warnings learning/demos/d1/server.ts
   ```
4. 它会自动附加到 `server.ts` **和它 fork 出来的每一个 Bot 进程**。Bot 被 kill -9、自动重启后，新进程也会被自动附加，断点继续有效。

界面上的「调试」下拉框在这种方式下保持「关」即可。

### 方式 B：附加到端口（Chrome DevTools 或 VS Code attach）

1. 正常启动 `server.ts`，在界面顶栏把「调试」改成：
   - `--inspect`：Bot 进程正常跑，你随时附加
   - `--inspect-brk`：Bot 进程**停在第一行**等你附加。想调 `Harness.open()` 里的恢复过程，选这个
2. 点 💀 kill -9 一次，让 Bot 带着调试参数重启。
3. 附加到 `localhost:9230`：
   - Chrome：打开 `chrome://inspect` → Configure 里加 `localhost:9230` → 点 inspect
   - VS Code：把下面这段放进你本地的 `.vscode/launch.json`（`.vscode/` 在 `.gitignore` 里，所以没有替你提交），然后启动「Attach Bot」：
     ```json
     {
       "version": "0.2.0",
       "configurations": [
         { "type": "node", "request": "attach", "name": "Attach Bot", "port": 9230, "restart": true, "skipFiles": ["<node_internals>/**"] }
       ]
     }
     ```
     `"restart": true` 让它在 Bot 被 kill、重启后自动重新附加。

> **调试器停在断点时，Bot 是冻结的**：不会回 200、不会写盘。监督进程和界面照常工作。这时点 💀 kill -9 也可以，正好模拟「卡在这一步时进程死了」。

## 5 个断点

每个断点：**先读「停下来看什么」，在调试器里找到对应的变量，再回答 ❓**。按顺序走，每个都配好了用什么消息、要不要勾崩溃点。

---

### 断点 1：消息入库（Bot 代码 → durable 的入口）

| | |
|---|---|
| 位置 | `learning/demos/d1/bot.ts:215`，`const id = await harness.commit(...)` 这一行 |
| 再加一个 | `src/harness/submissions.ts:230`，`const existing = await tx.submissionByRequest(...)` |
| 操作 | 清空重来 → 发「你好」→ 停在 bot.ts:215 后，按 F11 单步进入，或者直接 F5 跑到 submissions.ts:230 |
| 停下来看什么 | `draft`（你交给 durable 的东西）、`draft.requestId`、单步越过后 `existing` 的值 |

❓ D1-B1-a 第一次停在 submissions.ts:230 时 `existing` 是什么？
❓ D1-B1-b 在消息上点「重发 webhook」，再停到这里，`existing` 变成了什么？接下来函数从哪一行返回？这次 commit 写盘了吗（时间线里有没有新的 💾）？

---

### 断点 2：写盘（durable → SQLite 的出口）

| | |
|---|---|
| 位置 | `src/session/writer.ts:173`，`result = await this.#host.commit(` |
| 操作 | 发「你好」。每一次 commit 都会停在这里，按 F5 一次次放行 |
| 停下来看什么 | `stored.map((part) => part.writes)`：这次要写进存储的全部内容，就是界面里 💾 下面那几行的原始数据。`stored.length` 是这一批合并了几个 commit |

❓ D1-B2-a 停在这里时，看一眼界面的数据库栏：这次的写入已经出现在表里了吗？放行（F5）之后呢？这说明了 spec §1 不变量 2 的哪一句？
❓ D1-B2-b 停在这里的时候点 💀 kill -9。重启后，这次 commit 的内容在数据库里吗？

> 这个断点会命中非常多次。看完两三次就可以把它禁用掉。

---

### 断点 3：每一个 phase 从这里开始跑

| | |
|---|---|
| 位置 | `src/harness/scheduler.ts:2344`，`await erased(state.task).phases[checkpoint.phase]!(task, runtime, invocation.context);` |
| 条件断点（推荐） | 右键 → Edit Breakpoint → 条件写 `task.kind !== "pi.generation"`，只看工具和提醒任务 |
| 操作 | 发「天气 + 提醒」 |
| 停下来看什么 | `task.kind`、`task.id`、`checkpoint.phase`、`task.state.checkpoint` 的完整内容、`task.restarts` |

❓ D1-B3-a 按命中顺序，列出 `(task.kind, checkpoint.phase)`。和 T2-a 你画的接力图对得上吗？
❓ D1-B3-b 所有任务（包括 pi.generation、pi.tool、你自己写的 bot.reminder）都从这**一行**开始执行。scheduler 是怎么知道该调哪个函数的？（看 `phases[checkpoint.phase]`）这说明 checkpoint 里**必须**存什么？

---

### 断点 4：恢复（新进程打开数据库时）

| | |
|---|---|
| 位置 | `src/harness/scheduler.ts:509`，`const restarts = (record.restarts ?? 0) + 1;` |
| 操作 | 勾选崩溃点「④ 天气 API 请求中」→ 发「天气 + 提醒」→ Bot 死掉、自动重启 → 新进程停在这里 |
| 方式 B 的用户 | 先把调试改成 `--inspect-brk`，否则新进程可能在你附加之前就跑过这一行了 |
| 停下来看什么 | `record`（从数据库里读出来的、上次死在 running 的任务）、`record.state.checkpoint`、`record.restarts` |

❓ D1-B4-a 停在这里的 `record` 是哪个任务？它的 checkpoint 是什么？
❓ D1-B4-b 往上看第 496–499 行：它扫描了哪些状态的任务？为什么只有 `running` 的会走到第 509 行？`sleeping` 和 `waiting` 的任务在这里被怎么处理？
❓ D1-B4-c 对照 spec.md 第 2588–2590 行「A close is not a crash」：如果是正常 `close()` 而不是 kill -9，这里还会命中吗？

---

### 断点 5：被打断的工具，重跑还是不重跑

| | |
|---|---|
| 位置 | `src/harness/tool.ts:243`，`if (replay === "safe" && tool?.replay === "safe") {` |
| 操作 | 同断点 4（勾「④」，发「天气 + 提醒」），恢复后会停在这里 |
| 停下来看什么 | `replay`（崩溃前存进 checkpoint 的）、`tool?.replay`（现在注册的工具声明的）、`task.state.checkpoint.arguments` |

❓ D1-B5-a 为什么要同时检查**两个** replay：checkpoint 里存的那个，和现在工具声明的那个？只检查一个会有什么问题？（提示：Bot 升级后，工具的声明可能变了）
❓ D1-B5-b 做完 T5 第 1 题（改成 `"unsafe"`）再走一遍：这次进了哪个分支？往下看第 262–266 行，模型收到的是什么？

---

## 进阶断点（有余力再看）

| 位置 | 看什么 |
|---|---|
| `src/harness/generation.ts:293` | 勾「③ 模型请求进行中」。重启后 `task.restarts` 不是 undefined，于是走 `interrupted()`，而**不是**直接重发请求。为什么不直接重发？（spec §8.3） |
| `src/harness/generation.ts:811` | 真正调用模型的地方（`runtime.models.streamSimple`）。它前后各有一次 commit 吗？ |
| `src/harness/tool.ts:207` | 工具执行前写下意图（`commitIntent`，checkpoint → `execute`） |
| `learning/demos/d1/bot.ts:119` | 提醒任务的 `wait` phase。`sleepUntil` 返回后，这个 phase 就结束了 |

## 卡住了怎么办

把这几样发给我：
1. 你停在哪个文件的哪一行
2. 调试器里的调用栈（Call Stack 面板截图或复制文字）
3. 你在看的变量的值
4. 你的预测，以及实际看到的和预测哪里不一样

我在云端能跑同一个 demo、复现你看到的情况。我默认先给提示，不直接给答案：第一级告诉你该看哪里，第二级告诉你该看哪个变量，第三级才讲原理。你说「直接告诉我」时，我再直接讲。
