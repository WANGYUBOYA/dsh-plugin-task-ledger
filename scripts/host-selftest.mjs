/**
 * Offline wiring test for the Host half: feeds a minimal Cordis-like ctx into
 * apply(), then drives events, tools, the HTTP routes and auto decomposition.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'task-ledger-host-'))
const storePath = path.join(tmp, 'ledger.json')
const mod = await import(pathToFileURL(path.resolve('lib/index.js')).href)

const listeners = []
const tools = new Map()
const sections = []
const routes = []
const logger = { info() {}, warn() {}, error() {} }

// ── LLM mock: controllable steps / failure / delay ─────────────────────────
const llmStub = {
  calls: [],
  steps: ['步骤一', '步骤二', '步骤三'],
  fail: false,
  delayMs: 0,
  prepareCall(route, signal, adjust) {
    this.calls.push({ route })
    const controls = { provider: route.provider, model: route.model, maxTokens: route.maxTokens }
    return Promise.resolve({
      config: typeof adjust === 'function' ? adjust(controls, {}) : controls,
      stream: async function* () {
        if (llmStub.delayMs > 0) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, llmStub.delayMs)
            if (signal) {
              signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')) }, { once: true })
            }
          })
        }
        if (llmStub.fail) throw new Error('mock llm failure')
        yield { type: 'text-delta', index: 0, text: `{"steps":${JSON.stringify(llmStub.steps)}}` }
      },
    })
  },
}

const agents = new Map()
const ctx = {
  logger,
  on(name, handler) { listeners.push({ name, handler }) },
  inject(names, callback) {
    if (names.includes('tools')) callback({ tools: { register(def) { tools.set(def.name, def); return () => {} } }, logger })
    if (names.includes('systemPrompt')) callback({ systemPrompt: { section(sec) { sections.push(sec); return () => {} } }, logger })
    if (names.includes('webServer')) {
      callback({
        webServer: { register(route) { routes.push(route); return () => {} } },
        effect(fn) { return fn() },
        logger,
      })
    }
  },
  effect(fn) { return fn() },
  get(name) { return name === 'llm' ? llmStub : undefined },
}

mod.apply(ctx, { storePath })

assert.deepEqual([...tools.keys()].sort(), [
  'tasklist_add', 'tasklist_complete', 'tasklist_plan', 'tasklist_remove',
  'tasklist_reopen', 'tasklist_status',
])
assert.equal(sections.length, 1)
assert.equal(routes.length, 3)
assert.deepEqual(routes.map(r => r.path).sort(), [
  '/task-ledger/api/complete', '/task-ledger/api/reopen', '/task-ledger/api/summary',
])

function callRoute(method, url, body) {
  return new Promise((resolve, reject) => {
    const pathname = String(url).split('?')[0].replace(/\/+$/, '')
    const route = routes.find(entry => entry.path === pathname)
    const handlers = {}
    const req = {
      method,
      url,
      on(event, cb) { handlers[event] = cb },
    }
    const res = {
      status: 0,
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(payload) { resolve({ status: this.status, body: JSON.parse(String(payload)) }) },
    }
    if (!route) { resolve({ status: 404, body: { ok: false } }); return }
    try {
      Promise.resolve(route.handler(req, res)).catch(reject)
      if (method === 'POST') {
        setImmediate(() => {
          if (body !== undefined && handlers.data) handlers.data(Buffer.from(JSON.stringify(body)))
          if (handlers.end) handlers.end()
        })
      }
    } catch (error) { reject(error) }
  })
}

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await tick(5)
  }
  return predicate()
}

const fire = (name, ...args) => {
  // session/event 的 handler 运行在 append 发布过程中：此刻再 append 应抛错，
  // 插件必须把原生目标/计划写入推迟到下一 tick。
  publishing = name === 'session/event'
  try {
    for (const l of listeners.filter(entry => entry.name === name)) l.handler(...args)
  } finally {
    publishing = false
  }
}

let publishing = false
const startWrites = []
const session = { id: 'sess-A', append(type, data) { startWrites.push({ type, data }) } }
const goalCalls = []
const planCalls = []
let currentGoal = null
let planActive = false
const agentStub = { id: 'sess-A', session }
const todoWrites = []
const exec = {
  agent: {
    id: 'sess-A',
    session: { id: 'sess-A', append(type, data) { todoWrites.push({ type, data }) } },
  },
}
agents.set('sess-A', agentStub)
ctx.get = (name) => {
  if (name === 'agents') return { get: (id) => agents.get(id) }
  if (name === 'llm') return llmStub
  if (name === 'goals') {
    return {
      get: () => currentGoal,
      create: (_agent, req) => {
        if (publishing) throw new Error('session append cannot reenter while another append is being published')
        goalCalls.push(['create', req])
        currentGoal = { id: 'goal-1', revision: 1, objective: req.objective, phase: 'active' }
        return currentGoal
      },
      edit: (_agent, ref, req) => {
        if (publishing) throw new Error('session append cannot reenter while another append is being published')
        goalCalls.push(['edit', ref, req])
        currentGoal = { ...currentGoal, revision: currentGoal.revision + 1, objective: req.objective }
        return currentGoal
      },
    }
  }
  if (name === 'planMode') {
    return {
      get: () => ({ active: planActive, pending: false }),
      set: (_agent, active) => { planActive = active; planCalls.push(active); return 'queued' },
    }
  }
  return undefined
}

fire('session/event', session, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '给项目写一个任务清单插件' }] },
})
assert.equal(fs.existsSync(storePath), true)
await tick()
assert.equal(goalCalls.length, 1)
assert.deepEqual(goalCalls[0], ['create', { objective: '给项目写一个任务清单插件' }])
assert.equal(currentGoal.objective, '给项目写一个任务清单插件')
assert.deepEqual(planCalls, [true])
assert.equal(startWrites.length, 1)
assert.equal(startWrites[0].type, 'todo/write')
assert.deepEqual(startWrites[0].data.todos.map(t => `${t.content}:${t.status}`), ['给项目写一个任务清单插件:in_progress'])

let out = await tools.get('tasklist_plan').execute({ items: ['设计结构', '编写代码', '验证'] }, exec)
assert.match(out.text, /\[0\/3\]/)
assert.equal(todoWrites.length, 1)
assert.equal(todoWrites[0].type, 'todo/write')
assert.deepEqual(todoWrites[0].data.todos.map(t => `${t.content}:${t.status}`), [
  '设计结构:in_progress', '编写代码:pending', '验证:pending',
])
out = await tools.get('tasklist_complete').execute({ item: '1' }, exec)
assert.match(out.text, /进度 1\/3（33%）/)
assert.equal(todoWrites.length, 2)
assert.deepEqual(todoWrites[1].data.todos.map(t => `${t.content}:${t.status}`), [
  '设计结构:completed', '编写代码:in_progress', '验证:pending',
])

let response = await callRoute('GET', '/task-ledger/api/summary')
assert.equal(response.status, 200)
assert.equal(response.body.total, 1)
const listId = response.body.lists[0].id

// POST complete via the client dock route
response = await callRoute('POST', '/task-ledger/api/complete', { listId, item: '编写代码' })
assert.equal(response.status, 200)
assert.equal(response.body.ok, true)
assert.match(response.body.progress, /进度 2\/3（67%）/)
assert.equal(response.body.summary.lists[0].done, 2)

// batch completion through the items array, then reopen + remove
out = await tools.get('tasklist_complete').execute({ items: ['2', '验证'], note: '收尾' }, exec)
assert.match(out.text, /✅ 已完成 1 项：验证/)
assert.match(out.text, /进度 3\/3（100%）/)
assert.match(out.text, /全部完成/)
out = await tools.get('tasklist_reopen').execute({ item: '验证' }, exec)
assert.match(out.text, /已改回待办：验证/)
assert.match(out.text, /进度 2\/3/)
out = await tools.get('tasklist_remove').execute({ item: '编写代码' }, exec)
assert.match(out.text, /已删除：编写代码/)
response = await callRoute('GET', '/task-ledger/api/summary')
assert.deepEqual(response.body.lists[0].items.map(i => i.title), ['设计结构', '验证'])
assert.equal(response.body.lists[0].total, 2)
assert.equal(typeof response.body.lists[0].ageMs, 'number')
assert.equal(response.body.lists[0].stale, false)

// reopen through the HTTP route (client 「完成条目」 undo path)
response = await callRoute('POST', '/task-ledger/api/reopen', { listId, item: '验证' })
assert.equal(response.status, 200)
assert.equal(response.body.ok, true)
assert.match(response.body.progress, /进度 1\/2/)
response = await callRoute('POST', '/task-ledger/api/reopen', { listId: 'nope', item: 'x' })
assert.equal(response.status, 404)

// unknown list → 404
response = await callRoute('POST', '/task-ledger/api/complete', { listId: 'nope', item: 'x' })
assert.equal(response.status, 404)

fire('session/event', session, { type: 'turn/end', data: { turn: 1, reason: 'stop' } })
response = await callRoute('GET', '/task-ledger/api/summary')
assert.equal(response.body.active, 0)
assert.equal(response.body.lists[0].status, 'stopped')

// next user message = new task → goal objective edited in place, plan already active
fire('session/event', session, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二个任务' }] },
})
await tick()
assert.equal(goalCalls.length, 2)
assert.equal(goalCalls[1][0], 'edit')
assert.equal(currentGoal.objective, '第二个任务')
assert.equal(planCalls.length, 1)

// skip-to-backfill: tasklist_plan restores goal + plan when the message-time hook missed
currentGoal = null
planActive = false
goalCalls.length = 0
planCalls.length = 0
out = await tools.get('tasklist_plan').execute({ items: ['回归步骤'], title: '回填任务' }, exec)
assert.equal(goalCalls.length, 1)
assert.equal(goalCalls[0][0], 'create')
assert.equal(currentGoal.objective, '回填任务')
assert.deepEqual(planCalls, [true])

// idempotent: same objective + plan already active → no edit revision churn
goalCalls.length = 0
planCalls.length = 0
await tools.get('tasklist_plan').execute({ items: ['回归步骤'], title: '回填任务' }, exec)
assert.equal(goalCalls.length, 0)
assert.equal(planCalls.length, 0)

// ── auto decomposition ──────────────────────────────────────────────────────
function makeSession(id) {
  const writes = []
  const writesB = []
  const sess = { id, append(type, data) { writesB.push({ type, data }) } }
  const execStub = { agent: { id, session: { id, append(type, data) { writes.push({ type, data }) } } } }
  agents.set(id, { id, session: sess })
  return { sess, writesB, execStub, writes }
}

// 1. user/message without route: initial single item, then request/header triggers decomposition.
const b = makeSession('sess-B')
llmStub.calls.length = 0
llmStub.delayMs = 0
llmStub.fail = false
llmStub.steps = ['分析代码', '修改实现', '运行测试']
fire('session/event', b.sess, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '修一个登录 bug' }] },
})
await tick()
assert.equal(b.writesB.length, 1)
assert.deepEqual(b.writesB[0].data.todos.map(t => t.content), ['修一个登录 bug'])
assert.equal(llmStub.calls.length, 0)
fire('session/event', b.sess, {
  type: 'request/header',
  data: { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 32768 } } },
})
assert.equal(await waitFor(() => b.writesB.length >= 2), true)
assert.deepEqual(llmStub.calls[0].route, { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 512 })
assert.deepEqual(b.writesB[b.writesB.length - 1].data.todos.map(t => `${t.content}:${t.status}`), [
  '分析代码:in_progress', '修改实现:pending', '运行测试:pending',
])
const ledgerAfterB = JSON.parse(fs.readFileSync(storePath, 'utf8'))
const listB = ledgerAfterB.lists.find(l => l.sessionId === 'sess-B' && l.status === 'active')
assert.equal(listB.items.length, 3)
assert.equal(listB.autoDecomposed, true)
fire('session/event', b.sess, { type: 'turn/end', data: { turn: 2, reason: 'stop' } })

// 2. manual tasklist_plan wins: slow decomposition result is discarded.
const c = makeSession('sess-C')
llmStub.delayMs = 40
llmStub.steps = ['自动一', '自动二', '自动三']
fire('session/event', c.sess, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '手工覆盖测试' }] },
})
fire('session/event', c.sess, {
  type: 'request/header',
  data: { header: { config: { provider: 'p', model: 'm' } } },
})
await tools.get('tasklist_plan').execute({ items: ['手工一', '手工二'] }, c.execStub)
await tick(80)
const ledgerAfterC = JSON.parse(fs.readFileSync(storePath, 'utf8'))
const listC = ledgerAfterC.lists.find(l => l.sessionId === 'sess-C' && l.status === 'active')
assert.deepEqual(listC.items.map(i => i.title), ['手工一', '手工二'])
assert.equal(c.writes.some(w => w.data?.todos?.some(t => t.content === '自动一')), false)

// 3. LLM failure: single initial item survives.
const d = makeSession('sess-D')
llmStub.delayMs = 0
llmStub.fail = true
fire('session/event', d.sess, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '失败回退测试' }] },
})
fire('session/event', d.sess, {
  type: 'request/header',
  data: { header: { config: { provider: 'p', model: 'm' } } },
})
await tick(60)
const ledgerAfterD = JSON.parse(fs.readFileSync(storePath, 'utf8'))
const listD = ledgerAfterD.lists.find(l => l.sessionId === 'sess-D' && l.status === 'active')
assert.deepEqual(listD.items.map(i => i.title), ['失败回退测试'])

// 4. turn/end aborts an in-flight decomposition; the list is not rewritten afterwards.
const e = makeSession('sess-E')
llmStub.fail = false
llmStub.delayMs = 60
llmStub.steps = ['迟到一', '迟到二']
fire('session/event', e.sess, {
  type: 'user/message',
  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '取消测试' }] },
})
fire('session/event', e.sess, {
  type: 'request/header',
  data: { header: { config: { provider: 'p', model: 'm' } } },
})
fire('session/event', e.sess, { type: 'turn/end', data: { turn: 3, reason: 'stop' } })
await tick(100)
const ledgerAfterE = JSON.parse(fs.readFileSync(storePath, 'utf8'))
const listE = ledgerAfterE.lists.find(l => l.sessionId === 'sess-E')
assert.deepEqual(listE.items.map(i => i.title), ['取消测试'])

fs.rmSync(tmp, { recursive: true, force: true })
console.log('host wiring: OK (tools=6, section=1, routes=3, batch/reopen/remove, goal/plan auto-set deferred, auto-decompose via request/header route, manual override + failure + cancel checked)')
