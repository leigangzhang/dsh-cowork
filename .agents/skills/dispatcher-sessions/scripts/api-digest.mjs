#!/usr/bin/env node
/**
 * Print the exported surface of source files as a compact, line-numbered digest.
 *
 * An execution session that builds on layers merged by earlier stages needs
 * their exports, not their bodies. Reading whole files to find those exports
 * is what fills an execution session's context before it writes any code. The
 * dispatcher runs this script on the stage's base commit and names the digest
 * file in the stage task; the execution session reads the digest first and then
 * reads only the line ranges it needs (`sed -n '<a>,<b>p' <path>`).
 *
 * For each file the digest gives the path, its line count, the first sentence
 * of the file's leading doc comment, and one entry per top-level export:
 * functions and arrow-function constants as signatures without bodies, classes
 * as their non-private members, interfaces, type aliases, and enums in full up
 * to `--max-lines` (longer ones are cut and end with the `sed` range to read the
 * rest), and re-exports as written. Every entry starts with its line range.
 *
 * Usage:
 *   node .agents/skills/dispatcher-sessions/scripts/api-digest.mjs [--root <dir>] [--out <file>]
 *        [--max-lines 12] [--budget <chars>] [--no-doc] [--include-tests]
 *        <file-or-dir>...
 *
 * Directories are walked for .ts, .tsx, .mts, .mjs, and .js files; test files
 * (`*.test.*`) are skipped unless `--include-tests` is given. Output goes to
 * stdout, or to `--out`; a one-line size summary goes to stderr.
 *
 * `--budget <chars>` caps one execution session's total digest budget: the
 * command refuses to emit a digest over the budget, reports its actual
 * character count on stderr, and points at narrowing the inputs or adding
 * `--max-lines`.
 *
 * Exit codes: 0 digest written, 2 usage error or missing input, 3 over budget.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import ts from 'typescript'

/** File extensions the digest reads. */
export const SOURCE_EXTENSIONS = Object.freeze(['.ts', '.tsx', '.mts', '.mjs', '.js'])

/** Default line budget for one interface, type alias, enum, or class member list. */
export const DEFAULT_MAX_LINES = 12

/** Longest single-line rendering of a constant's initializer or a doc summary. */
const MAX_INLINE = 120

/** Collapse whitespace runs to one space. */
function oneLine(text) {
  return text.replace(/\s+/gu, ' ').trim()
}

/** Shorten a one-line string to the inline budget. */
function clip(text, limit = MAX_INLINE) {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/** First sentence of a JSDoc comment, or ''. */
export function docSummary(comment) {
  const body = comment
    .replace(/^\/\*\*|\*\/$/gu, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/u, ''))
    .filter((line) => !line.trimStart().startsWith('@'))
    .join(' ')
  const text = oneLine(body)
  const end = text.search(/\.(?:\s|$)|。/u)
  return clip(end === -1 ? text : text.slice(0, end + 1))
}

/** The leading JSDoc comment of a node, or ''. */
function leadingDoc(node, source) {
  const ranges = ts.getLeadingCommentRanges(source.text, node.pos) ?? []
  const docs = ranges.filter((range) => source.text.startsWith('/**', range.pos))
  if (docs.length === 0) return ''
  const last = docs[docs.length - 1]
  return source.text.slice(last.pos, last.end)
}

/** 1-based first and last line of a node, without its leading trivia. */
function lineRange(node, source) {
  const start = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
  const end = source.getLineAndCharacterOfPosition(node.getEnd()).line + 1
  return { start, end }
}

/** Whether a statement carries the `export` modifier. */
function isExported(node) {
  return (ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export) !== 0
}

/** Source text from a node's start up to (not including) a child node. */
function textBefore(node, child, source) {
  return source.text.slice(node.getStart(source), child.getStart(source))
}

/** A function-like declaration rendered without its body. */
function signatureOf(node, source) {
  if (node.body === undefined) return oneLine(node.getText(source)).replace(/;$/u, '')
  return oneLine(textBefore(node, node.body, source))
}

/** Full text, cut to `maxLines` lines with a pointer to the rest. */
function boundedText(node, source, path, maxLines) {
  const lines = node.getText(source).split('\n')
  if (lines.length <= maxLines) return lines.join('\n')
  const { start, end } = lineRange(node, source)
  const shown = lines.slice(0, maxLines).join('\n')
  return `${shown}\n  … +${String(lines.length - maxLines)} lines: sed -n '${String(start + maxLines)},${String(end)}p' ${path}`
}

/** Whether a class member is visible outside the class. */
function isPublicMember(member) {
  const flags = ts.getCombinedModifierFlags(member)
  if ((flags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0) return false
  return !(member.name !== undefined && ts.isPrivateIdentifier(member.name))
}

/** One class member rendered as a signature. */
function memberSignature(member, source) {
  if (ts.isPropertyDeclaration(member)) {
    const withoutInit = member.initializer === undefined ? member.getText(source) : textBefore(member, member.initializer, source)
    return oneLine(withoutInit).replace(/\s*=\s*$/u, '').replace(/;$/u, '')
  }
  return signatureOf(member, source)
}

/** A class rendered as its heading and non-private members. */
function classDigest(node, source, maxLines) {
  const heading = oneLine(source.text.slice(node.getStart(source), node.members.pos)).replace(/\{$/u, '').trim()
  const members = node.members.filter((member) => !ts.isSemicolonClassElement(member) && isPublicMember(member))
  const lines = members.slice(0, maxLines).map((member) => `  ${memberSignature(member, source)}`)
  if (members.length > maxLines) lines.push(`  … +${String(members.length - maxLines)} members`)
  return [`${heading} {`, ...lines, '}'].join('\n')
}

/** One exported variable declaration rendered as a signature. */
function variableDigest(declaration, keyword, source) {
  const head = `export ${keyword} ${declaration.name.getText(source)}`
  const init = declaration.initializer
  if (declaration.type !== undefined) return `${head}: ${oneLine(declaration.type.getText(source))}`
  if (init === undefined) return head
  if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
    return `${head} = ${oneLine(textBefore(init, init.body, source))}`
  }
  return `${head} = ${clip(oneLine(init.getText(source)))}`
}

/** The keyword (`const`, `let`, `var`) of a variable statement. */
function variableKeyword(statement) {
  const flags = statement.declarationList.flags
  if ((flags & ts.NodeFlags.Const) !== 0) return 'const'
  return (flags & ts.NodeFlags.Let) !== 0 ? 'let' : 'var'
}

/** Rendered body of one exported top-level statement, or null when it exports nothing. */
function statementBody(statement, source, path, maxLines) {
  if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) return clip(oneLine(statement.getText(source)), 240)
  if (!isExported(statement)) return null
  return declarationBody(statement, source, path, maxLines)
}

/** One exported declaration; the caller already checked its export modifier. */
function declarationBody(statement, source, path, maxLines) {
  if (ts.isFunctionDeclaration(statement)) return signatureOf(statement, source)
  if (ts.isClassDeclaration(statement)) return classDigest(statement, source, maxLines)
  if (ts.isVariableStatement(statement)) {
    const keyword = variableKeyword(statement)
    return statement.declarationList.declarations.map((declaration) => variableDigest(declaration, keyword, source)).join('\n')
  }
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)) {
    return boundedText(statement, source, path, maxLines)
  }
  return clip(oneLine(statement.getText(source)))
}

/** Script kind for a path, so `.mjs`/`.js` parse as JavaScript. */
function scriptKindOf(path) {
  const extension = extname(path)
  if (extension === '.tsx') return ts.ScriptKind.TSX
  return extension === '.mjs' || extension === '.js' ? ts.ScriptKind.JS : ts.ScriptKind.TS
}

/** Number of lines in a source text, not counting the trailing newline. */
function lineCountOf(text) {
  if (text.length === 0) return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

/** Digest lines for one exported entry: its range, doc sentence, and body. */
function entryLines(statement, body, source, first, withDoc) {
  const { start, end } = lineRange(statement, source)
  const doc = withDoc && statement !== first ? docSummary(leadingDoc(statement, source)) : ''
  const range = start === end ? `L${String(start)}` : `L${String(start)}-${String(end)}`
  const heading = doc === '' ? `- ${range}` : `- ${range} — ${doc}`
  return [heading, ...body.split('\n').map((line) => `    ${line}`)]
}

/**
 * The digest of one source file.
 *
 * @param {string} text File text.
 * @param {string} path Path printed in the digest (repo-relative).
 * @param {{maxLines?: number, doc?: boolean}} [options] Line budget and whether to print doc summaries.
 * @returns {{text: string, exports: number}} Markdown section and the number of export entries.
 */
export function digestSource(text, path, options = {}) {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES
  const withDoc = options.doc ?? true
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKindOf(path))
  const lines = [`## ${path} (${String(lineCountOf(text))} lines)`]
  const first = source.statements[0]
  if (withDoc && first !== undefined) {
    const fileDoc = docSummary(leadingDoc(first, source))
    if (fileDoc !== '') lines.push(fileDoc)
  }
  let exports = 0
  for (const statement of source.statements) {
    const body = statementBody(statement, source, path, maxLines)
    if (body === null) continue
    exports += 1
    lines.push(...entryLines(statement, body, source, first, withDoc))
  }
  if (exports === 0) lines.push('- (no exports)')
  return { text: lines.join('\n'), exports }
}

/** Whether a file path is one the digest reads. */
function isDigestible(path, includeTests) {
  if (!SOURCE_EXTENSIONS.includes(extname(path)) || path.endsWith('.d.ts')) return false
  return includeTests || !/\.test\.[cm]?[jt]sx?$/u.test(path)
}

/** Files under a directory, sorted, skipping `node_modules` and dot directories. */
function walk(dir, includeTests) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(path, includeTests))
    else if (entry.isFile() && isDigestible(path, includeTests)) files.push(path)
  }
  return files
}

/**
 * Absolute source files named by the inputs, in input order without duplicates.
 *
 * @param {string} root Directory relative inputs resolve against.
 * @param {string[]} inputs Files or directories.
 * @param {{includeTests?: boolean}} [options] Whether directories contribute test files.
 * @returns {string[]} Absolute file paths.
 */
export function collectFiles(root, inputs, options = {}) {
  const includeTests = options.includeTests ?? false
  const seen = new Set()
  const files = []
  for (const input of inputs) {
    const path = resolve(root, input)
    const found = statSync(path).isDirectory() ? walk(path, includeTests) : [path]
    for (const file of found) {
      if (seen.has(file)) continue
      seen.add(file)
      files.push(file)
    }
  }
  return files
}

/**
 * The whole digest for a set of files.
 *
 * @param {string} root Directory paths are printed relative to.
 * @param {string[]} files Absolute file paths.
 * @param {{maxLines?: number, doc?: boolean, read?: (path: string) => string}} [options] Digest options and a file reader.
 * @returns {{text: string, files: number, exports: number}} Markdown digest and its counts.
 */
export function buildDigest(root, files, options = {}) {
  const read = options.read ?? ((path) => readFileSync(path, 'utf8'))
  const sections = []
  let exports = 0
  for (const file of files) {
    const section = digestSource(read(file), relative(root, file), options)
    sections.push(section.text)
    exports += section.exports
  }
  const header = [
    '# API digest',
    '',
    `${String(files.length)} files, ${String(exports)} exports. Read this first; for bodies read only the line range you need: sed -n '<a>,<b>p' <path>.`,
  ].join('\n')
  return { text: `${[header, ...sections].join('\n\n')}\n`, files: files.length, exports }
}

/** A positive integer option, its fallback when absent, or a usage Error. */
function positiveInteger(raw, flag, fallback) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 1) return new Error(`${flag} must be a positive integer`)
  return value
}

/** Parsed command line, or an Error for a usage problem. */
export function parseCli(argv) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        out: { type: 'string' },
        'max-lines': { type: 'string' },
        budget: { type: 'string' },
        'no-doc': { type: 'boolean' },
        'include-tests': { type: 'boolean' },
      },
    })
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
  const maxLines = positiveInteger(parsed.values['max-lines'], '--max-lines', DEFAULT_MAX_LINES)
  if (maxLines instanceof Error) return maxLines
  const budget = positiveInteger(parsed.values.budget, '--budget', undefined)
  if (budget instanceof Error) return budget
  if (parsed.positionals.length === 0) return new Error('name at least one file or directory')
  return {
    root: resolve(parsed.values.root ?? process.cwd()),
    out: parsed.values.out,
    maxLines,
    budget,
    doc: parsed.values['no-doc'] !== true,
    includeTests: parsed.values['include-tests'] === true,
    inputs: parsed.positionals,
  }
}

/** Run the command line; returns the exit code. */
export function main(argv) {
  const cli = parseCli(argv)
  if (cli instanceof Error) {
    process.stderr.write(`api-digest: ${cli.message}\n`)
    return 2
  }
  let files
  try {
    files = collectFiles(cli.root, cli.inputs, cli)
  } catch (error) {
    process.stderr.write(`api-digest: ${error instanceof Error ? error.message : String(error)}\n`)
    return 2
  }
  const digest = buildDigest(cli.root, files, cli)
  if (cli.budget !== undefined && digest.text.length > cli.budget) {
    process.stderr.write(
      `api-digest: digest is ${String(digest.text.length)} chars, over --budget ${String(cli.budget)}; narrow the inputs or add --max-lines 6\n`,
    )
    return 3
  }
  if (cli.out === undefined) process.stdout.write(digest.text)
  else {
    mkdirSync(dirname(resolve(cli.root, cli.out)), { recursive: true })
    writeFileSync(resolve(cli.root, cli.out), digest.text)
  }
  process.stderr.write(`api-digest: ${String(digest.files)} files, ${String(digest.exports)} exports, ${String(digest.text.length)} chars\n`)
  return 0
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
