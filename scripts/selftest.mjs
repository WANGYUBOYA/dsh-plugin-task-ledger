import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  emptyLedger, loadLedger, saveLedger, startTask, planList, addItems, completeItem,
  stats, progressLine, formatList, summary, activeListFor, latestListFor, pruneLists,
  findItem, cleanTitle, mergeLists, completeMany, reopenItem, removeItem, ageMs, isStale,
} from '../lib/ledger.js'

let passed = 0
function section(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

section('startTask creates active list seeded with one item', () => {
  const ledger = emptyLedger()
  const list = startTask(ledger, { sessionId: 's1', title: '写一个插件', turn: 1 })
  assert.equal(list.status, 'active')
  assert.equal(list.title, '写一个插件')
  assert.equal(list.items.length, 1)
  assert.equal(ledger.lists.length, 1)
})

section('new task closes previous active list for same session', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务一' })
  startTask(ledger, { sessionId: 's1', title: '任务二' })
  assert.equal(ledger.lists.length, 2)
  assert.equal(ledger.lists.find(l => l.title === '任务一').status, 'stopped')
  assert.equal(activeListFor(ledger, 's1').title, '任务二')
  assert.equal(latestListFor(ledger, 's1').title, '任务二')
})

section('planList replaces items and reports 0/N', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务' })
  const r = planList(ledger, 's1', { items: ['分析', '实现', '验证'] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.list.items.map(i => i.title), ['分析', '实现', '验证'])
  assert.equal(r.list.items.every(i => i.status === 'pending'), true)
  assert.equal(stats(r.list).pct, 0)
  assert.match(formatList(r.list), /\[0\/3\]/)
})

section('completeItem reports progress and next item', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务' })
  planList(ledger, 's1', { items: ['分析', '实现', '验证'] })
  const r1 = completeItem(ledger, 's1', '1')
  assert.equal(r1.ok, true)
  assert.equal(r1.item.title, '分析')
  assert.equal(stats(r1.list).done, 1)
  assert.equal(stats(r1.list).pct, 33)
  assert.match(progressLine(r1.list), /进度 1\/3（33%）/)
  const r2 = completeItem(ledger, 's1', '实现')
  assert.equal(r2.item.title, '实现')
  assert.equal(stats(r2.list).done, 2)
})

section('completing all items marks list completed', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务' })
  planList(ledger, 's1', { items: ['a', 'b'] })
  completeItem(ledger, 's1', 'i1')
  const r = completeItem(ledger, 's1', 'i2')
  assert.equal(r.allDone, true)
  assert.equal(r.list.status, 'completed')
  assert.equal(stats(r.list).pct, 100)
  assert.equal(activeListFor(ledger, 's1'), null)
})

section('addItems appends and reopens a completed list', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务' })
  planList(ledger, 's1', { items: ['a'] })
  completeItem(ledger, 's1', '1')
  assert.equal(activeListFor(ledger, 's1'), null)
  const r = addItems(ledger, 's1', ['补一项', '再补一项'])
  assert.equal(r.ok, true)
  assert.equal(r.list.status, 'active')
  assert.deepEqual(r.list.items.map(i => i.id), ['i1', 'i2', 'i3'])
  assert.equal(findItem(r.list, 'i3').title, '再补一项')
})

section('unknown item returns error without changing state', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务' })
  planList(ledger, 's1', { items: ['a'] })
  const r = completeItem(ledger, 's1', '不存在')
  assert.equal(r.ok, false)
  assert.match(r.error, /没有找到条目/)
  assert.equal(stats(ledger.lists[0]).done, 0)
})

section('summary exposes global counts', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务一' })
  startTask(ledger, { sessionId: 's2', title: '任务二' })
  planList(ledger, 's2', { items: ['a', 'b'] })
  completeItem(ledger, 's2', '1')
  const s = summary(ledger)
  assert.equal(s.ok, true)
  assert.equal(s.total, 2)
  assert.equal(s.active, 2)
  assert.equal(s.lists[0].done + s.lists[1].done, 1)
})

section('save/load roundtrip is atomic and durable', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-ledger-'))
  const file = path.join(dir, 'task-ledger', 'ledger.json')
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '落盘' })
  planList(ledger, 's1', { items: ['x', 'y'] })
  completeItem(ledger, 's1', 'x')
  saveLedger(file, ledger)
  const loaded = loadLedger(file)
  assert.equal(loaded.lists.length, 1)
  assert.equal(loaded.lists[0].title, '落盘')
  assert.equal(loaded.lists[0].items[0].status, 'done')
  assert.equal(fs.readdirSync(path.dirname(file)).some(f => f.endsWith('.tmp')), false)
  fs.rmSync(dir, { recursive: true, force: true })
})

section('prune caps list count', () => {
  const ledger = emptyLedger()
  for (let i = 0; i < 8; i += 1) startTask(ledger, { sessionId: `s${i}`, title: `任务${i}` })
  pruneLists(ledger, 3)
  assert.equal(ledger.lists.length, 3)
})

section('cleanTitle normalizes whitespace and caps length', () => {
  assert.equal(cleanTitle('  a\n\n b  '), 'a b')
  assert.equal(cleanTitle('', '兜底'), '兜底')
  assert.ok(cleanTitle('x'.repeat(200)).length <= 80)
})

section('planList deduplicates step titles', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '任务' })
  const r = planList(ledger, 's1', { items: ['分析', '实现', '分析', '验证', '验证'] })
  assert.equal(r.ok, true)
  assert.deepEqual(r.list.items.map(i => i.title), ['分析', '实现', '验证'])
  assert.deepEqual(r.list.items.map(i => i.id), ['i1', 'i2', 'i3'])
})

section('loadLedger keeps autoDecomposed flag, defaults it to false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-ledger-'))
  const file = path.join(dir, 'ledger.json')
  const ledger = emptyLedger()
  const list = startTask(ledger, { sessionId: 's1', title: '拆解' })
  list.autoDecomposed = true
  saveLedger(file, ledger)
  assert.equal(loadLedger(file).lists[0].autoDecomposed, true)
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  delete raw.lists[0].autoDecomposed
  fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
  assert.equal(loadLedger(file).lists[0].autoDecomposed, false)
  fs.rmSync(dir, { recursive: true, force: true })
})

section('corrupt ledger falls back to the rotated .bak copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-ledger-'))
  const file = path.join(dir, 'ledger.json')
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '第一版' })
  saveLedger(file, ledger)
  startTask(ledger, { sessionId: 's2', title: '第二版' })
  saveLedger(file, ledger) // 写入前把上一版轮转成 ledger.json.bak
  fs.writeFileSync(file, '{"lists":[{"id":"broken"', 'utf8')
  const recovered = loadLedger(file)
  assert.deepEqual(recovered.lists.map(list => list.title), ['第一版'])
  const quarantined = fs.readdirSync(dir).some(name => name.startsWith('ledger.json.corrupt-'))
  assert.equal(quarantined, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

section('mergeLists keeps both sessions and prefers the newer list', () => {
  const mine = emptyLedger()
  const a = startTask(mine, { sessionId: 's1', title: '本会话' })
  a.updatedAt = 200
  const theirs = emptyLedger()
  const b = startTask(theirs, { sessionId: 's2', title: '别的会话' })
  b.updatedAt = 100
  const staleCopy = { ...b, title: '过期副本', updatedAt: 150, items: b.items }
  theirs.lists = [staleCopy]
  mergeLists(mine, theirs)
  assert.deepEqual([...mine.lists.map(list => list.title)].sort(), ['本会话', '过期副本'].sort())
  const merged = mine.lists.find(list => list.id === b.id)
  assert.equal(merged.title, '过期副本')
  // 更旧的磁盘副本不能覆盖内存里的新状态
  const older = { ...b, title: '更旧副本', updatedAt: 50, items: b.items }
  mergeLists(mine, { lists: [older] })
  assert.equal(mine.lists.find(list => list.id === b.id).title, '过期副本')
})

section('completeMany marks several refs and reports misses', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '批量' })
  planList(ledger, 's1', { items: ['一', '二', '三'] })
  const r = completeMany(ledger, 's1', ['1', '三', '不存在'], '批量完成')
  assert.equal(r.ok, true)
  assert.deepEqual(r.done.map(item => item.title), ['一', '三'])
  assert.deepEqual(r.missing, ['不存在'])
  assert.equal(stats(r.list).done, 2)
})

section('reopenItem and removeItem renumber ids', () => {
  const ledger = emptyLedger()
  startTask(ledger, { sessionId: 's1', title: '撤销' })
  planList(ledger, 's1', { items: ['一', '二', '三'] })
  completeItem(ledger, 's1', '3')
  const reopened = reopenItem(ledger, 's1', '三')
  assert.equal(reopened.ok, true)
  assert.equal(reopened.item.status, 'pending')
  assert.equal(reopened.item.completedAt, undefined)
  assert.equal(reopened.list.status, 'active')
  completeItem(ledger, 's1', '1')
  const removed = removeItem(ledger, 's1', '二')
  assert.equal(removed.ok, true)
  assert.deepEqual(removed.list.items.map(item => item.title), ['一', '三'])
  assert.deepEqual(removed.list.items.map(item => item.id), ['i1', 'i2'])
  assert.equal(removeItem(ledger, 's1', '不存在').ok, false)
})

section('isStale flags only active lists past the threshold', () => {
  const ledger = emptyLedger()
  const list = startTask(ledger, { sessionId: 's1', title: '停滞' })
  const now = list.updatedAt + 7 * 60 * 60 * 1000
  assert.equal(ageMs(list, now), 7 * 60 * 60 * 1000)
  assert.equal(isStale(list, 6 * 60 * 60 * 1000, now), true)
  assert.equal(isStale(list, 0, now), false)
  list.status = 'completed'
  assert.equal(isStale(list, 6 * 60 * 60 * 1000, now), false)
  const view = summary(ledger, { staleAfterMs: 0 })
  assert.equal(typeof view.lists[0].ageMs, 'number')
})

console.log(`\n${passed} sections passed, 0 failed`)
