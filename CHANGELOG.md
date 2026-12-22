# Changelog

## 0.7.0 — 2026-12-22

- **清单不再怕丢**：`saveLedger` 每次写盘前把上一版轮转成 `ledger.json.bak`；`loadLedger` 读到损坏 JSON 时自动回退到 `.bak`，并把坏内容另存为 `ledger.json.corrupt-<时间戳>` 供排查。
- **多会话并发安全**：`persist()` 落盘前先 `mergeLists` 把磁盘上其他会话的清单并回内存（同 id 保留 `updatedAt` 更新的一份），两个会话同时写全局文件不再互相覆盖。开关 `mergeOnSave`（默认 true）。
- **批量完成**：`tasklist_complete` 新增 `items` 数组，一次收尾多项；返回已完成 / 此前已完成 / 未找到三段明细。
- **撤销与删除**：新增 `tasklist_reopen`（把误标完成的条目改回待办）与 `tasklist_remove`（删除多余步骤并重排 `i1..iN`）。
- **停滞提示**：`tasklist_status` 与 `summary` 输出 `ageMs` / `stale`；超过 `staleAfterMs`（默认 6 小时）未更新的 active 清单标 ⏰。
- **拆解重试**：自动拆解失败按 `decomposeRetries`（默认 1 次）重试，退避 400 ms × 次数；超时与取消仍立即终止。
- **Client 新增「完成条目」命令**：输入框「+」菜单里直接挑选进行中清单的待办条目勾掉，走 `POST /task-ledger/api/complete`；列表弹窗同时显示 ⏰ 停滞标记。
- **HTTP 新增路由**：`POST /task-ledger/api/reopen`（撤销完成），与既有 `summary` / `complete` 并列。
- 自测从 13 + 11 + 2 段扩到 18 + 11 + host/client，覆盖备份回退、并发合并、批量完成、撤销删除、停滞判定与两条客户端命令。
- `package.json` 改为可从 GitHub 安装：`private: false`，补 `repository` / `bugs` / `homepage`。

## 0.6.0 — 2026-12-22

- 自动拆解：新任务创建后，宿主插件读取当前会话模型路由（`request/header` 事件里的 `provider` / `model`），异步调用 `ctx.llm` 把用户消息拆成 2–6 个步骤，写回全局清单与原生 `todo/write` 任务面板。模型路由首次出现前挂起，取不到路由或调用失败时保留单条初始项。
- 手工覆盖：自动拆解只在清单仍为单条初始项时生效；模型调用 `tasklist_plan` 后迟到的拆解结果直接丢弃。`turn/end` 或新任务会中止进行中的拆解。
- 配置项新增：`autoDecompose`（默认 true）、`decomposeMaxSteps`（6）、`decomposeMaxTokens`（512）、`decomposeTimeoutMs`（15000）。
- `planList` 对重复标题去重，避免原生 todo 唯一内容约束导致进度错位。
- HTTP 路由改为分别注册 `/task-ledger/api/summary` 与 `/task-ledger/api/complete` 两条 exact 路由。
- `completeItem` / `completeById` 合并共用完成逻辑；清单新增可选字段 `autoDecomposed`（旧 `ledger.json` 直接兼容）。
- 新增 `scripts/decompose-selftest.mjs`；host 自测覆盖自动拆解、手工覆盖、LLM 失败、取消；`npm test` 串起四条自测。
- 仓库工程化：MIT `LICENSE`、`.gitignore`、GitHub Actions CI、`CHANGELOG.md`、README 重写、`scripts/publish-github.ps1`（建库、推送 `main`+标签、校验远端 SHA）。

## 0.5.5 — 2026-12-17

- 修复 `session/event` 回调内同步写目标/计划触发的 `session append cannot reenter while another append is being published`：改由 `defer` 推迟到下一 tick。
- 新建清单的首条写入原生 `todo/write` 同样移入延迟回调。

## 0.5.4 — 2026-12-17

- 新任务自动设置原生目标（`ctx.goals` create/edit）并开启原生计划模式（`agentPresets.serviceFor(agent, 'planMode')`）。
