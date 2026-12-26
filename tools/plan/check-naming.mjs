/**
 * Pure rules for plan-check rule 20: a naming-dimension PR may only rename
 * names and update their references. Git diff and blob reading stay in
 * `check.mjs`; this module receives diff entries with their content bytes.
 */
const NAME_TOKEN = /[A-Za-z0-9_$.\/@:-]+/gu
const INDENT = /^[ \t]*/u
const BLANK_RUN = /[ \t]+/gu
const HAS_LETTER = /[A-Za-z]/u
const DIGIT_START = /^[0-9]/u
const SEGMENT_SPLIT = /[.:/@-]/u
const LITERAL_NAMES = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity'])
const KEYWORDS = new Set([
  'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false',
  'finally', 'for', 'function', 'if', 'implements', 'import', 'in',
  'instanceof', 'interface', 'let', 'new', 'null', 'package', 'private',
  'protected', 'public', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'while',
  'with', 'yield', 'async', 'Infinity', 'NaN',
])

function toBytes(value) {
  if (Buffer.isBuffer(value)) return value
  if (value === undefined || value === null) return Buffer.alloc(0)
  return Buffer.from(value)
}

function isBinary(bytes) {
  if (bytes.includes(0)) return true
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return false
  } catch {
    return true
  }
}

function splitLine(line) {
  const indent = INDENT.exec(line)[0]
  const rest = line.slice(indent.length).replace(BLANK_RUN, ' ')
  const names = []
  const other = []
  let last = 0
  for (const match of rest.matchAll(NAME_TOKEN)) {
    other.push(rest.slice(last, match.index))
    names.push(match[0])
    last = match.index + match[0].length
  }
  other.push(rest.slice(last))
  return { indent, names, other }
}

function sameStrings(left, right) {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function compareText(file, oldText, newText) {
  const problems = []
  const pairs = []
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  if (oldLines.length !== newLines.length) {
    const line = Math.min(oldLines.length, newLines.length) + 1
    return {
      problems: [{ file, line, reason: `行数不同（${oldLines.length} ≠ ${newLines.length}）` }],
      pairs,
    }
  }
  for (let index = 0; index < oldLines.length; index += 1) {
    const oldLine = splitLine(oldLines[index])
    const newLine = splitLine(newLines[index])
    const line = index + 1
    if (oldLine.indent !== newLine.indent) {
      problems.push({ file, line, reason: '缩进不同' })
      continue
    }
    if (oldLine.names.length !== newLine.names.length) {
      problems.push({ file, line, reason: '名称数量不同' })
      continue
    }
    if (!sameStrings(oldLine.other, newLine.other)) {
      problems.push({ file, line, reason: '其他字符不同' })
      continue
    }
    oldLine.names.forEach((oldName, nameIndex) => {
      const newName = newLine.names[nameIndex]
      if (oldName !== newName) pairs.push({ file, line, oldName, newName })
    })
  }
  return { problems, pairs }
}

const STATUS_REASONS = new Map([['A', '新增文件'], ['D', '删除文件'], ['T', '文件类型变化']])

function entryProblem(entry) {
  const status = typeof entry.status === 'string' ? entry.status : ''
  if (status !== 'M' && !status.startsWith('R')) {
    if (STATUS_REASONS.has(status)) return STATUS_REASONS.get(status)
    if (status.startsWith('C')) return '复制文件'
    return `不支持的改动状态 ${String(entry.status)}`
  }
  if (entry.oldMode === '160000' || entry.newMode === '160000') return 'submodule 改动'
  return entry.oldMode !== entry.newMode ? '文件类型或权限变化' : null
}

function nameProblem(name) {
  if (!HAS_LETTER.test(name)) return '只由数字和标点组成'
  if (KEYWORDS.has(name)) return '是 JavaScript 关键字或字面量'
  return null
}

function significantSegments(name) {
  return name.split(SEGMENT_SPLIT).filter((segment) => DIGIT_START.test(segment) || LITERAL_NAMES.has(segment))
}

function shapeProblems(pair) {
  const issues = []
  for (const [side, name] of [['旧名称', pair.oldName], ['新名称', pair.newName]]) {
    const problem = nameProblem(name)
    if (problem !== null) issues.push({ file: pair.file, line: pair.line, reason: `${side} ${JSON.stringify(name)} ${problem}` })
  }
  return issues
}

function segmentProblem(pair) {
  if (sameStrings(significantSegments(pair.oldName), significantSegments(pair.newName))) return null
  return { file: pair.file, line: pair.line, reason: '数值或字面量变化' }
}

function pairIssues(pair, oldNames, previous) {
  const issues = shapeProblems(pair)
  const segment = segmentProblem(pair)
  if (segment !== null) issues.push(segment)
  if (oldNames.has(pair.newName)) {
    issues.push({ file: pair.file, line: pair.line, reason: '名称互换或连锁改名，机器分不清' })
  }
  if (previous !== undefined && previous !== pair.newName) {
    issues.push({
      file: pair.file,
      line: pair.line,
      reason: `同一旧名称 ${JSON.stringify(pair.oldName)} 同时改成 ${JSON.stringify(previous)} 和 ${JSON.stringify(pair.newName)}`,
    })
  }
  return issues
}

function collectEntries(entries) {
  const problems = []
  const pairs = []
  for (const entry of entries) {
    const file = entry.newPath ?? entry.oldPath ?? ''
    const problem = entryProblem(entry)
    if (problem !== null) {
      problems.push({ file, line: 1, reason: problem })
      continue
    }
    const oldBytes = toBytes(entry.oldBytes)
    const newBytes = toBytes(entry.newBytes)
    if (oldBytes.equals(newBytes)) continue
    if (isBinary(oldBytes) || isBinary(newBytes)) {
      problems.push({ file, line: 1, reason: '二进制文件内容有变化' })
      continue
    }
    const compared = compareText(file, oldBytes.toString('utf8'), newBytes.toString('utf8'))
    problems.push(...compared.problems)
    pairs.push(...compared.pairs)
  }
  return { problems, pairs }
}

function validatePairs(pairs, problems, mapping, renames) {
  const oldNames = new Set(pairs.map((pair) => pair.oldName))
  for (const pair of pairs) {
    const previous = mapping.get(pair.oldName)
    const issues = pairIssues(pair, oldNames, previous)
    if (issues.length > 0) {
      problems.push(...issues)
      continue
    }
    if (previous === undefined) {
      mapping.set(pair.oldName, pair.newName)
      renames.push({ oldName: pair.oldName, newName: pair.newName })
    }
  }
}

/**
 * Evaluate naming-dimension diff entries against steps 1-6 of rule 20.
 *
 * @param {Array<{status: string, oldMode: string, newMode: string, oldPath: string, newPath: string, oldBytes?: Buffer, newBytes?: Buffer}>} entries
 * @returns {{ok: boolean, problems: Array<{file: string, line: number, reason: string}>, renames: Array<{oldName: string, newName: string}>}}
 */
export function evaluateNamingEntries(entries) {
  const problems = []
  const mapping = new Map()
  const renames = []
  const collected = collectEntries(entries)
  problems.push(...collected.problems)
  validatePairs(collected.pairs, problems, mapping, renames)
  return { ok: problems.length === 0, problems, renames }
}
