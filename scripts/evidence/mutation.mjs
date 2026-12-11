#!/usr/bin/env node
/**
 * `npm run test:mutation`: the mutation-testing CLI.
 *
 * M1's decision record owns the engine, the operators, the selection rule, the
 * ledger schema, and the gate table; this file owns only the command line.
 *
 * Usage:
 *   npm run test:mutation                              # full M2 scope
 *   npm run test:mutation -- --files 'src/domains/routing/**'
 *   npm run test:mutation -- --base origin/main         # changed lines only
 *   npm run test:mutation -- --root <lab> --tests 'tests/**'
 *   npm run test:mutation -- --json .dsh-cowork/gates/<run>/mutation.json
 *
 * Every run writes `.dsh-cowork/mutation/<run-id>.json`. The command exits 0
 * when no file is below its baseline floor (full runs) and no invariant-owner
 * file keeps a surviving mutant (changed-line runs), per PLAN-V0.6 §4.4. M3a
 * filled both parts of the baseline and made the two `mutation` graph gates
 * block.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { DEFAULT_FILE_PATTERNS, DEFAULT_TEST_PATTERNS, runMutation } from './mutation/engine.mjs'

const USAGE = [
  'usage: node scripts/evidence/mutation.mjs [--files <glob>]... [--base <ref>]',
  '                                            [--root <path>] [--tests <glob>]...',
  '                                            [--json <path>]',
].join('\n')

/**
 * Parse the mutation CLI flags.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{files: string[], tests: string[], base?: string, root?: string, json?: string, help: boolean}} Parsed flags.
 */
export function parseMutationArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      files: { type: 'string', multiple: true },
      base: { type: 'string' },
      root: { type: 'string' },
      tests: { type: 'string', multiple: true },
      json: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  return values
}

/**
 * The one-line-per-file score report.
 *
 * @param {Record<string, {score: number, mutants: number, killed: number, survived: number}>} perFile Per-file rows.
 * @returns {string[]} Report lines, file-name order.
 */
export function fileScoreLines(perFile) {
  return Object.entries(perFile).map(([file, row]) => {
    const denominator = row.mutants - (row.equivalent ?? 0)
    return `  ${row.score.toFixed(1).padStart(5)}%  ${file} (${String(row.killed)}/${String(denominator)})`
  })
}

/**
 * The final one-line verdict for one run.
 *
 * @param {object} summary Ledger summary.
 * @returns {string} Summary line.
 */
export function summaryLine(summary) {
  const denominator = summary.mutants - summary.equivalent
  const seconds = (summary.durationMs / 1000).toFixed(1)
  return `PASS test:mutation: ${String(summary.mutants)} mutants, ${String(summary.killed)} killed, `
    + `${String(summary.survived)} survived, ${String(summary.equivalent)} equivalent, `
    + `${String(summary.timeout)} timeout, ${String(summary.invalid)} invalid `
    + `(${summary.score.toFixed(1)}% on ${String(denominator)} mutants) in ${seconds}s`
}

/**
 * Run the CLI and return its exit code; never calls `process.exit`.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {object} [io] Output sinks and clock, injectable for tests.
 * @param {(line: string) => void} [io.log] Standard output sink.
 * @param {(line: string) => void} [io.error] Standard error sink.
 * @param {Date} [io.now] Clock.
 * @returns {Promise<number>} Exit code.
 */
export async function main(argv, io = {}) {
  const log = io.log ?? ((line) => console.log(line))
  const error = io.error ?? ((line) => console.error(line))
  try {
    const values = parseMutationArgs(argv)
    if (values.help) {
      log(USAGE)
      return 0
    }
    const result = await runMutation({
      root: resolve(values.root ?? process.cwd()),
      filePatterns: (values.files ?? []).length > 0 ? values.files : [...DEFAULT_FILE_PATTERNS],
      testPatterns: (values.tests ?? []).length > 0 ? values.tests : [...DEFAULT_TEST_PATTERNS],
      base: values.base ?? null,
      now: io.now,
      log: (line) => log(line),
    })
    return reportRun({ values, result, log, error })
  } catch (thrown) {
    error(`FAIL test:mutation: ${thrown instanceof Error ? thrown.message : String(thrown)}`)
    return 1
  }
}

/**
 * Report one run: the optional JSON mirror, per-file scores, and the verdict.
 *
 * @param {{values: object, result: object, log: (line: string) => void, error: (line: string) => void}} input Report input.
 * @returns {number} Exit code.
 */
function reportRun({ values, result, log, error }) {
  writeJsonMirror(values.json, result.ledger, log)
  for (const line of fileScoreLines(result.ledger.perFile)) log(line)
  if (result.problems.length > 0) {
    for (const problem of result.problems) error(`FAIL test:mutation: ${problem}`)
    return 1
  }
  log(summaryLine(result.ledger.summary))
  if (result.ledger.staleEquivalent.length > 0) {
    log(`NOTE ${String(result.ledger.staleEquivalent.length)} registered equivalent(s) matched no mutant; remove or re-register them`)
  }
  if (result.ledgerPath !== null) log(`ledger: ${result.ledgerPath}`)
  return 0
}

/**
 * Write the `--json` mirror of one ledger, when the flag is present.
 *
 * @param {string | undefined} jsonPath Requested path, or undefined.
 * @param {object} ledger Ledger to write.
 * @param {(line: string) => void} log Output sink.
 * @returns {void}
 */
function writeJsonMirror(jsonPath, ledger, log) {
  if (jsonPath === undefined) return
  const path = resolve(jsonPath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`)
  log(`ledger mirror: ${path}`)
}

/**
 * Whether this module is the process entry point.
 *
 * @param {string | undefined} argv1 The first process argument, injectable for tests.
 * @returns {boolean} True when the module was started directly.
 */
export function isMain(argv1 = process.argv[1]) {
  return argv1 !== undefined && resolve(argv1) === fileURLToPath(import.meta.url)
}

/* node:coverage ignore next 5 */
if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
