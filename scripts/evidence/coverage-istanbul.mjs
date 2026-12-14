#!/usr/bin/env node
/**
 * Convert merged LCOV into the Istanbul `coverage-final.json` that
 * `fallow audit --coverage` and `fallow health --coverage` read.
 *
 * The unit lane's merged `coverage/unit.lcov` keeps only statement records: V8
 * block and function ranges are not stable across processes, so the canonical
 * report drops them. CRAP scoring needs the function records the per-process
 * reports carry, so the lane converts `mergeLcovRecords` output (not the
 * canonical file) and keeps the canonical LCOV for the coverage gate.
 *
 * A LCOV function holds a start line and a name, not an end line or a column.
 * The end of a function is therefore the line before the next function starts,
 * and the last function ends at the file's last DA line. Columns are always 0.
 * A file with statement records but no FN/FNDA records is a valid entry with an
 * empty function map; an empty record set is a valid empty coverage object.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { mergeLcovRecords, parseLcov } from './coverage-lcov.mjs'
import { runScript } from './cli-support.mjs'

/** Istanbul column for every synthesized range; LCOV has no column data. */
const LCOV_COLUMN = 0

/** A zero-width source range on one line. */
function lineRange(line) {
  return {
    start: { line, column: LCOV_COLUMN },
    end: { line, column: LCOV_COLUMN },
  }
}

/** A source range that spans whole lines. */
function blockRange(start, end) {
  return {
    start: { line: start, column: LCOV_COLUMN },
    end: { line: end, column: LCOV_COLUMN },
  }
}

/**
 * The Istanbul path for one LCOV SF record.
 *
 * Paths under `root` become POSIX paths relative to it, so the artifact is
 * independent of the checkout directory the unit job ran in. An absolute path
 * outside the root is kept as-is (fallow can still read it). Both forms were
 * verified against `fallow audit --coverage`; the relative form is the one that
 * survives the unit job's workspace path differing from code-health's.
 *
 * @param {string} sourceFile The LCOV `SF:` path.
 * @param {string} root Project root.
 * @returns {string} Istanbul map key.
 */
function coveragePathFor(sourceFile, root) {
  const absolute = isAbsolute(sourceFile) ? sourceFile : resolve(root, sourceFile)
  const relativePath = relative(root, absolute)
  if (relativePath !== '' && !relativePath.startsWith('..') && !isAbsolute(relativePath)) {
    return relativePath.split(sep).join('/')
  }
  return sourceFile.split(sep).join('/')
}

/** One file's functions, ordered by start line then name. */
function sortedFunctions(record) {
  return [...record.functions.entries()]
    .map(([key, count]) => {
      const comma = key.indexOf(':')
      return {
        line: Number.parseInt(key.slice(0, comma), 10),
        name: key.slice(comma + 1),
        count,
      }
    })
    .sort((left, right) => left.line - right.line || left.name.localeCompare(right.name))
}

/**
 * Istanbul coverage for one LCOV record.
 *
 * `statementMap`/`s` are synthesized one-per-DA-line. `fnMap`/`f` come from
 * FN/FNDA. A function with the same name on two lines keeps two entries, keyed
 * by sorted position; fallow matches functions by name and line, so collapsing
 * them would misattribute one function's coverage to the other.
 *
 * @param {string} sourcePath Istanbul map key.
 * @param {{lines: Map<number, number>, functions: Map<string, number>}} record Parsed LCOV record.
 * @returns {object} One Istanbul `coverage-final.json` entry.
 */
function istanbulFileCoverage(sourcePath, record) {
  const lines = [...record.lines.keys()].sort((left, right) => left - right)
  const lastLine = lines.at(-1) ?? 0
  const statementMap = {}
  const s = {}
  lines.forEach((line, index) => {
    statementMap[index] = lineRange(line)
    s[index] = record.lines.get(line)
  })
  const functions = sortedFunctions(record)
  const fnMap = {}
  const f = {}
  functions.forEach((entry, index) => {
    const next = functions[index + 1]
    const end = Math.max(entry.line, next === undefined ? lastLine : next.line - 1)
    fnMap[index] = {
      name: entry.name,
      decl: blockRange(entry.line, entry.line),
      loc: blockRange(entry.line, end),
      line: entry.line,
    }
    f[index] = entry.count
  })
  return { path: sourcePath, statementMap, s, fnMap, f, branchMap: {}, b: {} }
}

/**
 * Convert merged LCOV records into an Istanbul coverage object.
 *
 * @param {Map<string, {lines: Map<number, number>, branches: Map<string, number>, functions: Map<string, number>}>} records Merged LCOV records.
 * @param {{root?: string}} [options] Root used to relativize LCOV paths.
 * @returns {Record<string, object>} Istanbul `coverage-final.json` object.
 */
export function istanbulCoverageFromRecords(records, { root = process.cwd() } = {}) {
  if (!(records instanceof Map)) throw new TypeError('records must be a Map returned by parseLcov or mergeLcovRecords')
  const resolvedRoot = resolve(root)
  const entries = new Map()
  for (const [sourceFile, record] of records) {
    const sourcePath = coveragePathFor(sourceFile, resolvedRoot)
    const existing = entries.get(sourcePath)
    if (existing !== undefined) {
      throw new Error(`coverage records for ${sourcePath} collide: ${existing} and ${sourceFile}`)
    }
    entries.set(sourcePath, sourceFile)
  }
  const coverage = {}
  for (const sourcePath of [...entries.keys()].sort()) {
    coverage[sourcePath] = istanbulFileCoverage(sourcePath, records.get(entries.get(sourcePath)))
  }
  return coverage
}

/**
 * Write an Istanbul coverage map atomically.
 *
 * @param {object} input
 * @param {Map<string, object>} input.records Merged LCOV records.
 * @param {string} input.outputPath Destination `coverage-final.json`.
 * @param {string} [input.root] Root used to relativize LCOV paths.
 * @returns {{files: number, functions: number}} Entry counts for the lane metadata.
 */
export function writeIstanbulCoverage({ records, outputPath, root = process.cwd() }) {
  const coverage = istanbulCoverageFromRecords(records, { root })
  mkdirSync(dirname(outputPath), { recursive: true })
  const temporary = `${outputPath}.tmp`
  writeFileSync(temporary, `${JSON.stringify(coverage)}\n`)
  renameSync(temporary, outputPath)
  let functions = 0
  for (const entry of Object.values(coverage)) functions += Object.keys(entry.fnMap).length
  return { files: Object.keys(coverage).length, functions }
}

function parseOptions(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      input: { type: 'string', multiple: true },
      output: { type: 'string' },
      root: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) return values
  const input = [...(values.input ?? []), ...positionals]
  if (input.length === 0) throw new Error('missing required --input <lcov> (repeatable) or positional LCOV paths')
  if (values.output === undefined || values.output.trim() === '') throw new Error('missing required --output <coverage-final.json>')
  return { ...values, input }
}

function main() {
  const options = parseOptions(process.argv.slice(2))
  if (options.help === true) {
    console.log('usage: node scripts/evidence/coverage-istanbul.mjs [--input <lcov>]... <lcov>... --output <coverage-final.json> [--root <dir>]')
    return
  }
  const root = resolve(options.root ?? process.cwd())
  const records = mergeLcovRecords(...options.input.map((path) => parseLcov(readFileSync(path, 'utf8'))))
  const counts = writeIstanbulCoverage({ records, outputPath: resolve(options.output), root })
  console.log(`coverage-istanbul: ${counts.files} files, ${counts.functions} functions -> ${options.output}`)
}

runScript(import.meta.url, main, 'coverage-istanbul')
