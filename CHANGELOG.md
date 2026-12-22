# Changelog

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
