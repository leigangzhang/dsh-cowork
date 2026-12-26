/**
 * Reference extraction and existence checks for plan-check rules 17 and 18.
 *
 * Parsing is pure over text; fact resolution uses the merged tree's scripts and
 * files plus the current code exports: `MODES`/`GATES` from tools/gates and
 * `PLAN_COMMANDS` from tools/plan/cli.mjs.
 */
import { GATES } from '../gates/graph.mjs'
import { MODES } from '../gates/modes.mjs'
import { PLAN_COMMANDS } from './cli.mjs'
import { boundedQuote } from './format.mjs'
const PLACEHOLDER = /[<>*$…]/u
const MODE_GATE_SHAPE = /^[a-z][a-z0-9-]*$/u
const TEST_SUFFIXES = ['.test.mjs', '.test.js', '.test.ts', '.test.tsx']
const EDGE_PUNCTUATION = /^[`"'([{]+|[`"')\]}.,;:!?，。、；：！？）】」』]+$/gu
const GATE_IDS = new Set(GATES.map((gate) => gate.id))
const COMMANDS = new Set(PLAN_COMMANDS)
const NPM_COMMAND = /\bnpm\s+(run(?=\s)|test(?![A-Za-z0-9:_-]))/gu
const GATES_MARKER = /gates:/gu
const TEST_PATH = /tests\/[A-Za-z0-9_./-]*/gu
function stripPunctuation(text) {
  return text.replace(EDGE_PUNCTUATION, '')
}
function tokenAt(line, start) {
  let pos = start
  while (pos < line.length && /\s/u.test(line[pos])) pos += 1
  if (pos >= line.length) return null
  let end = pos
  while (end < line.length && !/\s/u.test(line[end])) end += 1
  return { raw: line.slice(pos, end), start: pos, end }
}
function afterSeparator(line, start) {
  const separator = tokenAt(line, start)
  if (separator === null || separator.raw !== '--') return null
  return tokenAt(line, separator.end)
}
function parseNpmScriptToken(line, start) {
  let pos = start
  let token = tokenAt(line, pos)
  while (token !== null && token.raw.startsWith('-')) {
    pos = token.end
    token = tokenAt(line, pos)
  }
  if (token === null || PLACEHOLDER.test(token.raw)) return null
  const name = stripPunctuation(token.raw)
  return name === '' ? null : { name, after: token.end }
}
function gatesRefs(line, lineNumber, index, after) {
  const arg = afterSeparator(line, after)
  if (arg === null) return [{ ref: { kind: 'npm-script', name: 'gates', text: 'npm run gates', line: lineNumber }, index }]
  if (PLACEHOLDER.test(arg.raw)) return []
  const word = stripPunctuation(arg.raw)
  if (word === 'run') {
    const gateToken = tokenAt(line, arg.end)
    if (gateToken === null || PLACEHOLDER.test(gateToken.raw)) return []
    const gate = stripPunctuation(gateToken.raw)
    if (!MODE_GATE_SHAPE.test(gate)) return []
    return [{ ref: { kind: 'gates', gate, text: `npm run gates -- run ${gate}`, line: lineNumber }, index }]
  }
  if (word.startsWith('-')) return [{ ref: { kind: 'npm-script', name: 'gates', text: 'npm run gates', line: lineNumber }, index }]
  const parts = word.split('|')
  if (!parts.every((part) => MODE_GATE_SHAPE.test(part))) return []
  return parts.map((mode) => ({
    ref: { kind: 'gates', mode, gate: null, text: `npm run gates -- ${mode}`, line: lineNumber },
    index,
  }))
}
function devPlanRefs(line, lineNumber, index, after) {
  const arg = afterSeparator(line, after)
  if (arg === null) return [{ ref: { kind: 'npm-script', name: 'dev:plan', text: 'npm run dev:plan', line: lineNumber }, index }]
  if (PLACEHOLDER.test(arg.raw)) return []
  const command = stripPunctuation(arg.raw)
  if (!MODE_GATE_SHAPE.test(command)) return []
  return [{ ref: { kind: 'dev-plan', command, text: `npm run dev:plan -- ${command}`, line: lineNumber }, index }]
}
function scanNpmCommands(line, lineNumber) {
  const refs = []
  NPM_COMMAND.lastIndex = 0
  let match = NPM_COMMAND.exec(line)
  while (match !== null) {
    const index = match.index
    if (match[1] === 'test') {
      refs.push({ ref: { kind: 'npm-script', name: 'test', text: 'npm test', line: lineNumber }, index })
    } else {
      const parsed = parseNpmScriptToken(line, match.index + match[0].length)
      if (parsed !== null) {
        if (parsed.name === 'gates') refs.push(...gatesRefs(line, lineNumber, index, parsed.after))
        else if (parsed.name === 'dev:plan') refs.push(...devPlanRefs(line, lineNumber, index, parsed.after))
        else refs.push({ ref: { kind: 'npm-script', name: parsed.name, text: `npm run ${parsed.name}`, line: lineNumber }, index })
      }
    }
    match = NPM_COMMAND.exec(line)
  }
  return refs
}
function markerScanEnd(line, start) {
  let end = start
  while (end < line.length && /[A-Za-z0-9<>*$…/_-]/u.test(line[end])) end += 1
  return end
}
function markerReference(raw, lineNumber) {
  if (raw === '' || PLACEHOLDER.test(raw)) return null
  const parts = raw.split('/')
  if (parts.length > 2 || !parts.every((part) => MODE_GATE_SHAPE.test(part))) return null
  return { kind: 'gates-marker', mode: parts[0], gate: parts[1] ?? null, text: `gates:${raw}`, line: lineNumber }
}
function scanGatesMarkers(line, lineNumber) {
  const refs = []
  GATES_MARKER.lastIndex = 0
  let match = GATES_MARKER.exec(line)
  while (match !== null) {
    const start = match.index
    const end = markerScanEnd(line, start + match[0].length)
    GATES_MARKER.lastIndex = end
    const insideWord = start > 0 && /[A-Za-z0-9_]/u.test(line[start - 1])
    if (!insideWord) {
      const ref = markerReference(line.slice(start + match[0].length, end), lineNumber)
      if (ref !== null) refs.push({ ref, index: start })
    }
    match = GATES_MARKER.exec(line)
  }
  return refs
}
function scanTestPaths(line, lineNumber) {
  const refs = []
  TEST_PATH.lastIndex = 0
  let match = TEST_PATH.exec(line)
  while (match !== null) {
    const start = match.index
    if (start > 0 && /[A-Za-z0-9_./-]/u.test(line[start - 1])) {
      match = TEST_PATH.exec(line)
      continue
    }
    const path = match[0].replace(/\.+$/u, '')
    if (TEST_SUFFIXES.some((suffix) => path.endsWith(suffix))) {
      refs.push({ ref: { kind: 'test-path', path, text: path, line: lineNumber }, index: start })
    }
    match = TEST_PATH.exec(line)
  }
  return refs
}
/**
 * Extract every recognized reference from text, in line and column order.
 *
 * @param {string} text Text to scan.
 * @returns {Array<object>} References with kind, display text, and 1-based line.
 */
export function extractReferences(text) {
  const refs = []
  const lines = String(text).split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1
    const line = lines[index]
    const found = [
      ...scanNpmCommands(line, lineNumber),
      ...scanGatesMarkers(line, lineNumber),
      ...scanTestPaths(line, lineNumber),
    ]
    found.sort((left, right) => left.index - right.index)
    refs.push(...found.map((entry) => entry.ref))
  }
  return refs
}
function factSet(value) {
  if (value instanceof Set) return value
  return new Set(Array.isArray(value) ? value : [])
}
function modeMissing(mode) {
  return `mode ${boundedQuote(mode)} 不存在`
}
function gateMissing(gate) {
  return `gate ${boundedQuote(gate)} 不存在`
}
function gatesReasons(ref, scripts) {
  const reasons = []
  if (!scripts.has('gates')) reasons.push('package.json 的 scripts 没有 "gates"')
  if (ref.gate !== null && ref.gate !== undefined) {
    if (!GATE_IDS.has(ref.gate)) reasons.push(gateMissing(ref.gate))
    else if (ref.mode !== null && ref.mode !== undefined && !Object.hasOwn(MODES, ref.mode)) reasons.push(modeMissing(ref.mode))
    return reasons
  }
  if (!Object.hasOwn(MODES, ref.mode)) reasons.push(modeMissing(ref.mode))
  return reasons
}
function markerReasons(ref) {
  if (!Object.hasOwn(MODES, ref.mode)) return [modeMissing(ref.mode)]
  if (ref.gate === null || ref.gate === undefined) return []
  if (!GATE_IDS.has(ref.gate)) return [gateMissing(ref.gate)]
  if (!MODES[ref.mode].includes(ref.gate)) {
    return [`gate ${boundedQuote(ref.gate)} 不属于 mode ${boundedQuote(ref.mode)}`]
  }
  return []
}
function devPlanReasons(ref, scripts) {
  const reasons = []
  if (!scripts.has('dev:plan')) reasons.push('package.json 的 scripts 没有 "dev:plan"')
  if (!COMMANDS.has(ref.command)) reasons.push(`dev:plan 命令 ${boundedQuote(ref.command)} 不存在`)
  return reasons
}
function reasonList(ref, scripts, existingPaths) {
  if (ref.kind === 'npm-script') {
    return scripts.has(ref.name) ? [] : [`package.json 的 scripts 没有 ${boundedQuote(ref.name)}`]
  }
  if (ref.kind === 'gates') return gatesReasons(ref, scripts)
  if (ref.kind === 'gates-marker') return markerReasons(ref)
  if (ref.kind === 'dev-plan') return devPlanReasons(ref, scripts)
  if (ref.kind === 'test-path' && !existingPaths.has(ref.path)) return ['合并后的树里没有这个文件']
  return []
}
/**
 * Check extracted references against the merged tree and current code.
 *
 * @param {Array<object>} refs References from `extractReferences`.
 * @param {{scripts?: Set<string>|string[], existingPaths?: Set<string>|string[]}} [facts] Existence facts.
 * @returns {Array<{ref: object, reasons: string[]}>} Missing references with reasons.
 */
export function checkReferences(refs, facts = {}) {
  const scripts = factSet(facts.scripts)
  const existingPaths = factSet(facts.existingPaths)
  const missing = []
  for (const ref of refs) {
    const reasons = reasonList(ref, scripts, existingPaths)
    if (reasons.length > 0) missing.push({ ref, reasons })
  }
  return missing
}