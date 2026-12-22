/**
 * Global task ledger: pure state + persistence.
 *
 * The ledger is one JSON file shared by every session:
 *   <DSH_HOME>/task-ledger/ledger.json
 *
 * Every write is atomic (temp file in the same directory + rename). The module
 * has no DSH imports so it can be unit-tested with plain Node.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const LEDGER_VERSION = 1
export const DEFAULT_MAX_LISTS = 200

export function defaultStorePath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'task-ledger', 'ledger.json')
}

export function emptyLedger() {
  return { version: LEDGER_VERSION, updatedAt: 0, lists: [] }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function cleanTitle(text, fallback = '未命名任务') {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  if (!value) return fallback
  return value.length > 80 ? `${value.slice(0, 79)}…` : value
}

function normalizeItem(raw, index) {
  if (!isRecord(raw)) return null
  const item = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : `i${index + 1}`,
    title: cleanTitle(raw.title, `步骤 ${index + 1}`),
    status: raw.status === 'done' ? 'done' : 'pending',
  }
  if (raw.completedAt) item.completedAt = Number(raw.completedAt) || Date.now()
  if (typeof raw.note === 'string' && raw.note) item.note = raw.note.slice(0, 500)
  return item
}

function normalizeList(raw) {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) return null
  const items = Array.isArray(raw.items) ? raw.items.map(normalizeItem).filter(Boolean) : []
  const now = Date.now()
  return {
    id: raw.id,
    title: cleanTitle(raw.title, '未命名任务'),
    sessionId: typeof raw.sessionId === 'string' ? raw.sessionId : null,
    turn: Number.isInteger(raw.turn) ? raw.turn : null,
    status: raw.status === 'completed' || raw.status === 'stopped' ? raw.status : 'active',
    autoDecomposed: raw.autoDecomposed === true,
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
    items,
  }
}

export function loadLedger(file) {
  const read = (target) => {
    let raw
    try {
      raw = fs.readFileSync(target, 'utf8')
      const parsed = JSON.parse(raw)
      if (!isRecord(parsed) || !Array.isArray(parsed.lists)) return { ok: false, raw }
      return {
        ok: true,
        ledger: {
          version: LEDGER_VERSION,
          updatedAt: Number(parsed.updatedAt) || 0,
          lists: parsed.lists.map(normalizeList).filter(Boolean),
        },
      }
    } catch (error) {
      return { ok: false, error, raw }
    }
  }
  const primary = read(file)
  if (primary.ok) return primary.ledger
  if (typeof primary.raw === 'string' && primary.raw.length > 0) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      fs.writeFileSync(`${file}.corrupt-${stamp}`, primary.raw, 'utf8')
    } catch { /* quarantine is best-effort */ }
  }
  // A torn write or a hand edit must never wipe the ledger: fall back to the
  // rotated backup and keep the broken payload as evidence for the operator.
  const backup = read(`${file}.bak`)
  if (backup.ok) return backup.ledger
  return emptyLedger()
}

export function saveLedger(file, ledger) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  ledger.updatedAt = Date.now()
  try { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`) } catch { /* backup best-effort */ }
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  return file
}

/**
 * Fold lists read from disk into the in-memory ledger so two sessions writing
 * the shared file never drop each other's work. Same-id collisions keep the
 * newer `updatedAt`; the in-memory copy wins ties because it carries the edit
 * this process just made.
 */
export function mergeLists(target, incoming) {
  if (!isRecord(target) || !Array.isArray(target.lists)) return target
  if (!isRecord(incoming) || !Array.isArray(incoming.lists)) return target
  const index = new Map(target.lists.map(list => [list.id, list]))
  for (const list of incoming.lists) {
    const own = index.get(list.id)
    if (!own) {
      target.lists.push(list)
      index.set(list.id, list)
      continue
    }
    if ((list.updatedAt || 0) > (own.updatedAt || 0)) {
      const at = target.lists.indexOf(own)
      if (at !== -1) target.lists[at] = list
      index.set(list.id, list)
    }
  }
  target.lists.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return target
}

export function isDone(item) {
  return item.status === 'done'
}

export function stats(list) {
  const total = list.items.length
  const done = list.items.filter(isDone).length
  return {
    total,
    done,
    pending: total - done,
    pct: total === 0 ? 0 : Math.round((done / total) * 100),
  }
}

export function progressBar(done, total, width = 10) {
  const filled = total === 0 ? 0 : Math.round((done / total) * width)
  const n = Math.max(0, Math.min(width, filled))
  return '█'.repeat(n) + '░'.repeat(width - n)
}

export function progressLine(list) {
  const { total, done, pct } = stats(list)
  return `进度 ${done}/${total}（${pct}%）${progressBar(done, total)}`
}

export function formatList(list, { showItems = true } = {}) {
  const { total, done } = stats(list)
  const badge = list.status === 'completed' ? '✅' : list.status === 'stopped' ? '⏹' : '📋'
  const lines = [`${badge} ${list.title}  [${done}/${total}] ${progressBar(done, total)}`]
  if (showItems) {
    list.items.forEach((item, index) => {
      lines.push(`${index + 1}. ${item.status === 'done' ? '[x]' : '[ ]'} ${item.title}`)
    })
  }
  lines.push(progressLine(list))
  return lines.join('\n')
}

function nextItemId(list) {
  const max = list.items.reduce((acc, item) => {
    const match = /^i(\d+)$/.exec(item.id)
    return match ? Math.max(acc, Number(match[1])) : acc
  }, 0)
  return `i${max + 1}`
}

export function createList({ sessionId, title, turn }) {
  const now = Date.now()
  const id = `tl_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
  const list = {
    id,
    title: cleanTitle(title),
    sessionId: sessionId || null,
    turn: turn == null ? null : turn,
    status: 'active',
    autoDecomposed: false,
    createdAt: now,
    updatedAt: now,
    items: [],
  }
  list.items.push({ id: 'i1', title: cleanTitle(title), status: 'pending' })
  return list
}

export function pruneLists(ledger, maxLists = DEFAULT_MAX_LISTS) {
  if (!Number.isInteger(maxLists) || maxLists <= 0) return
  if (ledger.lists.length <= maxLists) return
  ledger.lists.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  ledger.lists.length = maxLists
}

export function closeList(list, status) {
  if (list.status !== 'active') return
  const { total, pending } = stats(list)
  list.status = status || (total > 0 && pending === 0 ? 'completed' : 'stopped')
  list.updatedAt = Date.now()
}

export function startTask(ledger, { sessionId, title, turn, maxLists = DEFAULT_MAX_LISTS }) {
  for (const list of ledger.lists) {
    if (sessionId && list.sessionId === sessionId && list.status === 'active') {
      closeList(list, 'stopped')
    }
  }
  const list = createList({ sessionId, title, turn })
  ledger.lists.unshift(list)
  pruneLists(ledger, maxLists)
  ledger.updatedAt = Date.now()
  return list
}

export function activeListFor(ledger, sessionId) {
  return ledger.lists.find(list => list.sessionId === (sessionId || null) && list.status === 'active') || null
}

export function latestListFor(ledger, sessionId) {
  for (const list of ledger.lists) {
    if (list.sessionId === (sessionId || null)) return list
  }
  return null
}

export function ensureActiveList(ledger, sessionId, title) {
  const active = activeListFor(ledger, sessionId)
  if (active) return active
  const list = createList({ sessionId, title: title || '未命名任务' })
  ledger.lists.unshift(list)
  ledger.updatedAt = Date.now()
  return list
}

export function planList(ledger, sessionId, { title, items, maxLists = DEFAULT_MAX_LISTS }) {
  const list = ensureActiveList(ledger, sessionId, title)
  if (title) list.title = cleanTitle(title)
  const doneByTitle = new Map(list.items.filter(isDone).map(item => [item.title, item]))
  const cleaned = (Array.isArray(items) ? items : [])
    .map(item => (typeof item === 'string' ? item : item && (item.title || item.name)))
    .map(item => cleanTitle(item, ''))
    .filter(Boolean)
  if (cleaned.length === 0) return { ok: false, error: 'items 不能为空：传入拆解后的步骤标题数组。' }
  const seen = new Set()
  const unique = []
  for (const itemTitle of cleaned) {
    if (seen.has(itemTitle)) continue
    seen.add(itemTitle)
    unique.push(itemTitle)
  }
  list.items = unique.map((itemTitle, index) => {
    const previous = doneByTitle.get(itemTitle)
    const item = { id: `i${index + 1}`, title: itemTitle, status: previous ? 'done' : 'pending' }
    if (previous && previous.completedAt) item.completedAt = previous.completedAt
    if (previous && previous.note) item.note = previous.note
    return item
  })
  const { total, pending } = stats(list)
  list.status = total > 0 && pending === 0 ? 'completed' : 'active'
  list.updatedAt = Date.now()
  ledger.updatedAt = Date.now()
  pruneLists(ledger, maxLists)
  return { ok: true, list }
}

export function addItems(ledger, sessionId, titles) {
  const list = ensureActiveList(ledger, sessionId)
  const cleaned = (Array.isArray(titles) ? titles : [titles])
    .map(title => cleanTitle(title, ''))
    .filter(Boolean)
  if (cleaned.length === 0) return { ok: false, error: '没有可追加的步骤：传入 items 数组或 title。' }
  for (const title of cleaned) {
    list.items.push({ id: nextItemId(list), title, status: 'pending' })
  }
  if (list.status === 'completed') list.status = 'active'
  list.updatedAt = Date.now()
  ledger.updatedAt = Date.now()
  return { ok: true, list }
}

export function findItem(list, ref) {
  if (ref === undefined || ref === null) return null
  const raw = String(ref).trim()
  if (!raw) return null
  const byId = list.items.find(item => item.id === raw)
  if (byId) return byId
  if (/^\d+$/.test(raw)) {
    const byIndex = list.items[Number(raw) - 1]
    if (byIndex) return byIndex
  }
  const byTitle = list.items.find(item => item.title === raw)
  if (byTitle) return byTitle
  return list.items.find(item => item.title.includes(raw)) || null
}

function finishItem(ledger, list, item, note) {
  if (item.status === 'done') return { ok: true, alreadyDone: true, list, item }
  item.status = 'done'
  item.completedAt = Date.now()
  if (typeof note === 'string' && note.trim()) item.note = note.trim().slice(0, 500)
  const { total, pending } = stats(list)
  list.status = total > 0 && pending === 0 ? 'completed' : 'active'
  list.updatedAt = Date.now()
  ledger.updatedAt = Date.now()
  return { ok: true, alreadyDone: false, list, item, allDone: pending === 0 }
}

export function completeItem(ledger, sessionId, ref, note) {
  const list = activeListFor(ledger, sessionId) || latestListFor(ledger, sessionId)
  if (!list) return { ok: false, error: '当前会话还没有任务清单：先调用 tasklist_plan。' }
  const item = findItem(list, ref)
  if (!item) {
    const available = list.items.map((entry, index) => `${index + 1}. ${entry.title}`).join('；') || '（空）'
    return { ok: false, error: `没有找到条目「${ref}」。可用条目：${available}` }
  }
  return finishItem(ledger, list, item, note)
}

export function completeById(ledger, listId, ref, note) {
  const list = ledger.lists.find(entry => entry.id === listId)
  if (!list) return { ok: false, error: `没有找到清单「${listId}」。` }
  const item = findItem(list, ref)
  if (!item) return { ok: false, error: `清单「${list.title}」里没有条目「${ref}」。` }
  return finishItem(ledger, list, item, note)
}

/** Mark several refs done in one call; unknown refs are reported, not fatal. */
export function completeMany(ledger, sessionId, refs, note) {
  const list = activeListFor(ledger, sessionId) || latestListFor(ledger, sessionId)
  if (!list) return { ok: false, error: '当前会话还没有任务清单：先调用 tasklist_plan。' }
  const wanted = (Array.isArray(refs) ? refs : [refs])
    .map(ref => String(ref == null ? '' : ref).trim())
    .filter(Boolean)
  if (wanted.length === 0) return { ok: false, error: 'items 不能为空：传入要标记完成的条目数组。' }
  const done = []
  const missing = []
  const alreadyDone = []
  for (const ref of wanted) {
    const item = findItem(list, ref)
    if (!item) { missing.push(ref); continue }
    const result = finishItem(ledger, list, item, note)
    if (result.alreadyDone) alreadyDone.push(item)
    else done.push(item)
  }
  return { ok: true, list, done, missing, alreadyDone }
}

/** Put a finished item back into the pending state (undo a wrong completion). */
export function reopenItem(ledger, sessionId, ref) {
  const list = activeListFor(ledger, sessionId) || latestListFor(ledger, sessionId)
  if (!list) return { ok: false, error: '当前会话还没有任务清单。' }
  const item = findItem(list, ref)
  if (!item) {
    const available = list.items.map((entry, index) => `${index + 1}. ${entry.title}`).join('；') || '（空）'
    return { ok: false, error: `没有找到条目「${ref}」。可用条目：${available}` }
  }
  if (item.status !== 'done') return { ok: true, alreadyPending: true, list, item }
  item.status = 'pending'
  delete item.completedAt
  list.status = 'active'
  list.updatedAt = Date.now()
  ledger.updatedAt = Date.now()
  return { ok: true, alreadyPending: false, list, item }
}

/** Drop an item from the list and renumber the remaining ids. */
export function removeItem(ledger, sessionId, ref) {
  const list = activeListFor(ledger, sessionId) || latestListFor(ledger, sessionId)
  if (!list) return { ok: false, error: '当前会话还没有任务清单。' }
  const item = findItem(list, ref)
  if (!item) {
    const available = list.items.map((entry, index) => `${index + 1}. ${entry.title}`).join('；') || '（空）'
    return { ok: false, error: `没有找到条目「${ref}」。可用条目：${available}` }
  }
  list.items = list.items.filter(entry => entry !== item)
  list.items.forEach((entry, index) => { entry.id = `i${index + 1}` })
  const { total, pending } = stats(list)
  list.status = total > 0 && pending === 0 ? 'completed' : (list.status === 'completed' ? 'active' : list.status)
  list.updatedAt = Date.now()
  ledger.updatedAt = Date.now()
  return { ok: true, list, item }
}

/** Milliseconds since the list last changed. */
export function ageMs(list, now = Date.now()) {
  return Math.max(0, now - (Number(list?.updatedAt) || now))
}

/** Flag a list that has not moved for longer than `staleAfterMs`. */
export function isStale(list, staleAfterMs = 6 * 60 * 60 * 1000, now = Date.now()) {
  if (!Number.isFinite(staleAfterMs) || staleAfterMs <= 0) return false
  return list?.status === 'active' && ageMs(list, now) >= staleAfterMs
}

export function summary(ledger, { limit = 50, staleAfterMs = 6 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const sorted = [...ledger.lists].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  const lists = sorted.slice(0, limit).map((list) => {
    const s = stats(list)
    return {
      id: list.id,
      title: list.title,
      status: list.status,
      sessionId: list.sessionId,
      createdAt: list.createdAt,
      updatedAt: list.updatedAt,
      ageMs: ageMs(list, now),
      stale: isStale(list, staleAfterMs, now),
      autoDecomposed: list.autoDecomposed === true,
      done: s.done,
      total: s.total,
      pending: s.pending,
      pct: s.pct,
      items: list.items.map(item => ({ title: item.title, status: item.status })),
    }
  })
  return {
    ok: true,
    generatedAt: now,
    total: ledger.lists.length,
    active: ledger.lists.filter(list => list.status === 'active').length,
    stale: lists.filter(entry => entry.stale).length,
    lists,
  }
}
