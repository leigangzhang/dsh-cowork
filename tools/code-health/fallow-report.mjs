#!/usr/bin/env node
/**
 * The local, report-only half of the `code-health` gate.
 *
 * The hosted `code-health` job is the blocking half: it runs `dev:fallow-audit`
 * and `tools/code-health/fallow-gate.mjs` asserts that `complexity_introduced` and
 * `complexity_worsened` are both zero, so a pull request cannot land the
 * finding. The gate graph runs this script instead: it prints the same two
 * counters but exits 0 when they are non-zero, so `npm run gates -- pr` reports
 * the health signal without failing a local run on an inherited baseline or a
 * new finding. The graph marks the gate `allowFailure`, which also keeps the
 * aggregate green when a report cannot be produced at all; that failure still
 * shows as a failed lane in the ledger and on the console.
 *
 * Usage:
 *   node tools/code-health/fallow-report.mjs --base <sha>
 *   node tools/code-health/fallow-report.mjs --audit <report.json>
 *
 * `--audit` reads an existing report (a saved CI artifact or a test fixture);
 * `--base` runs `fallow audit --base <sha> --format json` in this checkout.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { messageOf, readReport, runWhenMain } from './fallow-script-support.mjs'

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const FALLOW_ENTRY = resolve(REPOSITORY_ROOT, 'node_modules/fallow/bin/fallow')
/** `fallow audit` exits 1 when it reports a finding; the JSON body is still the report. */
const AUDIT_EXIT_CODES = new Set([0, 1])

const isObject = (value) => Object.prototype.toString.call(value) === '[object Object]'

/**
 * Collect every reason a saved report cannot produce the two counters.
 *
 * A report is usable for this lane when it is a complete audit object with
 * numeric attribution counters. The counters may be non-zero: reporting that
 * is the lane's job, and the CI script is the one that fails on them.
 *
 * @param {unknown} report Parsed `fallow audit --format json` output.
 * @returns {string[]} Concrete problems; an empty array means the report is usable.
 */
export function reportProblems(report) {
  if (!isObject(report)) return ['audit report is not a JSON object']
  if (report.kind !== 'audit') return [`unexpected report kind: ${String(report.kind)}`]
  if (!isObject(report.attribution)) return ['audit report has no attribution counters']
  return ['complexity_introduced', 'complexity_worsened'].flatMap((field) => counterProblems(report.attribution, field))
}

/** One attribution counter must be numeric. */
function counterProblems(attribution, field) {
  if (!Number.isFinite(attribution[field])) return [`attribution.${field} is not a number: ${String(attribution[field])}`]
  return []
}

/**
 * The two complexity counters the local lane prints.
 *
 * @param {object} report A report that passed {@link reportProblems}.
 * @returns {{ introduced: number, worsened: number }} Attribution counters.
 */
export function complexityCounts(report) {
  return {
    introduced: report.attribution.complexity_introduced,
    worsened: report.attribution.complexity_worsened,
  }
}

/** Run `fallow audit` for the compared base and parse its JSON stdout. */
function runAudit(base) {
  const result = spawnSync(
    process.execPath,
    [FALLOW_ENTRY, 'audit', '--base', base, '--format', 'json'],
    { cwd: REPOSITORY_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  if (result.error !== undefined) throw new Error(`cannot start fallow: ${result.error.message}`)
  if (!AUDIT_EXIT_CODES.has(result.status)) {
    throw new Error(`fallow audit exited ${String(result.status)}: ${result.stderr.trim()}`)
  }
  return parseAuditOutput(result)
}

/** Parse the JSON report printed by `fallow audit`. */
function parseAuditOutput(result) {
  try {
    return JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`fallow audit did not print a JSON report (${messageOf(error)}); stderr: ${result.stderr.trim()}`)
  }
}

function parseOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      audit: { type: 'string' },
      base: { type: 'string' },
    },
    strict: true,
  })
  const audit = values.audit
  const base = values.base
  if ((audit === undefined) === (base === undefined)) {
    throw new Error('pass exactly one of --audit <path> or --base <ref>')
  }
  return { audit, base }
}

/** The report named by `--audit`, or produced by `fallow` for `--base`. */
function reportFor(options) {
  if (options.audit !== undefined) return readReport(options.audit)
  return runAudit(options.base)
}

function main() {
  const options = parseOptions(process.argv.slice(2))
  const report = reportFor(options)
  const problems = reportProblems(report)
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`code-health: ${problem}\n`)
    process.exitCode = 1
    return
  }
  const counts = complexityCounts(report)
  process.stdout.write(
    `code-health: fallow ${String(report.version)} base ${String(report.base_ref)} / head ${String(report.head_sha)}: ` +
      `${String(counts.introduced)} introduced, ${String(counts.worsened)} worsened complexity findings ` +
      '(report-only; the hosted code-health job blocks on these counters)\n',
  )
}

runWhenMain(import.meta.url, 'code-health', main)
