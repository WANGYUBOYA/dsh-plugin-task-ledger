/**
 * Offline test for the Client half: stubs window.__ModuleLoader__, captures the
 * module exports, registers the "tasks" command. No composer dock is registered.
 */
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      const requireStub = (name) => {
        if (name === 'react') return { createElement: () => null }
        throw new Error(`unexpected require: ${name}`)
      }
      captured = definition.factory(requireStub)
    },
  },
}
await import(pathToFileURL(path.resolve('lib/client.js')).href)
assert.ok(captured, 'module factory ran')
assert.deepEqual(captured.inject, ['commandUi'])

const contributions = []
const ctx = {
  effect(fn) { return fn() },
  commandUi: {
    register(contribution) { contributions.push(contribution); return () => {} },
  },
}
captured.apply(ctx)
assert.equal(contributions.length, 2)
const c = contributions[0]
assert.equal(c.name, 'tasks')
assert.equal(c.label(), '任务清单')
assert.equal(c.ui.kind, 'popupSelect')
const doneCommand = contributions[1]
assert.equal(doneCommand.name, 'taskdone')
assert.equal(doneCommand.label(), '完成条目')
assert.equal(doneCommand.ui.kind, 'popupSelect')
assert.equal(captured._internal.DockBar, undefined, 'no custom dock bar is exported')

const options = captured._internal.buildOptions([
  { id: 'tl_b', title: '已完成任务', status: 'completed', updatedAt: 1, done: 2, total: 2, items: [] },
  { id: 'tl_a', title: '进行中任务', status: 'active', updatedAt: 2, done: 1, total: 3, items: [{ title: '步骤一', status: 'done' }, { title: '步骤二', status: 'pending' }] },
])
assert.equal(options[0].id, 'tl_a')
assert.equal(options[0].active, true)
assert.equal(options[0].label, '1/3  进行中任务')
assert.equal(options[0].group.name, 'active')

// 「完成条目」只列进行中清单里未完成的条目
const pending = captured._internal.buildPendingOptions([
  { id: 'tl_c', title: '已完成任务', status: 'completed', updatedAt: 1, done: 2, total: 2, items: [{ title: '步骤一', status: 'done' }] },
  {
    id: 'tl_d', title: '进行中任务', status: 'active', updatedAt: 3, done: 1, total: 3, stale: true,
    items: [{ title: '步骤一', status: 'done' }, { title: '步骤二', status: 'pending' }],
  },
])
assert.equal(pending.length, 1)
assert.equal(pending[0].label, '步骤二')
assert.match(pending[0].detail, /1\/3\s+进行中任务/)
assert.match(pending[0].detail, /停滞/)
assert.deepEqual(captured._internal.splitOptionId(pending[0].id), { listId: 'tl_d', item: '步骤二' })

console.log('client wiring: OK (commands tasks+taskdone registered, no dock bar, list + pending pickers built)')
