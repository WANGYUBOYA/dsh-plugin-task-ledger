# dsh-plugin-task-ledger

DeepSeek Harness 插件：每次任务自动建全局任务清单、自动拆解步骤、逐项汇报进度；清单直接驱动 DSH 原生的目标、计划与「任务」面板，不另画 UI。

## 功能

- **每次任务自动建档**：`session/event` 收到真实用户消息（`user/message`，`source.kind === 'user'`）时，在全局清单文件 `<DSH_HOME>/task-ledger/ledger.json` 里新建一份活动清单，标题取消息首行（≤80 字），先放一条初始项（即标题本身）。
- **自动拆解步骤（v0.6）**：任务创建后，插件从该会话的 `request/header` 事件取当前模型路由（`event.data.header.config.{provider,model}`），异步调用 `ctx.llm` 把用户消息拆成 2–6 个步骤，写回清单并同步原生 `todo/write`。模型路由尚未出现时挂起，到首个 `request/header` 再触发；调用失败、超时或结果不足 2 步时保留单条初始项。提示词要求只返回 JSON `{"steps":[...]}`，`lib/decompose.js` 的解析器兼容 fenced JSON、裸 JSON、编号行，逐个校验、去重、截断到 80 字、上限 6 步。
- **手工覆盖**：自动拆解只在清单仍是单条初始项时生效。模型调用 `tasklist_plan` 后，迟到的拆解结果被丢弃；`turn/end` 或新的用户任务会中止进行中的拆解。
- **逐项完成即汇报**：模型调用 `tasklist_complete` 后返回：
  - `✅ 已完成：<条目>`
  - `进度 done/total（pct%）██████░░░░`
  - `下一项：<条目>`；全部完成时输出 `🎉 清单「标题」全部完成（n/n）`
  提示词段要求模型把「进度」行原样写进回复。
- **回合结束自动结算**：`turn/end` 把该会话仍 active 的清单按条目完成情况标为 `completed` / `stopped`。
- **原生目标与计划（v0.5.4 起）**：新任务到来时，`ctx.goals` 创建目标（已有且未完成则只在标题变化时 `edit`）；通过 `agentPresets.serviceFor(agent, 'planMode')` 取到预设作用域内的 `planMode` 并 `set(agent, true)`，输入框的「计划」胶囊随之亮起。写入延迟一拍（`defer` → `ctx.setTimeout(fn, 0)`），避开 `session/event` 发布期间的 `session append cannot reenter`。开关：`autoGoal`、`autoPlanMode`。
- **原生「任务」面板同步**：`tasklist_plan` / `tasklist_add` / `tasklist_complete` 与自动拆解每次更新清单后，向会话追加整份 `todo/write` 快照（`completed` / `in_progress` / `pending`）。插件不绘制自己的任务栏。
- **输入框「+」菜单入口**：Client 半通过 `ctx.commandUi.register` 注册两条命令——`tasks`（「任务清单」）读取 `GET /task-ledger/api/summary` 按进行中 / 已完成 / 已中止列出所有清单与进度；`taskdone`（「完成条目」，v0.7）只列进行中清单里未完成的条目，选中即 `POST /task-ledger/api/complete` 勾掉并汇报。
- **全局持久化 + 抗损坏（v0.7）**：所有会话共用一份 `ledger.json`，写入走临时文件 + rename 原子落盘；每次写盘前把上一版轮转成 `ledger.json.bak`，读到损坏 JSON 时自动回退到 `.bak`，坏内容另存为 `ledger.json.corrupt-<时间戳>`。
- **多会话并发安全（v0.7）**：落盘前先把磁盘上其他会话的清单并回内存（同 id 保留 `updatedAt` 更新的一份），两个会话同时写全局文件不再互相覆盖；开关 `mergeOnSave`。
- **批量完成 / 撤销 / 删除（v0.7）**：`tasklist_complete` 支持 `items` 数组一次收尾多项；`tasklist_reopen` 把误标完成的条目改回待办；`tasklist_remove` 删除多余步骤并重排 `i1..iN`。
- **停滞提示（v0.7）**：`tasklist_status` 与 `summary` 输出 `ageMs` / `stale`，active 清单超过 `staleAfterMs`（默认 6 小时）未更新打 ⏰ 标记。
- **拆解重试（v0.7）**：自动拆解失败按 `decomposeRetries`（默认 1 次）退避重试；超时与 `turn/end` 取消仍立即终止。

## 工具

| 工具 | 参数 | 作用 |
|---|---|---|
| `tasklist_plan` | `items: string[]`（必填）, `title?` | 建立或覆盖当前任务清单；重名条目保留已完成状态；标题去重 |
| `tasklist_add` | `items?: string[]`, `title?` | 追加步骤；给已完成清单追加会重新打开为 active |
| `tasklist_complete` | `item?`（1 起始序号 / 完整或部分标题 / `iN`）, `items?`（一次多项）, `note?` | 标记完成并返回进度汇报；`items` 走批量路径 |
| `tasklist_reopen` | `item`（必填） | 把误标完成的条目改回待办 |
| `tasklist_remove` | `item`（必填） | 删除条目并重排序号 |
| `tasklist_status` | `all?: boolean` | 查看当前会话清单；`all=true` 查看全局最近 20 份 |

## 配置

在 profile 的 `cordis.patch.yml` 里按 `id: task-ledger` 覆盖：

```yaml
- id: task-ledger
  name: dsh-plugin-task-ledger
  config:
    storePath: "~/.dsh/task-ledger/ledger.json"
    maxLists: 200
    promptSection: true
    autoGoal: true
    autoPlanMode: true
    autoDecompose: true
    decomposeMaxSteps: 6
    decomposeMaxTokens: 512
    decomposeTimeoutMs: 15000
    decomposeRetries: 1
    staleAfterMs: 21600000
    mergeOnSave: true
```

| 键 | 默认 | 说明 |
|---|---|---|
| `storePath` | `<DSH_HOME>/task-ledger/ledger.json` | 全局清单文件路径 |
| `maxLists` | `200` | 保留的历史清单上限，超出按更新时间裁剪 |
| `promptSection` | `true` | 注入任务清单系统提示词段 |
| `autoGoal` | `true` | 新任务自动创建/更新原生目标 |
| `autoPlanMode` | `true` | 新任务自动开启原生计划模式 |
| `autoDecompose` | `true` | 新任务自动调用模型拆解步骤 |
| `decomposeMaxSteps` | `6` | 自动拆解的步骤上限 |
| `decomposeMaxTokens` | `512` | 拆解请求的输出 token 上限 |
| `decomposeTimeoutMs` | `15000` | 拆解请求超时（毫秒），超时保留单条初始项 |
| `decomposeRetries` | `1` | 拆解失败重试次数（0 = 不重试），每次退避 400 ms × 次数 |
| `staleAfterMs` | `21600000` | active 清单多久未更新算停滞（6 小时），仅影响提示 |
| `mergeOnSave` | `true` | 写盘前并入磁盘上其他会话的清单，避免并发覆盖 |

## 安装

本地 link 安装（开发）：

```text
plugin_manager remove_bundle dsh-plugin-task-ledger
plugin_manager install_bundle link:C:/Users/WANGY/Documents/deepseek-harness/default-workspace/dsh-plugin-task-ledger
```

GitHub 安装（发布后）：

```text
plugin_manager install_bundle git+https://github.com/<owner>/dsh-plugin-task-ledger.git
```

重装后宿主会采用新的模块代码；若提示 `restart-required`，重启 DSH 后生效。

发布到 GitHub（需要可达网络与 token 或已登录的 `gh`）：

```powershell
$env:GITHUB_TOKEN = 'ghp_...'      # 或先 gh auth login
powershell -File scripts/publish-github.ps1 -Owner <owner> -Repo dsh-plugin-task-ledger -Visibility public
```

脚本会跑 `npm test`、建库（已存在则复用）、推 `main` 与标签，并核对远端 SHA 与本地 `HEAD` 一致。

## 自测

```bash
npm test
```

等价于依次执行：

```bash
node scripts/selftest.mjs          # 清单状态、去重、持久化
node scripts/decompose-selftest.mjs # 拆解解析、路由提取、流式文本收集
node scripts/host-selftest.mjs      # 插件接线：工具、提示词段、HTTP、目标/计划、自动拆解
node scripts/client-selftest.mjs    # Client 接线：仅注册 tasks 命令
```

## 故障排查

- 日志：`<storePath 同目录>/plugin.log`，记录目标/计划设置、自动拆解步数、错误原因。
- 拆解不生效：确认当前会话已有 `request/header` 事件（即本轮已发起模型请求），检查 `plugin.log` 是否有 `跳过自动拆解：llm 服务不可用`、`自动拆解失败`、`自动拆解超时`。
- 想完全关掉自动拆解：配置 `autoDecompose: false`，改由模型在系统提示词要求下调用 `tasklist_plan`。
- 首选 `autoPlanMode: false` 可关闭自动开启的计划模式（输入框「计划」胶囊不再自动亮起）。

## 文件

- `lib/index.js` — Host 半：事件监听、系统提示词段、6 个工具、3 条 HTTP 路由、自动拆解调度（含重试）、并发合并落盘
- `lib/decompose.js` — 自动拆解的纯函数：提示词、解析、路由提取、流式文本收集
- `lib/ledger.js` — 纯状态与持久化逻辑（无 DSH 依赖）：备份轮转、损坏回退、清单合并、批量/撤销/删除、停滞判定
- `lib/client.js` — Client 半：「+」菜单「任务清单」与「完成条目」两条命令与弹窗
- `cordis.patch.yml` — bundle 行：`id: task-ledger`
- `scripts/*.mjs` — 四条离线自测
- `.github/workflows/ci.yml` — Node 20 / 22 跑 `npm test`

## English summary

A DeepSeek Harness plugin that keeps a global task ledger. On every user task it creates a list, asks the session's own model to decompose the request into 2–6 steps (via `ctx.llm` once the `request/header` route is known, with one backoff retry), mirrors the ledger into the native goal, plan mode and `todo/write` task panel, and reports progress on each completed item. The model can override the decomposition with `tasklist_plan`, finish several items at once (`items` array), undo with `tasklist_reopen`, or drop steps with `tasklist_remove`. Writes rotate a `.bak` copy and fall back to it on corruption, and each save merges other sessions' lists first so concurrent writers never clobber each other. The composer "+" menu offers both a list overview and a pick-an-item-to-complete action. No third-party dependencies; run `npm test` for the offline self-tests.

## License

MIT — see [LICENSE](./LICENSE).
