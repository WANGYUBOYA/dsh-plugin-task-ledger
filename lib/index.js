/**
 * dsh-plugin-task-ledger — Host half.
 *
 * 1. Creates one global task-list entry for each user task (session/event
 *    user/message with source.kind === 'user'), persisted to
 *    <DSH_HOME>/task-ledger/ledger.json shared by every session.
 * 2. Exposes tasklist_plan / tasklist_add / tasklist_complete / tasklist_status
 *    tools; tasklist_complete returns the progress report the model echoes.
 * 3. Answers GET /task-ledger/api/summary for the client-side popup opened from
 *    the composer "+" menu entry "任务清单".
 *
 * Tool definitions are written as raw ToolDefinition objects (ToolSchema +
 * output + execute) so the plugin carries no runtime import of
 * @deepseek-ai/dsh-tools.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  defaultStorePath, loadLedger, saveLedger, startTask, planList, addItems,
  completeItem, completeById, formatList, progressLine, progressBar, stats, summary,
  activeListFor, latestListFor, closeList, cleanTitle, pruneLists,
  mergeLists, completeMany, reopenItem, removeItem, ageMs, isStale,
  findItem,
} from './ledger.js'
import {
  DECOMPOSE_SYSTEM_PROMPT, buildDecomposeInput, parseDecomposeSteps, extractRoute, collectStreamText,
} from './decompose.js'

export const name = 'dsh-plugin-task-ledger'
export const inject = []

function normalizeConfig(config = {}) {
  let storePath = typeof config.storePath === 'string' && config.storePath.trim()
    ? config.storePath.trim()
    : defaultStorePath()
  if (storePath.startsWith('~')) storePath = path.join(os.homedir(), storePath.slice(1))
  const maxLists = Number.isInteger(config.maxLists) && config.maxLists > 0 ? config.maxLists : 200
  const promptSection = config.promptSection !== false
  const autoGoal = config.autoGoal !== false
  const autoPlanMode = config.autoPlanMode !== false
  const autoDecompose = config.autoDecompose !== false
  const decomposeMaxSteps = Number.isInteger(config.decomposeMaxSteps) && config.decomposeMaxSteps > 0
    ? config.decomposeMaxSteps
    : 6
  const decomposeMaxTokens = Number.isInteger(config.decomposeMaxTokens) && config.decomposeMaxTokens > 0
    ? config.decomposeMaxTokens
    : 512
  const decomposeTimeoutMs = Number.isInteger(config.decomposeTimeoutMs) && config.decomposeTimeoutMs > 0
    ? config.decomposeTimeoutMs
    : 15000
  const decomposeRetries = Number.isInteger(config.decomposeRetries) && config.decomposeRetries >= 0
    ? config.decomposeRetries
    : 1
  const staleAfterMs = Number.isInteger(config.staleAfterMs) && config.staleAfterMs > 0
    ? config.staleAfterMs
    : 6 * 60 * 60 * 1000
  const mergeOnSave = config.mergeOnSave !== false
  return {
    storePath, maxLists, promptSection, autoGoal, autoPlanMode,
    autoDecompose, decomposeMaxSteps, decomposeMaxTokens, decomposeTimeoutMs,
    decomposeRetries, staleAfterMs, mergeOnSave,
  }
}

/** Resolve an optional Cordis service without throwing when it is absent. */
function service(ctx, name) {
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value
    }
  } catch { /* not registered */ }
  try { return ctx[name] } catch { return undefined }
}

/**
 * Set the native DSH goal and plan mode for a new task:
 *   goal     — ctx.goals: create when none/complete, edit the objective otherwise
 *   planMode — ctx.planMode.set(agent, true) so the native 计划 control lights up
 * Both are best-effort: missing services or rejected transitions never break
 * the task list.
 */
function applyNativeGoalAndPlan(ctx, session, title, cfg, warn, record) {
  if (!cfg.autoGoal && !cfg.autoPlanMode) return
  const sessionId = typeof session?.id === 'string' ? session.id : null
  if (!sessionId) return
  const agents = service(ctx, 'agents')
  const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
  if (!agent) {
    record?.(`跳过目标/计划：agents 中找不到会话 ${sessionId}`)
    return
  }
  if (cfg.autoGoal) {
    try {
      const goals = service(ctx, 'goals')
      if (goals && typeof goals.get === 'function' && typeof goals.create === 'function') {
        const view = goals.get(agent)
        if (!view || view.phase === 'complete') {
          goals.create(agent, { objective: title })
          record?.(`目标已创建：${title}`)
        } else if (typeof goals.edit === 'function' && view.objective !== title) {
          goals.edit(agent, { id: view.id, revision: view.revision }, { objective: title })
          record?.(`目标已更新：${title}`)
        }
      } else {
        record?.('goals 服务不可用')
      }
    } catch (error) {
      warn(`自动设置目标失败：${String(error?.message || error)}`)
    }
  }
  if (cfg.autoPlanMode) {
    try {
      const planMode = planModeServiceFor(ctx, agent, record)
      if (planMode && typeof planMode.get === 'function' && typeof planMode.set === 'function') {
        const state = planMode.get(agent) || {}
        if (!state.active && state.pending !== true) {
          const outcome = planMode.set(agent, true)
          record?.(`计划模式已开启（${String(outcome)}）`)
        }
      } else {
        record?.('planMode 服务不可用（agentPresets / agent.ctx / 根上下文均未取到）')
      }
    } catch (error) {
      warn(`自动开启计划模式失败：${String(error?.message || error)}`)
    }
  }
}

/**
 * planMode 可能在 agent preset 的隔离分组里，根上下文拿不到。
 * 优先用 agentPresets.serviceFor(agent, 'planMode') 取该会话所在预设作用域里的实例。
 */
function planModeServiceFor(ctx, agent, record) {
  try {
    const presets = service(ctx, 'agentPresets')
    if (presets && typeof presets.serviceFor === 'function') {
      const scoped = presets.serviceFor(agent, 'planMode')
      if (scoped && typeof scoped.set === 'function' && typeof scoped.get === 'function') {
        record?.('planMode 取自 agentPresets.serviceFor')
        return scoped
      }
    }
  } catch (error) {
    record?.(`agentPresets.serviceFor 失败：${String(error?.message || error)}`)
  }
  try {
    const scoped = agent?.ctx && typeof agent.ctx.get === 'function' ? agent.ctx.get('planMode') : undefined
    if (scoped && typeof scoped.set === 'function') return scoped
  } catch { /* fall through to the root service */ }
  return service(ctx, 'planMode')
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function sessionIdOf(exec) {
  const candidates = [
    exec?.agent?.id,
    exec?.agent?.session?.id,
    exec?.session?.id,
    exec?.sessionId,
    exec?.agent?.sessionId,
  ]
  return candidates.find(value => typeof value === 'string' && value.length > 0) || null
}

/**
 * Mirror the ledger list into DSH's native 任务 panel by appending a `todo/write`
 * snapshot to the calling agent's session. The native projection treats the
 * latest snapshot as the list, so every call sends the whole list. Native rules
 * require unique non-empty content; duplicates are skipped here.
 */
function syncNativeTodo(exec, list) {
  const session = exec?.agent?.session
  if (!session || typeof session.append !== 'function') return
  const seen = new Set()
  const items = (list.items || []).filter(item => {
    const content = String(item.title || '').trim()
    if (!content || seen.has(content)) return false
    seen.add(content)
    return true
  })
  const activeIndex = items.findIndex(item => item.status !== 'done')
  const todos = items.map((item, index) => ({
    content: String(item.title).trim(),
    status: item.status === 'done'
      ? 'completed'
      : (index === activeIndex ? 'in_progress' : 'pending'),
  }))
  if (todos.length === 0) return
  try {
    session.append('todo/write', { todos })
  } catch { /* native todo is best-effort */ }
}

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

function makeTool({ toolName, description, properties, required = [], run }) {
  return {
    name: toolName,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    output: TEXT_OUTPUT,
    execute: async (rawArgs, exec) => {
      const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
      try {
        return run(args, exec || {})
      } catch (error) {
        return { text: `${toolName} 失败：${String(error?.message || error)}` }
      }
    },
  }
}

const PROMPT_TEXT = [
  '## 全局任务清单（task-ledger 插件，必须执行）',
  '- 每次任务开始时，插件已自动建立清单、设置原生目标（goal）并开启计划模式（plan）；不要再调用 create_goal 重复建目标。',
  '- 插件会在任务开始后自动把用户消息拆成 2–6 步写入清单；若拆解结果不合适，用 tasklist_plan（items 传步骤数组）覆盖。',
  '- 按计划模式要求用 exit_plan_mode 提交完整计划；计划中的步骤应与清单一致。',
  '- 每完成一个步骤，立即调用 tasklist_complete（item 传序号、标题或 iN）；工具返回进度汇报。',
  '- 一次收尾多项时用 tasklist_complete 的 items 数组；标错了用 tasklist_reopen 改回待办，多余步骤用 tasklist_remove 删除。',
  '- 把返回的那行「进度 x/y（n%）…」原样写进你的回复，向用户汇报进度。',
  '- 需要总览时调用 tasklist_status；all=true 查看全局所有任务的清单。',
  '- 清单全局持久化在 DSH_HOME/task-ledger/ledger.json，输入框「+」→「任务清单」可随时查看。',
].join('\n')

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const ledger = loadLedger(cfg.storePath)
  const logPath = path.join(path.dirname(cfg.storePath), 'plugin.log')
  const record = (line) => {
    try { fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`) } catch { /* log is best-effort */ }
  }
  const warn = (message) => {
    record(`WARN ${message}`)
    try { ctx.logger?.warn?.(`[task-ledger] ${message}`) } catch { /* logger unavailable */ }
  }
  const persist = () => {
    try {
      // 多个会话共用一份 ledger.json：写盘前先并回磁盘上的其他会话清单，
      // 否则后写的会话会覆盖先写会话刚建的任务。
      if (cfg.mergeOnSave) {
        try { mergeLists(ledger, loadLedger(cfg.storePath)) } catch { /* 读不到磁盘就照原样写 */ }
        try { pruneLists(ledger, cfg.maxLists) } catch { /* ignore */ }
      }
      saveLedger(cfg.storePath, ledger)
    } catch (error) { warn(`保存清单失败：${String(error?.message || error)}`) }
  }
  // goals.create / planMode.set 会向 session append 事件；在 session/event 的
  // append 发布过程中同步调用会抛 "session append cannot reenter"，推迟到下一 tick。
  const defer = (fn) => {
    try {
      if (typeof ctx.setTimeout === 'function') { ctx.setTimeout(fn, 0); return }
    } catch { /* fall through to the global timer */ }
    setTimeout(fn, 0)
  }

  // ── 自动拆解：任务创建后自行调用当前会话模型，把消息拆成 2–6 步 ──────────
  const routes = new Map()          // sessionId → { provider, model }
  const pendingDecompose = new Map() // sessionId → job（等待路由或正在拆解）
  const decomposeJobs = new Map()   // sessionId → 正在执行的 job（用于取消）

  const makeDecomposeMessage = async (text) => {
    try {
      const runtime = await import('@deepseek-ai/dsh-llm')
      if (typeof runtime.createUserMessage === 'function') {
        return runtime.createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'task-ledger-decompose' },
        })
      }
    } catch { /* run outside the host package graph: plain message below */ }
    return {
      id: `tl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'task-ledger-decompose' },
    }
  }

  const finishJob = (job) => {
    if (pendingDecompose.get(job.sessionId) === job) pendingDecompose.delete(job.sessionId)
    const active = decomposeJobs.get(job.sessionId)
    if (active && active.job === job) decomposeJobs.delete(job.sessionId)
  }

  async function decomposeAsync(job, route) {
    const controller = new AbortController()
    decomposeJobs.set(job.sessionId, { job, controller })
    let timer = null
    let timedOut = false
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        reject(new Error(`decompose timed out after ${cfg.decomposeTimeoutMs} ms`))
      }, cfg.decomposeTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
    })
    try {
      const llmService = service(ctx, 'llm')
      if (!llmService || typeof llmService.prepareCall !== 'function') {
        record('跳过自动拆解：llm 服务不可用')
        return
      }
      const input = buildDecomposeInput(job.title, job.text)
      const message = await makeDecomposeMessage(input)
      let steps = []
      let lastError = null
      for (let attempt = 0; attempt <= cfg.decomposeRetries; attempt += 1) {
        if (controller.signal.aborted) break
        try {
          const call = await Promise.race([
            llmService.prepareCall(
              { provider: route.provider, model: route.model, maxTokens: cfg.decomposeMaxTokens },
              controller.signal,
              (controls) => controls,
            ),
            timeout,
          ])
          const options = {
            ...call.config,
            messages: [message],
            system: DECOMPOSE_SYSTEM_PROMPT,
            sessionId: job.sessionId,
            purpose: 'task-ledger-decompose',
            signal: controller.signal,
          }
          const chunks = []
          await Promise.race([
            (async () => {
              for await (const chunk of call.stream(options)) {
                if (controller.signal.aborted) break
                chunks.push(chunk)
              }
            })(),
            timeout,
          ])
          steps = parseDecomposeSteps(collectStreamText(chunks), { maxSteps: cfg.decomposeMaxSteps })
          lastError = null
          if (steps.length > 0) break
        } catch (error) {
          lastError = error
          if (timedOut || controller.signal.aborted) throw error
          if (attempt < cfg.decomposeRetries) {
            record(`自动拆解第 ${attempt + 1} 次失败，重试：${String(error?.message || error)}`)
            await new Promise(resolve => setTimeout(resolve, 400 * (attempt + 1)))
          } else {
            throw error
          }
        }
      }
      if (lastError && steps.length === 0) throw lastError
      if (steps.length === 0) {
        record(`自动拆解未产生多步结果，保留初始项：${job.title}`)
        return
      }
      if (pendingDecompose.get(job.sessionId) !== job) return
      const list = ledger.lists.find(entry => entry.id === job.listId)
      if (!list || list.status !== 'active' || list.items.length !== 1
        || list.items[0].title !== job.initialItemTitle) {
        record(`自动拆解结果已过期，丢弃：${job.title}`)
        return
      }
      const result = planList(ledger, job.sessionId, { items: steps, maxLists: cfg.maxLists })
      if (!result.ok) return
      result.list.autoDecomposed = true
      persist()
      record(`自动拆解 ${steps.length} 步：${job.title}`)
      const agents = service(ctx, 'agents')
      const agent = agents && typeof agents.get === 'function' ? agents.get(job.sessionId) : undefined
      syncNativeTodo({ agent: agent || { session: job.session } }, result.list)
    } catch (error) {
      if (timedOut) warn(`自动拆解超时，保留初始项：${String(error?.message || error)}`)
      else if (controller.signal.aborted) record(`自动拆解已取消：${job.title}`)
      else warn(`自动拆解失败：${String(error?.message || error)}`)
    } finally {
      if (timer) clearTimeout(timer)
      finishJob(job)
    }
  }

  const maybeStartDecompose = (sessionId) => {
    if (!cfg.autoDecompose) return
    const job = pendingDecompose.get(sessionId)
    if (!job) return
    const route = routes.get(sessionId)
    if (!route) return
    if (decomposeJobs.get(sessionId)?.job === job) return
    decomposeAsync(job, route).catch((error) => {
      warn(`自动拆解调度失败：${String(error?.message || error)}`)
      finishJob(job)
    })
  }

  const cancelDecompose = (sessionId) => {
    const active = decomposeJobs.get(sessionId)
    if (active?.controller) {
      try { active.controller.abort() } catch { /* ignore */ }
    }
    decomposeJobs.delete(sessionId)
    pendingDecompose.delete(sessionId)
  }

  // ── 自动建清单：每条真实用户消息 = 一个新任务 ──────────────────────────
  ctx.on('session/event', (session, event) => {
    try {
      if (!event || typeof event.type !== 'string') return
      const sessionId = typeof session?.id === 'string' ? session.id : null
      if (event.type === 'request/header') {
        const route = extractRoute(event)
        if (route && sessionId) {
          routes.set(sessionId, route)
          maybeStartDecompose(sessionId)
        }
        return
      }
      if (event.type === 'user/message') {
        const data = event.data || {}
        if (!data.source || data.source.kind !== 'user') return
        if (activeListFor(ledger, sessionId)) return // 同回合的追加消息不另开清单
        const title = cleanTitle(contentText(data.content), '新任务')
        const list = startTask(ledger, { sessionId, title, maxLists: cfg.maxLists })
        persist()
        try { ctx.logger?.info?.(`[task-ledger] 清单已创建 ${list.id}：${list.title}`) } catch { /* ignore */ }
        defer(() => {
          try {
            applyNativeGoalAndPlan(ctx, { id: sessionId }, title, cfg, warn, record)
            const agents = service(ctx, 'agents')
            const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
            // 原生任务面板随新清单一起重置，避免显示上一个任务的条目。
            syncNativeTodo({ agent: agent || { session } }, list)
          } catch (error) {
            warn(`延迟自动设置目标/计划失败：${String(error?.message || error)}`)
          }
        })
        if (cfg.autoDecompose) {
          const previous = decomposeJobs.get(sessionId)
          if (previous?.controller) {
            try { previous.controller.abort() } catch { /* ignore */ }
          }
          const job = {
            sessionId,
            listId: list.id,
            initialItemTitle: list.items[0].title,
            title: list.title,
            text: contentText(data.content),
            session,
          }
          pendingDecompose.set(sessionId, job)
          defer(() => { maybeStartDecompose(sessionId) })
        }
        return
      }
      if (event.type === 'turn/end') {
        cancelDecompose(sessionId)
        let changed = false
        for (const list of ledger.lists) {
          if (list.sessionId === sessionId && list.status === 'active') {
            closeList(list, stats(list).pending === 0 ? 'completed' : 'stopped')
            changed = true
          }
        }
        if (changed) persist()
      }
    } catch (error) {
      warn(`事件处理失败：${String(error?.message || error)}`)
    }
  })

  // ── 提示词：告诉模型何时建清单、何时汇报进度 ──────────────────────────
  if (cfg.promptSection) {
    ctx.inject(['systemPrompt'], (promptCtx) => {
      try {
        promptCtx.systemPrompt.section({
          name: 'task-ledger:instructions',
          order: 400,
          interpolate: false,
          text: PROMPT_TEXT,
        })
      } catch (error) {
        warn(`提示词注册失败：${String(error?.message || error)}`)
      }
    })
  }

  // ── 模型工具 ─────────────────────────────────────────────────────────
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.tools
    if (!tools || typeof tools.register !== 'function') {
      warn('tools 服务不可用，跳过工具注册')
      return
    }
    const definitions = [
      makeTool({
        toolName: 'tasklist_plan',
        description: '为当前任务建立或更新全局任务清单：任务开始时先调用，items 传拆解后的步骤数组。',
        properties: {
          items: {
            type: 'array',
            items: { type: 'string' },
            description: '按执行顺序排列的步骤标题数组',
          },
          title: { type: 'string', description: '清单标题；省略则沿用当前任务标题' },
        },
        required: ['items'],
        run(args, exec) {
          const sessionId = sessionIdOf(exec)
          const items = Array.isArray(args.items) ? args.items : []
          if (items.length === 0) return { text: '没有步骤：items 必须是非空字符串数组。' }
          const result = planList(ledger, sessionId, { title: args.title, items, maxLists: cfg.maxLists })
          if (!result.ok) return { text: result.error }
          persist()
          syncNativeTodo(exec, result.list)
          applyNativeGoalAndPlan(ctx, exec?.agent?.session, result.list.title, cfg, warn, record)
          return { text: `📋 任务清单已更新：\n${formatList(result.list)}` }
        },
      }),
      makeTool({
        toolName: 'tasklist_add',
        description: '给当前任务的全局清单追加一个或多个步骤（items 数组，或 title 单个）。',
        properties: {
          items: { type: 'array', items: { type: 'string' }, description: '要追加的步骤标题' },
          title: { type: 'string', description: '单个步骤标题（可选）' },
        },
        run(args, exec) {
          const sessionId = sessionIdOf(exec)
          const titles = [
            ...(Array.isArray(args.items) ? args.items : []),
            ...(typeof args.title === 'string' && args.title.trim() ? [args.title] : []),
          ]
          const result = addItems(ledger, sessionId, titles)
          if (!result.ok) return { text: result.error }
          persist()
          syncNativeTodo(exec, result.list)
          return { text: `➕ 已追加 ${titles.length} 项：\n${formatList(result.list)}` }
        },
      }),
      makeTool({
        toolName: 'tasklist_complete',
        description: '把当前清单里的一个或多个条目标记为完成，并返回进度汇报（进度 x/y、百分比、下一项）。每完成一步立即调用；items 数组可一次收尾多项。',
        properties: {
          item: {
            type: 'string',
            description: '要标记完成的条目：从 1 开始的序号、完整/部分标题，或条目 id（如 i2）',
          },
          items: {
            type: 'array',
            items: { type: 'string' },
            description: '一次标记多个条目（序号 / 标题 / id 混用）',
          },
          note: { type: 'string', description: '可选备注（≤500 字）' },
        },
        required: [],
        run(args, exec) {
          const sessionId = sessionIdOf(exec)
          const batch = [
            ...(Array.isArray(args.items) ? args.items : []),
            ...(typeof args.item === 'string' && args.item.trim() ? [args.item] : []),
          ]
          if (batch.length === 0) return { text: '缺少条目：传 item（单个）或 items（数组）。' }
          if (batch.length > 1) {
            const multi = completeMany(ledger, sessionId, batch, args.note)
            if (!multi.ok) return { text: multi.error }
            persist()
            syncNativeTodo(exec, multi.list)
            const s = stats(multi.list)
            const next = multi.list.items.find(entry => entry.status !== 'done')
            const report = [`✅ 已完成 ${multi.done.length} 项：${multi.done.map(entry => entry.title).join('、') || '（无新增）'}`]
            if (multi.alreadyDone.length > 0) report.push(`ℹ️ 此前已完成：${multi.alreadyDone.map(entry => entry.title).join('、')}`)
            if (multi.missing.length > 0) report.push(`⚠️ 未找到：${multi.missing.join('、')}`)
            report.push(progressLine(multi.list))
            if (!next) report.push(`🎉 清单「${multi.list.title}」全部完成（${s.done}/${s.total}）`)
            else report.push(`下一项：${next.title}`)
            return { text: report.join('\n') }
          }
          const result = completeItem(ledger, sessionId, batch[0], args.note)
          if (!result.ok) return { text: result.error }
          persist()
          syncNativeTodo(exec, result.list)
          const { list, item } = result
          const s = stats(list)
          const next = list.items.find(entry => entry.status !== 'done')
          const report = [
            result.alreadyDone ? `ℹ️ 该项此前已完成：${item.title}` : `✅ 已完成：${item.title}`,
            progressLine(list),
          ]
          if (!next) report.push(`🎉 清单「${list.title}」全部完成（${s.done}/${s.total}）`)
          else report.push(`下一项：${next.title}`)
          return { text: report.join('\n') }
        },
      }),
      makeTool({
        toolName: 'tasklist_reopen',
        description: '把一个误标完成的条目改回待办（撤销完成）。',
        properties: {
          item: { type: 'string', description: '要改回待办的条目：序号 / 标题 / 条目 id' },
        },
        required: ['item'],
        run(args, exec) {
          const sessionId = sessionIdOf(exec)
          const result = reopenItem(ledger, sessionId, args.item)
          if (!result.ok) return { text: result.error }
          persist()
          syncNativeTodo(exec, result.list)
          if (result.alreadyPending) return { text: `ℹ️ 该项本来就是待办：${result.item.title}` }
          return { text: `↩️ 已改回待办：${result.item.title}\n${progressLine(result.list)}` }
        },
      }),
      makeTool({
        toolName: 'tasklist_remove',
        description: '从当前清单里删除一个不再需要的条目，并重新编号。',
        properties: {
          item: { type: 'string', description: '要删除的条目：序号 / 标题 / 条目 id' },
        },
        required: ['item'],
        run(args, exec) {
          const sessionId = sessionIdOf(exec)
          const result = removeItem(ledger, sessionId, args.item)
          if (!result.ok) return { text: result.error }
          persist()
          syncNativeTodo(exec, result.list)
          return { text: `🗑️ 已删除：${result.item.title}\n${formatList(result.list)}` }
        },
      }),
      makeTool({
        toolName: 'tasklist_status',
        description: '查看任务清单与进度：默认当前会话，all=true 查看全局所有任务。',
        properties: {
          all: { type: 'boolean', description: 'true=查看全局所有任务清单；默认只显示当前会话' },
        },
        run(args, exec) {
          const sessionId = sessionIdOf(exec)
          if (args.all === true) {
            if (ledger.lists.length === 0) return { text: '全局还没有任务清单。' }
            const lines = ['📚 全局任务清单（按最近更新排序）']
            for (const list of ledger.lists.slice(0, 20)) {
              const s = stats(list)
              const badge = list.status === 'completed' ? '✅' : list.status === 'active' ? '🔄' : '⏹'
              const stale = isStale(list, cfg.staleAfterMs) ? `  ⏰ 已停滞 ${Math.round(ageMs(list) / 60000)} 分钟` : ''
              lines.push(`- ${badge} ${list.title}  ${s.done}/${s.total}（${s.pct}%）${progressBar(s.done, s.total)}${stale}`)
            }
            return { text: lines.join('\n') }
          }
          const list = activeListFor(ledger, sessionId) || latestListFor(ledger, sessionId)
          if (!list) return { text: '当前会话还没有任务清单：先调用 tasklist_plan。' }
          const staleLine = isStale(list, cfg.staleAfterMs)
            ? `\n⏰ 该清单已 ${Math.round(ageMs(list) / 60000)} 分钟未更新，考虑收尾或放弃。`
            : ''
          return { text: `${formatList(list)}${staleLine}` }
        },
      }),
    ]
    for (const definition of definitions) {
      try {
        tools.register(definition)
      } catch (error) {
        warn(`工具注册失败 ${definition.name}：${String(error?.message || error)}`)
      }
    }
    try { toolsCtx.logger?.info?.('[task-ledger] 4 个工具已注册') } catch { /* ignore */ }
  })

  // ── 「+」菜单「任务清单」弹窗的数据源 ──────────────────────────────────
  ctx.inject(['webServer'], (webCtx) => {
    try {
      const readBody = (req) => new Promise((resolve) => {
        const chunks = []
        let size = 0
        req.on('data', (chunk) => {
          size += chunk.length
          if (size > 64 * 1024) { resolve({ ok: false, error: 'body too large' }); return }
          chunks.push(chunk)
        })
        req.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          if (!raw.trim()) { resolve({ ok: true, value: {} }); return }
          try { resolve({ ok: true, value: JSON.parse(raw) }) } catch { resolve({ ok: false, error: 'invalid JSON' }) }
        })
        req.on('error', () => resolve({ ok: false, error: 'body read failed' }))
      })
      const handler = async (req, res) => {
        try {
          const method = String(req?.method || 'GET').toUpperCase()
          const pathname = String(req?.url || '').split('?')[0].replace(/\/+$/, '')
          const send = (status, payload) => {
            res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify(payload))
          }
          if (method === 'GET' && pathname === '/task-ledger/api/summary') {
            send(200, summary(ledger, { staleAfterMs: cfg.staleAfterMs }))
            return
          }
          if (method === 'POST' && pathname === '/task-ledger/api/complete') {
            const body = await readBody(req)
            if (!body.ok) { send(400, { ok: false, error: body.error }); return }
            const input = body.value || {}
            const result = completeById(ledger, String(input.listId || ''), input.item)
            if (!result.ok) { send(404, { ok: false, error: result.error }); return }
            persist()
            send(200, {
              ok: true,
              progress: progressLine(result.list),
              summary: summary(ledger, { staleAfterMs: cfg.staleAfterMs }),
            })
            return
          }
          if (method === 'POST' && pathname === '/task-ledger/api/reopen') {
            const body = await readBody(req)
            if (!body.ok) { send(400, { ok: false, error: body.error }); return }
            const input = body.value || {}
            const list = ledger.lists.find(entry => entry.id === String(input.listId || ''))
            if (!list) { send(404, { ok: false, error: `没有找到清单「${input.listId}」。` }); return }
            const item = findItem(list, input.item)
            if (!item) { send(404, { ok: false, error: `清单「${list.title}」里没有条目「${input.item}」。` }); return }
            if (item.status === 'done') {
              item.status = 'pending'
              delete item.completedAt
              list.status = 'active'
              list.updatedAt = Date.now()
              ledger.updatedAt = Date.now()
              persist()
            }
            send(200, {
              ok: true,
              progress: progressLine(list),
              summary: summary(ledger, { staleAfterMs: cfg.staleAfterMs }),
            })
            return
          }
          send(404, { ok: false, error: 'not found' })
        } catch (error) {
          try {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ ok: false, error: String(error?.message || error) }))
          } catch { /* response closed */ }
        }
      }
      for (const routePath of [
        '/task-ledger/api/summary',
        '/task-ledger/api/complete',
        '/task-ledger/api/reopen',
      ]) {
        webCtx.effect(
          () => webCtx.webServer.register({ kind: 'exact', path: routePath, handler }),
          `task-ledger: ${routePath}`,
        )
      }
    } catch (error) {
      warn(`HTTP 路由注册失败：${String(error?.message || error)}`)
    }
  })

  // 启动时清理：超过上限的旧清单裁掉
  try {
    const before = ledger.lists.length
    pruneLists(ledger, cfg.maxLists)
    if (ledger.lists.length !== before) persist()
  } catch { /* ignore */ }
}

export const meta = {
  title: '全局任务清单',
  description: '每次任务自动建一份全局任务清单，逐项完成即返回进度汇报，并在输入框「+」菜单提供「任务清单」入口。',
}
