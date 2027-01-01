#!/usr/bin/env node
/**
 * `npm run check:code-health` entry point: judge one code-health audit.
 *
 * The gate graph runs this CLI directly through its npm script; it no longer
 * routes through `tools/gates/cli.mjs`. The audit report is produced by
 * `tools/code-health/fallow-audit.mjs` and judged by
 * `tools/code-health/fallow-gate.mjs`.
 *
 * Usage:
 *   npm run check:code-health [--base <ref>] [--audit <report.json>] [--coverage <path>]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { claimCoverage, withIstanbul, UNIT } from '../gates/coverage-bundle.mjs'
import { parseArgs } from 'node:util'
import { readJobFragments, writeJobSummary, writeSummaryFragment } from '../../scripts/lib/job-summary.mjs'
import { renderUnitSummary } from '../../scripts/lib/gate-summary-fragments.mjs'

const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const FALLOW_AUDIT_SCRIPT = resolve(REPOSITORY_ROOT, 'tools/code-health/fallow-audit.mjs')
const FALLOW_GATE_SCRIPT = resolve(REPOSITORY_ROOT, 'tools/code-health/fallow-gate.mjs')
const DUPES_BASELINE = 'tools/fallow-dupes-baseline.json'
/** Upper bound for one audit report on stdout. */
const AUDIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024
/** The unit lane's Istanbul report, compared to the hosted job's input path. */
const COVERAGE_PATH = 'coverage/istanbul/coverage-final.json'

const USAGE = 'usage: npm run check:code-health [--base <ref>] [--audit <report.json>] [--coverage <path>]'

/**
 * The warning printed when measured coverage is absent.
 *
 * @param {string} coveragePath Coverage path named in the message.
 * @returns {string} One-line warning with the command that produces coverage.
 */
function missingCoverageWarning(coveragePath = COVERAGE_PATH) {
  return `code-health: ${coveragePath} is missing; local complexity judgement is downgraded to a warning ` +
    '(CI code-health still blocks). Run npm run test:unit, then rerun this gate, for measured introduced/worsened counters.'
}

/** Reject an empty value for an optional path flag. */
function assertNonEmptyOption(flag, value) {
  if (value !== undefined && value.trim() === '') throw new Error(`${flag} needs a value`)
}

/**
 * Parse the CLI flags.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{command: string, help?: boolean, base?: string, audit?: string, coverage?: string}} Request.
 * @throws {Error} On an unknown flag, or when both `--base` and `--audit` are given.
 */
function parseCodeHealthArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      base: { type: 'string' },
      audit: { type: 'string' },
      coverage: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  })
  if (values.help) return { command: 'help', help: true }
  if (values.base !== undefined && values.audit !== undefined) {
    throw new Error('code-health takes --base or --audit, not both')
  }
  assertNonEmptyOption('--audit', values.audit)
  assertNonEmptyOption('--coverage', values.coverage)
  return { command: 'code-health', base: values.base, audit: values.audit, coverage: values.coverage }
}

/** Resolve one commit ref to its full SHA. */
function commitOf(cwd, ref) {
  const result = spawnSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd, encoding: 'utf8' })
  if (result.error !== undefined) throw new Error(`cannot run git: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`cannot resolve commit ${JSON.stringify(ref)}: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

/** Run the local fallow audit wrapper and return the JSON report text. */
function auditReport({ cwd, base, coveragePath }) {
  const args = [
    FALLOW_AUDIT_SCRIPT,
    '--base', base,
    '--coverage', coveragePath,
    '--dupes-baseline', DUPES_BASELINE,
    '--format', 'json',
  ]
  const result = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: AUDIT_MAX_BUFFER_BYTES,
  })
  if (result.error) throw new Error(`fallow-audit could not start: ${result.error.message}`)
  const code = result.status
  if (code !== 0 && code !== 1) throw new Error(`fallow-audit returned ${String(code)}: ${result.stderr.trim()}`)
  return result.stdout
}

/**
 * Judge one saved report through `tools/code-health/fallow-gate.mjs`.
 *
 * @param {{cwd: string, reportText: string, baseSha?: string, headSha?: string, coveragePath: string}} input Report and identity.
 * @returns {number} The gate script's exit code (0 passes, 1 fails).
 */
function judgeReport({ cwd, reportText, baseSha, headSha, coveragePath }) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-code-health-'))
  const reportPath = join(directory, 'audit.json')
  try {
    writeFileSync(reportPath, reportText, 'utf8')
    const args = [
      FALLOW_GATE_SCRIPT,
      '--audit', reportPath,
      '--coverage-input', resolve(cwd, coveragePath),
    ]
    if (baseSha !== undefined) args.push('--expect-base', baseSha)
    if (headSha !== undefined) args.push('--expect-head', headSha)
    const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' })
    if (result.error !== undefined) throw new Error(`cannot start fallow-gate: ${result.error.message}`)
    if (result.signal !== null) throw new Error(`fallow-gate ended on signal ${result.signal}`)
    return result.status ?? 1
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Run the local code-health gate.
 *
 * @param {{cwd?: string, base?: string, audit?: string, coverage?: string, stderr?: (line: string) => void}} [options] Gate inputs.
 * @returns {{exitCode: number, degraded: boolean, reason?: string}} Verdict and whether coverage was missing.
 * @throws {Error} When the audit cannot produce a report or the gate script cannot start.
 */
function runCodeHealth({
  cwd = REPOSITORY_ROOT,
  base,
  audit,
  coverage,
  missing = false,
  unitRef,
  stderr = (line) => process.stderr.write(`${line}\n`),
} = {}) {
  if (!coverage) return withIstanbul(cwd, path => runCodeHealth({ cwd, base, audit, coverage: path ?? COVERAGE_PATH, stderr, missing: !path }), unitRef)
  if (missing || !existsSync(resolve(cwd, coverage))) {
    const reason = missingCoverageWarning(coverage)
    stderr(reason)
    return { exitCode: 0, degraded: true, reason }
  }
  let reportText
  let baseSha
  let headSha
  if (audit !== undefined) {
    reportText = readFileSync(resolve(cwd, audit), 'utf8')
  } else {
    baseSha = commitOf(cwd, base ?? 'HEAD')
    headSha = commitOf(cwd, 'HEAD')
    reportText = auditReport({ cwd, base: baseSha, coveragePath: coverage })
  }
  return {
    exitCode: judgeReport({ cwd, reportText, baseSha, headSha, coveragePath: coverage }),
    degraded: false,
  }
}

/**
 * Record the fallow-gate summary fragment, or render the unit summary when the
 * fragment owner is external.
 *
 * @param {object} fallowGate Fragment payload.
 * @returns {void}
 */
function recordCodeHealthFragment(fallowGate) {
  const environment = process.env
  if (writeSummaryFragment('fallow-gate', { job: 'unit', fallowGate }, { environment })) return
  if (environment.DSH_JOB_SUMMARY_EXTERNAL === '1') return
  writeJobSummary(renderUnitSummary({
    event: environment.GITHUB_EVENT_NAME ?? 'local',
    base: environment.BASE_SHA ?? null,
    head: environment.HEAD_SHA ?? environment.GITHUB_SHA ?? null,
    codeHealth: { fallowGate },
  }), { environment })
}

function hasFallowGateFragment(environment = process.env) {
  if (typeof environment.DSH_SUMMARY_DIR !== 'string' || environment.DSH_SUMMARY_DIR === '') return false
  return readJobFragments('unit', { dir: environment.DSH_SUMMARY_DIR })
    .some((fragment) => fragment.fallowGate !== undefined)
}

/**
 * Run one `code-health` request and map failures to an exit code.
 *
 * @param {{base?: string, audit?: string, coverage?: string}} parsed Code-health request.
 * @param {string} cwd Repository root.
 * @param {(line: string) => void} stderr Error sink.
 * @returns {number} 0 passed or degraded, 1 failed.
 */
function runCodeHealthCommand(parsed, cwd, stderr, unitRef) {
  try {
    const result = runCodeHealth({
      cwd,
      base: parsed.base,
      audit: parsed.audit,
      coverage: parsed.coverage,
      unitRef,
      stderr,
    })
    if (result.degraded) {
      recordCodeHealthFragment({
        ok: true,
        degraded: true,
        problems: [result.reason ?? 'code-health degraded: measured coverage missing'],
      })
    } else if (result.exitCode !== 0 && process.env.DSH_SUMMARY_DIR && !hasFallowGateFragment()) {
      recordCodeHealthFragment({
        ok: false,
        problems: [`code-health gate exited ${String(result.exitCode)} without a fallow-gate fragment`],
      })
    }
    return result.exitCode
  } catch (error) {
    const message = `gates: code-health: ${error instanceof Error ? error.message : String(error)}`
    stderr(message)
    recordCodeHealthFragment({ ok: false, problems: [message] })
    return 1
  }
}

/**
 * Run the CLI and return its exit code instead of setting it.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {{cwd?: string, stderr?: (line: string) => void, stdout?: (line: string) => void}} [options] Overrides.
 * @returns {number} Exit code.
 */
export function main(argv = process.argv.slice(2), options = {}) {
  const stdout = options.stdout ?? ((line) => console.log(line))
  const stderr = options.stderr ?? ((line) => console.error(line))
  const cwd = options.cwd ?? REPOSITORY_ROOT
  let parsed
  try {
    parsed = parseCodeHealthArgs(argv)
  } catch (error) {
    stderr(`gates: ${error.message}`)
    stderr(USAGE)
    return 2
  }
  if (parsed.help) {
    stdout(USAGE)
    return 0
  }
  return runCodeHealthCommand(parsed, cwd, stderr, options.unitRef)
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    const authorization = await claimCoverage(REPOSITORY_ROOT, 'check-code-health')
    process.exitCode = main(process.argv.slice(2), { unitRef: authorization?.sources[UNIT] })
  } catch (error) {
    console.error(`gates: code-health: ${error.message}`)
    process.exitCode = 1
  }
}
