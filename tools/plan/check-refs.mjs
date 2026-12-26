/**
 * Reference extraction and existence checks for plan-check rules 17 and 18.
 *
 * Parsing is pure over text; fact resolution uses the merged tree's scripts and
 * files plus the current code exports: `MODES`/`GATES` from tools/gates and
 * `PLAN_COMMANDS` from tools/plan/commands.mjs.
 */
import { GATES } from '../gates/graph.mjs'
import { MODES } from '../gates/modes.mjs'
import { PLAN_COMMANDS } from './commands.mjs'
import { boundedQuote } from './format.mjs'

const PLACEHOLDER = /[<>*$…]/u
const SCRIPT_NAME = /[A-Za-z0-9:_.-]/u
const COMMAND_NAME = /[a-z0-9-]/u
const NON_MODE_COMMAND_NAME = /[a-z0-9:-]/u
const GATE_NON_MODE_COMMANDS = new Set(['report', 'run', 'heavy:rerun'])
const TEST_SUFFIXES = ['.test.mjs', '.test.js', '.test.ts', '.test.tsx']
const TEST_PATH_STOP = /[\s'"`()<>*$…，。、；：！？（）【】「」]/u
const TEST_PATH_CONTINUATION = /[\p{L}\p{N}_-]/u
const QUOTES = new Set(["'", '"', '`'])
const GATE_IDS = new Set(GATES.map((gate) => gate.id))
const COMMANDS = new Set(PLAN_COMMANDS)
const NPM_COMMAND = /\bnpm\s+(run(?=\s)|test(?![A-Za-z0-9:_-]))/gu
const GATES_MARKER = /gates:/gu

function skipSpace(line, start) {
  let pos = start
  while (pos < line.length && /\s/u.test(line[pos])) pos += 1
  return pos
}

function tokenAt(line, start) {
  const pos = skipSpace(line, start)
  if (pos >= line.length) return null
  let end = pos
  while (end < line.length && !/\s/u.test(line[end])) end += 1
  return { raw: line.slice(pos, end), start: pos, end }
}

function separatorEnd(line, start) {
  const separator = tokenAt(line, start)
  return separator !== null && separator.raw === '--' ? separator.end : null
}

function placeholderAt(line, end) {
  const character = line[end] ?? ''
  if (!PLACEHOLDER.test(character)) return false
  // Markdown bold closes with `**` right after a name; a single `*` stays a placeholder.
  return !(character === '*' && line[end + 1] === '*')
}

function readRawName(line, pos, pattern) {
  let end = pos
  while (end < line.length && pattern.test(line[end])) end += 1
  if (end === pos || placeholderAt(line, end)) return null
  const raw = line.slice(pos, end).replace(/[.:]+$/u, '')
  return raw === '' ? null : { name: raw, end }
}

function readName(line, start, pattern, { quote = false } = {}) {
  const quoteCharacter = quote && QUOTES.has(line[start]) ? line[start] : null
  const pos = quoteCharacter === null ? start : start + 1
  if (pos >= line.length || PLACEHOLDER.test(line[pos])) return null
  const raw = readRawName(line, pos, pattern)
  if (raw === null) return null
  const end = quoteCharacter !== null && line[raw.end] === quoteCharacter ? raw.end + 1 : raw.end
  return { name: raw.name, end }
}

function parseNpmScript(line, start) {
  let pos = start
  let token = tokenAt(line, pos)
  while (token !== null && token.raw.startsWith('-')) {
    pos = token.end
    token = tokenAt(line, pos)
  }
  return readName(line, skipSpace(line, pos), SCRIPT_NAME, { quote: true })
}

function parseModeAlternatives(line, start) {
  const names = []
  let pos = skipSpace(line, start)
  while (true) {
    const current = readName(line, pos, COMMAND_NAME, { quote: true })
    if (current === null) return null
    names.push(current.name)
    pos = current.end
    if (line[pos] !== '|') return { names, end: pos }
    pos = skipSpace(line, pos + 1)
  }
}

function gatesScriptRef(lineNumber, index) {
  return { ref: { kind: 'npm-script', name: 'gates', text: 'npm run gates', line: lineNumber }, index }
}

function gatesNonModeRef(line, lineNumber, index, sepEnd) {
  const command = readName(line, skipSpace(line, sepEnd), NON_MODE_COMMAND_NAME, { quote: true })
  if (command === null || line[command.end] === '|' || !GATE_NON_MODE_COMMANDS.has(command.name)) return null
  if (command.name !== 'run') return [gatesScriptRef(lineNumber, index)]
  const gate = readName(line, skipSpace(line, command.end), COMMAND_NAME, { quote: true })
  if (gate === null) return []
  return [{ ref: { kind: 'gates', gate: gate.name, text: `npm run gates -- run ${gate.name}`, line: lineNumber }, index }]
}

function gatesRefs(line, lineNumber, index, after) {
  const sepEnd = separatorEnd(line, after)
  if (sepEnd === null) return [gatesScriptRef(lineNumber, index)]
  if (line[skipSpace(line, sepEnd)] === '-') return [gatesScriptRef(lineNumber, index)]
  const nonMode = gatesNonModeRef(line, lineNumber, index, sepEnd)
  if (nonMode !== null) return nonMode
  const parsed = parseModeAlternatives(line, sepEnd)
  if (parsed === null) return []
  return parsed.names.map((mode) => ({
    ref: { kind: 'gates', mode, gate: null, text: `npm run gates -- ${mode}`, line: lineNumber },
    index,
  }))
}

function devPlanRefs(line, lineNumber, index, after) {
  const sepEnd = separatorEnd(line, after)
  if (sepEnd === null) return [{ ref: { kind: 'npm-script', name: 'dev:plan', text: 'npm run dev:plan', line: lineNumber }, index }]
  if (line[skipSpace(line, sepEnd)] === '-') return []
  const command = readName(line, skipSpace(line, sepEnd), COMMAND_NAME, { quote: true })
  if (command === null) return []
  return [{ ref: { kind: 'dev-plan', command: command.name, text: `npm run dev:plan -- ${command.name}`, line: lineNumber }, index }]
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
      const parsed = parseNpmScript(line, match.index + match[0].length)
      if (parsed !== null) {
        if (parsed.name === 'gates') refs.push(...gatesRefs(line, lineNumber, index, parsed.end))
        else if (parsed.name === 'dev:plan') refs.push(...devPlanRefs(line, lineNumber, index, parsed.end))
        else refs.push({ ref: { kind: 'npm-script', name: parsed.name, text: `npm run ${parsed.name}`, line: lineNumber }, index })
      }
    }
    match = NPM_COMMAND.exec(line)
  }
  return refs
}

function parseMarker(line, pos, lineNumber) {
  const mode = readName(line, pos, COMMAND_NAME, { quote: true })
  if (mode === null) return null
  if (line[mode.end] === '/') {
    const gate = readName(line, mode.end + 1, COMMAND_NAME, { quote: true })
    if (gate === null || line[gate.end] === '/') return null
    return {
      ref: { kind: 'gates-marker', mode: mode.name, gate: gate.name, text: `gates:${mode.name}/${gate.name}`, line: lineNumber },
      end: gate.end,
    }
  }
  return {
    ref: { kind: 'gates-marker', mode: mode.name, gate: null, text: `gates:${mode.name}`, line: lineNumber },
    end: mode.end,
  }
}

function scanGatesMarkers(line, lineNumber) {
  const refs = []
  GATES_MARKER.lastIndex = 0
  let match = GATES_MARKER.exec(line)
  while (match !== null) {
    const start = match.index
    const afterColon = start + match[0].length
    const insideWord = start > 0 && /[A-Za-z0-9_]/u.test(line[start - 1])
    if (insideWord) {
      GATES_MARKER.lastIndex = afterColon
    } else {
      const parsed = parseMarker(line, afterColon, lineNumber)
      if (parsed === null) {
        GATES_MARKER.lastIndex = afterColon
      } else {
        refs.push({ ref: parsed.ref, index: start })
        GATES_MARKER.lastIndex = parsed.end
      }
    }
    match = GATES_MARKER.exec(line)
  }
  return refs
}

function findTestSuffix(segment) {
  let best = null
  for (const suffix of TEST_SUFFIXES) {
    const suffixIndex = segment.indexOf(suffix, 'tests/'.length)
    if (suffixIndex === -1) continue
    if (best === null || suffixIndex < best.index || (suffixIndex === best.index && suffix.length > best.suffix.length)) {
      best = { index: suffixIndex, suffix }
    }
  }
  return best
}

function testPathBlocked(line, suffixEnd) {
  const after = line[suffixEnd] ?? ''
  if (TEST_PATH_CONTINUATION.test(after)) return true
  return after === '.' && /[\p{L}\p{N}]/u.test(line[suffixEnd + 1] ?? '')
}

function scanTestPaths(line, lineNumber) {
  const refs = []
  let search = 0
  while (search < line.length) {
    const start = line.indexOf('tests/', search)
    if (start === -1) break
    const previous = start > 0 ? line[start - 1] : ''
    if (/[A-Za-z0-9_./-]/u.test(previous)) {
      search = start + 'tests/'.length
      continue
    }
    let end = start + 'tests/'.length
    while (end < line.length && !TEST_PATH_STOP.test(line[end])) end += 1
    const segment = line.slice(start, end)
    const suffix = findTestSuffix(segment)
    if (suffix !== null) {
      const suffixEnd = start + suffix.index + suffix.suffix.length
      if (!testPathBlocked(line, suffixEnd)) {
        const path = line.slice(start, suffixEnd)
        refs.push({ ref: { kind: 'test-path', path, text: path, line: lineNumber }, index: start })
        search = suffixEnd
        continue
      }
    }
    search = start + 'tests/'.length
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
