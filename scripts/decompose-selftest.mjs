import assert from 'node:assert/strict'
import {
  DECOMPOSE_SYSTEM_PROMPT, buildDecomposeInput, parseDecomposeSteps,
  extractRoute, collectStreamText, MAX_DECOMPOSE_INPUT,
} from '../lib/decompose.js'

let passed = 0
function section(name, fn) {
  fn()
  passed += 1
  console.log(`ok ${passed} - ${name}`)
}

section('prompt carries the JSON contract and step bounds', () => {
  assert.match(DECOMPOSE_SYSTEM_PROMPT, /"steps"/)
  assert.match(DECOMPOSE_SYSTEM_PROMPT, /2 到 6 步/)
  assert.match(DECOMPOSE_SYSTEM_PROMPT, /只输出 JSON/)
})

section('input includes title and clips long messages', () => {
  const input = buildDecomposeInput('标题', 'x'.repeat(MAX_DECOMPOSE_INPUT + 50))
  assert.match(input, /任务标题：标题/)
  assert.match(input, /已截断/)
  assert.ok(input.length < MAX_DECOMPOSE_INPUT + 100)
})

section('fenced JSON parses and dedupes', () => {
  const raw = '```json\n{"steps":["分析需求","分析需求","编写代码","运行测试"]}\n```'
  assert.deepEqual(parseDecomposeSteps(raw), ['分析需求', '编写代码', '运行测试'])
})

section('bare JSON array parses', () => {
  assert.deepEqual(parseDecomposeSteps('["定位入口","修改校验","验证结果"]'), ['定位入口', '修改校验', '验证结果'])
})

section('numbered lines fall back to plain-text parsing', () => {
  const raw = '1. 读代码\n2、改实现\n第三步 不剥离前缀直接保留\n- 跑测试'
  assert.deepEqual(parseDecomposeSteps(raw), ['读代码', '改实现', '第三步 不剥离前缀直接保留', '跑测试'])
})

section('object entries and prefixes are normalized', () => {
  assert.deepEqual(parseDecomposeSteps('{"steps":[{"title":"写脚本"},{"text":"2. 运行脚本"}]}'), ['写脚本', '运行脚本'])
})

section('maxSteps caps the result', () => {
  const steps = parseDecomposeSteps('["a","b","c","d","e","f","g"]', { maxSteps: 3 })
  assert.deepEqual(steps, ['a', 'b', 'c'])
})

section('one or zero usable steps returns empty (keeps single initial item)', () => {
  assert.deepEqual(parseDecomposeSteps('{"steps":["只有一个步骤"]}'), [])
  assert.deepEqual(parseDecomposeSteps(''), [])
  assert.deepEqual(parseDecomposeSteps('```json\n[]\n```'), [])
  assert.deepEqual(parseDecomposeSteps('not a step list'), [])
})

section('malformed JSON does not leak JSON fragments as steps', () => {
  const broken = '```json\n{\n "steps": [\n  "读文件",\n  "改实现"\n ]\n}\n```'
  assert.deepEqual(parseDecomposeSteps(broken), ['读文件', '改实现'])
})

section('extractRoute reads request/header config', () => {
  assert.deepEqual(
    extractRoute({ type: 'request/header', data: { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 32768 } } } }),
    { provider: 'deepseek-account', model: 'deepseek-flash' },
  )
  assert.equal(extractRoute({ type: 'request/header', data: {} }), null)
  assert.equal(extractRoute({}), null)
})

section('collectStreamText joins text deltas and blocks', () => {
  assert.equal(collectStreamText([
    { type: 'text-delta', index: 0, text: '{"steps":' },
    { type: 'text-delta', index: 0, text: '["a","b"]}' },
  ]), '{"steps":["a","b"]}')
  assert.equal(collectStreamText([{ type: 'block-end', block: { type: 'text', text: '["a","b"]' } }]), '["a","b"]')
})

console.log(`\n${passed} sections passed, 0 failed`)
