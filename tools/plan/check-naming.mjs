/**
 * Pure rules for plan-check rule 20: a naming-dimension PR may only rename
 * names and update their references. Git diff and blob reading stay in
 * `check.mjs`; this module receives diff entries with their content bytes.
 *
 * Code files are parsed with TypeScript tokens; comments, string contents, and
 * all non-code files use the line-based text rules. The line-based rule cannot
 * distinguish an operator change with no spaces, such as shell `$((a/2))`,
 * from a rename; the old→new warning table hands that judgement to review.
 * Git-detected file renames share the warning table and its 20-pair cap with
 * name renames. When a file is too small or changes too much for Git to pair
 * it, Git reports delete+add and this rule fails: splitting the pure rename and
 * reference edits into two commits does not help; split them into two PRs or
 * mark the task `structure`.
 */
import { createRequire } from 'node:module'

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
const CODE_EXTENSIONS = new Map([
  ['.js', 'JS'],
  ['.mjs', 'JS'],
  ['.cjs', 'JS'],
  ['.jsx', 'JSX'],
  ['.ts', 'TS'],
  ['.mts', 'TS'],
  ['.cts', 'TS'],
  ['.tsx', 'TSX'],
])
const RENAME_LIMIT_HINT = '文件太小或改动太多时 Git 会判成一删一增而变红；把纯改名和改引用分成两个提交不起作用，要拆成两个 PR 或改标 structure'
const STATUS_REASONS = new Map([
  ['A', `新增文件（${RENAME_LIMIT_HINT}）`],
  ['D', `删除文件（${RENAME_LIMIT_HINT}）`],
  ['T', '文件类型变化'],
])
let typescriptModule

function loadTypeScript() {
  if (typescriptModule === undefined) {
    const require = createRequire(import.meta.url)
    typescriptModule = require('typescript')
  }
  return typescriptModule
}

function toBytes(value) {
  if (Buffer.isBuffer(value)) return value
  if (value === undefined || value === null) return Buffer.alloc(0)
  return Buffer.from(value)
}

function decodeText(bytes) {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function isBinary(bytes) {
  if (bytes.includes(0)) return true
  try {
    decodeText(bytes)
    return false
  } catch {
    return true
  }
}

function splitLine(line, exactWhitespace = false) {
  const indent = INDENT.exec(line)[0]
  const raw = line.slice(indent.length)
  const rest = exactWhitespace ? raw : raw.replace(BLANK_RUN, ' ')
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

function compareText(file, oldText, newText, { exactWhitespace = false, lineOffset = 0 } = {}) {
  const problems = []
  const pairs = []
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  if (oldLines.length !== newLines.length) {
    const line = lineOffset + Math.min(oldLines.length, newLines.length) + 1
    return {
      problems: [{ file, line, reason: `行数不同（${oldLines.length} ≠ ${newLines.length}）` }],
      pairs,
    }
  }
  for (let index = 0; index < oldLines.length; index += 1) {
    const oldLine = splitLine(oldLines[index], exactWhitespace)
    const newLine = splitLine(newLines[index], exactWhitespace)
    const line = lineOffset + index + 1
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

function pairIssues(pair, oldNames) {
  const issues = shapeProblems(pair)
  const segment = segmentProblem(pair)
  if (segment !== null) issues.push(segment)
  if (oldNames.has(pair.newName)) {
    issues.push({ file: pair.file, line: pair.line, reason: '名称互换或连锁改名，机器分不清' })
  }
  return issues
}

function codeExtension(path) {
  const dot = path.lastIndexOf('.')
  return dot === -1 ? null : CODE_EXTENSIONS.get(path.slice(dot).toLowerCase()) ?? null
}

function scriptKind(ts, path) {
  const kind = codeExtension(path)
  return kind === null ? ts.ScriptKind.TS : ts.ScriptKind[kind]
}

function parseCode(ts, path, text) {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind(ts, path))
}

function parseFailed(sourceFile) {
  return Array.isArray(sourceFile.parseDiagnostics) && sourceFile.parseDiagnostics.length > 0
}

function isJSDocNode(ts, node) {
  return node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode
}

function collectLeafTokens(ts, sourceFile) {
  const tokens = []
  const visit = (node) => {
    if (isJSDocNode(ts, node)) return
    const children = node.getChildren(sourceFile)
    if (children.length === 0) {
      if (node.kind === ts.SyntaxKind.SyntaxList || node.kind === ts.SyntaxKind.EndOfFileToken) return
      const start = node.getStart(sourceFile)
      const end = node.end
      if (end <= start) return
      tokens.push({ kind: node.kind, start, end, text: sourceFile.text.slice(start, end) })
      return
    }
    for (const child of children) visit(child)
  }
  visit(sourceFile)
  return tokens
}

function lineStarts(text) {
  const starts = [0]
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) starts.push(index + 1)
  }
  return starts
}

function lineAt(starts, position) {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = Math.floor((low + high + 1) / 2)
    if (starts[middle] <= position) low = middle
    else high = middle - 1
  }
  return low + 1
}

function isIdentifierKind(ts, kind) {
  return kind === ts.SyntaxKind.Identifier || kind === ts.SyntaxKind.PrivateIdentifier
}

function isLiteralKind(ts, kind) {
  return kind === ts.SyntaxKind.StringLiteral
    || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral
    || kind === ts.SyntaxKind.TemplateHead
    || kind === ts.SyntaxKind.TemplateMiddle
    || kind === ts.SyntaxKind.TemplateTail
    || kind === ts.SyntaxKind.LastTemplateToken
    || kind === ts.SyntaxKind.JsxText
    || kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
}

function literalParts(ts, kind, text) {
  if (kind === ts.SyntaxKind.JsxText || kind === ts.SyntaxKind.JsxTextAllWhiteSpaces) {
    return { quote: null, content: text }
  }
  if (kind === ts.SyntaxKind.StringLiteral) return { quote: text[0], content: text.slice(1, -1) }
  if (kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) return { quote: '`', content: text.slice(1, -1) }
  if (kind === ts.SyntaxKind.TemplateHead) return { quote: '`', content: text.slice(1, -2) }
  if (kind === ts.SyntaxKind.TemplateMiddle) return { quote: '`', content: text.slice(1, -2) }
  return { quote: '`', content: text.slice(1, -1) }
}

function compareLiteral(ts, file, oldToken, newToken, starts, problems, pairs) {
  const oldParts = literalParts(ts, oldToken.kind, oldToken.text)
  const newParts = literalParts(ts, newToken.kind, newToken.text)
  const startLine = lineAt(starts, newToken.start)
  if (oldParts.quote !== newParts.quote) {
    problems.push({ file, line: startLine, reason: '引号种类不同' })
    return
  }
  if (oldParts.content === newParts.content) return
  const compared = compareText(file, oldParts.content, newParts.content, {
    exactWhitespace: true, lineOffset: startLine - 1,
  })
  problems.push(...compared.problems)
  pairs.push(...compared.pairs)
}

function compareTokenList(ts, file, oldTokens, newTokens, starts, problems, pairs) {
  for (let index = 0; index < oldTokens.length; index += 1) {
    const oldToken = oldTokens[index]
    const newToken = newTokens[index]
    if (oldToken.kind !== newToken.kind) {
      problems.push({ file, line: lineAt(starts, newToken.start), reason: '记号种类不同' })
      continue
    }
    if (isIdentifierKind(ts, oldToken.kind)) {
      if (oldToken.text !== newToken.text) {
        pairs.push({
          file, line: lineAt(starts, newToken.start), oldName: oldToken.text, newName: newToken.text,
        })
      }
      continue
    }
    if (isLiteralKind(ts, oldToken.kind)) {
      compareLiteral(ts, file, oldToken, newToken, starts, problems, pairs)
      continue
    }
    if (oldToken.text !== newToken.text) {
      problems.push({ file, line: lineAt(starts, newToken.start), reason: '其他记号内容不同' })
    }
  }
}

const COMMENT_SCAN = /#![^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu

function commentRanges(gap) {
  COMMENT_SCAN.lastIndex = 0
  return [...gap.matchAll(COMMENT_SCAN)].map((match) => ({ start: match.index, text: match[0] }))
}

function countNewlines(text) {
  let count = 0
  for (const character of text) if (character === '\n') count += 1
  return count
}

function compareComments(file, oldGap, newGap, newGapStart, starts, problems, pairs) {
  const oldComments = commentRanges(oldGap)
  const newComments = commentRanges(newGap)
  if (oldComments.length !== newComments.length) {
    problems.push({ file, line: lineAt(starts, newGapStart), reason: '注释数量不同' })
    return
  }
  for (let index = 0; index < oldComments.length; index += 1) {
    const oldComment = oldComments[index]
    const newComment = newComments[index]
    if (oldComment.text === newComment.text) continue
    const startLine = lineAt(starts, newGapStart + newComment.start)
    const compared = compareText(file, oldComment.text, newComment.text, { lineOffset: startLine - 1 })
    problems.push(...compared.problems)
    pairs.push(...compared.pairs)
  }
}

function compareGap(file, oldGap, newGap, newGapStart, starts, problems, pairs) {
  if (countNewlines(oldGap) !== countNewlines(newGap)) {
    problems.push({ file, line: lineAt(starts, newGapStart), reason: '记号之间行数不同' })
    return
  }
  compareComments(file, oldGap, newGap, newGapStart, starts, problems, pairs)
}

function compareGaps(file, oldText, newText, oldTokens, newTokens, starts, problems, pairs) {
  for (let index = 0; index <= oldTokens.length; index += 1) {
    const oldStart = index === 0 ? 0 : oldTokens[index - 1].end
    const oldEnd = index === oldTokens.length ? oldText.length : oldTokens[index].start
    const newStart = index === 0 ? 0 : newTokens[index - 1].end
    const newEnd = index === newTokens.length ? newText.length : newTokens[index].start
    compareGap(file, oldText.slice(oldStart, oldEnd), newText.slice(newStart, newEnd), newStart, starts, problems, pairs)
  }
}

function compareIndentation(file, oldLines, newLines, problems) {
  for (let index = 0; index < oldLines.length; index += 1) {
    if (INDENT.exec(oldLines[index])[0] !== INDENT.exec(newLines[index])[0]) {
      problems.push({ file, line: index + 1, reason: '缩进不同' })
    }
  }
}

function tokenCountProblem(file, oldCount, newTokens, starts) {
  const index = Math.min(oldCount, newTokens.length - 1)
  const line = index >= 0 ? lineAt(starts, newTokens[index].start) : 1
  return { file, line, reason: `记号数量不同（${oldCount} ≠ ${newTokens.length}）` }
}

function compareCode(file, oldText, newText, oldPath, newPath) {
  const ts = loadTypeScript()
  const oldFile = parseCode(ts, oldPath, oldText)
  const newFile = parseCode(ts, newPath, newText)
  if (parseFailed(oldFile) || parseFailed(newFile)) {
    return { problems: [{ file, line: 1, reason: '无法解析' }], pairs: [] }
  }
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  if (oldLines.length !== newLines.length) {
    return {
      problems: [{
        file, line: Math.min(oldLines.length, newLines.length) + 1,
        reason: `行数不同（${oldLines.length} ≠ ${newLines.length}）`,
      }],
      pairs: [],
    }
  }
  const problems = []
  const pairs = []
  const starts = lineStarts(newText)
  compareIndentation(file, oldLines, newLines, problems)
  const oldTokens = collectLeafTokens(ts, oldFile)
  const newTokens = collectLeafTokens(ts, newFile)
  if (oldTokens.length !== newTokens.length) {
    problems.push(tokenCountProblem(file, oldTokens.length, newTokens, starts))
    return { problems, pairs }
  }
  compareTokenList(ts, file, oldTokens, newTokens, starts, problems, pairs)
  compareGaps(file, oldText, newText, oldTokens, newTokens, starts, problems, pairs)
  return { problems, pairs }
}

function isFileRenameEntry(entry) {
  return typeof entry.status === 'string' && entry.status.startsWith('R') && entry.oldPath !== entry.newPath
}

function isCodeEntry(entry) {
  return codeExtension(entry.oldPath ?? '') !== null || codeExtension(entry.newPath ?? '') !== null
}

function entryTexts(entry, file, problems) {
  const oldBytes = toBytes(entry.oldBytes)
  const newBytes = toBytes(entry.newBytes)
  if (oldBytes.equals(newBytes)) return null
  if (isBinary(oldBytes) || isBinary(newBytes)) {
    problems.push({ file, line: 1, reason: '二进制文件内容有变化' })
    return null
  }
  return { oldText: decodeText(oldBytes), newText: decodeText(newBytes) }
}

function compareEntryContent(entry, file, problems, pairs) {
  const texts = entryTexts(entry, file, problems)
  if (texts === null) return
  const compared = isCodeEntry(entry)
    ? compareCode(file, texts.oldText, texts.newText, entry.oldPath ?? '', entry.newPath ?? '')
    : compareText(file, texts.oldText, texts.newText)
  problems.push(...compared.problems)
  pairs.push(...compared.pairs)
}

function collectEntry(entry, problems, pairs, fileRenames) {
  const file = entry.newPath ?? entry.oldPath ?? ''
  const problem = entryProblem(entry)
  if (problem !== null) {
    problems.push({ file, line: 1, reason: problem })
    return
  }
  if (isFileRenameEntry(entry)) fileRenames.push({ oldPath: entry.oldPath, newPath: entry.newPath })
  compareEntryContent(entry, file, problems, pairs)
}

function collectEntries(entries) {
  const problems = []
  const pairs = []
  const fileRenames = []
  for (const entry of entries) collectEntry(entry, problems, pairs, fileRenames)
  return { problems, pairs, fileRenames }
}

function validatePairs(pairs, problems, mapping, renames) {
  const oldNames = new Set(pairs.map((pair) => pair.oldName))
  for (const pair of pairs) {
    const previous = mapping.get(pair.oldName)
    const issues = pairIssues(pair, oldNames)
    if (previous !== undefined && previous !== pair.newName) {
      issues.push({
        file: pair.file,
        line: pair.line,
        reason: `同一旧名称 ${JSON.stringify(pair.oldName)} 同时改成 ${JSON.stringify(previous)} 和 ${JSON.stringify(pair.newName)}`,
      })
    }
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
 * @returns {{ok: boolean, problems: Array<{file: string, line: number, reason: string}>, renames: Array<object>}}
 */
export function evaluateNamingEntries(entries) {
  const problems = []
  const mapping = new Map()
  const renames = []
  const collected = collectEntries(entries)
  problems.push(...collected.problems)
  validatePairs(collected.pairs, problems, mapping, renames)
  return {
    ok: problems.length === 0,
    problems,
    renames: [...renames, ...collected.fileRenames],
  }
}
