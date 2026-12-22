/**
 * Pure helpers for the automatic task decomposition: prompt construction,
 * response parsing and route extraction. No DSH imports so the module is
 * testable with plain Node.
 */

export const MAX_DECOMPOSE_INPUT = 4000
export const MAX_STEP_LENGTH = 80

export const DECOMPOSE_SYSTEM_PROMPT = [
  '你是任务拆解器。把用户的任务拆成可独立核验的步骤，只输出 JSON，不要任何解释。',
  '格式：{"steps":["步骤 1","步骤 2","步骤 3"]}',
  '规则：',
  '- 2 到 6 步，按执行顺序排列，每步以动词开头，不超过 40 字。',
  '- 使用用户消息的语言。',
  '- 步骤具体到可核验的产出（文件、命令、测试、提交），不要写“分析需求”“开始工作”这类空步骤。',
  '- 任务本身只有一个动作时，只返回 1 个步骤。',
  '- 不输出 Markdown 代码块，不输出 JSON 之外的内容。',
].join('\n')

export function buildDecomposeInput(title, text, maxChars = MAX_DECOMPOSE_INPUT) {
  const raw = String(text == null ? '' : text).trim()
  const clipped = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(已截断)` : raw
  const heading = String(title == null ? '' : title).trim()
  return heading ? `任务标题：${heading}\n\n用户消息：\n${clipped}` : `用户消息：\n${clipped}`
}

function unwrap(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    for (const key of ['title', 'text', 'content', 'step', 'name']) {
      if (typeof value[key] === 'string') return value[key]
    }
  }
  return ''
}

function stripStepPrefix(line) {
  return String(line)
    .replace(/^\s*(?:[-*•]|\d+\s*[.、)）:]|[（(]\d+[)）])\s*/, '')
    .replace(/^["'`]+|["'`,]+$/g, '')
    .trim()
}

function cleanStep(value) {
  let text = stripStepPrefix(String(value == null ? '' : value).replace(/\s+/g, ' '))
  if (!text) return ''
  if (/^```/.test(text) || /^[{}\[\],]+$/.test(text)) return ''
  if (text.length > MAX_STEP_LENGTH) text = `${text.slice(0, MAX_STEP_LENGTH - 1)}…`
  return text
}

function normalizeList(rawList, maxSteps) {
  const out = []
  const seen = new Set()
  for (const entry of Array.isArray(rawList) ? rawList : []) {
    const step = cleanStep(unwrap(entry))
    if (!step) continue
    const key = step.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(step)
    if (out.length >= maxSteps) break
  }
  return out
}

function tryParseJson(candidate) {
  const trimmed = String(candidate || '').trim()
  if (!trimmed) return null
  try { return JSON.parse(trimmed) } catch { /* not JSON */ }
  return null
}

function candidatesFromText(raw) {
  const text = String(raw == null ? '' : raw).replace(/^\uFEFF/, '').trim()
  const candidates = []
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)
  if (fence) candidates.push(fence[1])
  const firstBrace = text.indexOf('{')
  const lastBrace = text.lastIndexOf('}')
  if (firstBrace !== -1 && lastBrace > firstBrace) candidates.push(text.slice(firstBrace, lastBrace + 1))
  const firstBracket = text.indexOf('[')
  const lastBracket = text.lastIndexOf(']')
  if (firstBracket !== -1 && lastBracket > firstBracket) candidates.push(text.slice(firstBracket, lastBracket + 1))
  return candidates
}

/**
 * Extract step titles from a model answer. Accepts fenced JSON, a bare JSON
 * object/array, or plain numbered lines. Returns `[]` when fewer than two
 * usable steps were found so callers keep the initial single-item list.
 */
export function parseDecomposeSteps(raw, { maxSteps = 6 } = {}) {
  const limit = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : 6
  const text = String(raw == null ? '' : raw).replace(/^\uFEFF/, '').trim()
  if (!text) return []

  for (const candidate of candidatesFromText(text)) {
    const parsed = tryParseJson(candidate)
    if (!parsed) continue
    const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.steps) ? parsed.steps : null
    if (!list) continue
    const steps = normalizeList(list, limit)
    if (steps.length >= 2) return steps
  }

  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => !/^```/.test(line))
    .filter(line => !/^[{}\[\]]/.test(line) && !/"steps"\s*:/.test(line))
  const steps = normalizeList(lines, limit)
  return steps.length >= 2 ? steps : []
}

/**
 * Pull `{ provider, model }` out of a `request/header` session event.
 * Returns null when the event carries no usable route.
 */
export function extractRoute(event) {
  const config = event?.data?.header?.config ?? event?.header?.config ?? event?.data?.config ?? event?.config
  const provider = config?.provider
  const model = config?.model
  if (typeof provider !== 'string' || !provider.trim()) return null
  if (typeof model !== 'string' || !model.trim()) return null
  return { provider: provider.trim(), model: model.trim() }
}

/** Collect assistant text from a streamed LLM call (text deltas or blocks). */
export function collectStreamText(chunks) {
  let text = ''
  for (const chunk of chunks) {
    if (!chunk) continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      text += chunk.text
      continue
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
      text += chunk.block.text
      continue
    }
    if (chunk.type === 'text' && typeof chunk.text === 'string') {
      text += chunk.text
    }
  }
  return text
}
