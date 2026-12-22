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
assert.equal(contributions.length, 1)
const c = contributions[0]
assert.equal(c.name, 'tasks')
assert.equal(c.label(), '任务清单')
assert.equal(c.ui.kind, 'popupSelect')
assert.equal(captured._internal.DockBar, undefined, 'no custom dock bar is exported')

const options = captured._internal.buildOptions([
  { id: 'tl_b', title: '已完成任务', status: 'completed', updatedAt: 1, done: 2, total: 2, items: [] },
  { id: 'tl_a', title: '进行中任务', status: 'active', updatedAt: 2, done: 1, total: 3, items: [{ title: '步骤一', status: 'done' }, { title: '步骤二', status: 'pending' }] },
])
assert.equal(options[0].id, 'tl_a')
assert.equal(options[0].active, true)
assert.equal(options[0].label, '1/3  进行中任务')
assert.equal(options[0].group.name, 'active')

console.log('client wiring: OK (only command tasks registered, no dock bar, popup options built)')
