#!/usr/bin/env node
/**
 * Route `fallow health` output for local terminals and GitHub Actions.
 *
 * Locally (without `GITHUB_STEP_SUMMARY`) the wrapper runs fallow natively so
 * the full report stays on the terminal. In Actions it runs fallow with JSON
 * output, prints only the decision line, health score and deductions, baseline
 * comparison, and any remaining findings, and appends fallow's complete
 * Markdown report to `GITHUB_STEP_SUMMARY`. The JSON run's exit code is
 * propagated unchanged so the gate verdict stays fallow's own.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runWhenMain } from './fallow-script-support.mjs'
import { writeJobSummary, writeSummaryFragment } from '../../scripts/lib/job-summary.mjs'
import { renderUnitSummary } from '../../scripts/lib/gate-summary-fragments.mjs'

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const FALLOW_ENTRY = resolve(REPOSITORY_ROOT, 'node_modules/fallow/bin/fallow')
const MAX_BUFFER = 64 * 1024 * 1024

const PENALTY_ORDER = Object.freeze([
  'unit_size',
  'coupling',
  'hotspots',
  'duplication',
  'complexity',
  'p90_complexity',
  'maintainability',
  'dead_files',
  'dead_exports',
  'unused_deps',
  'circular_deps',
])

const PENALTY_TEXT = Object.freeze({
  unit_size: 'unit size',
  coupling: 'coupling',
  hotspots: 'hotspots',
  duplication: 'duplication',
  complexity: 'complexity',
  p90_complexity: 'p90 complexity',
  maintainability: 'maintainability',
  dead_files: 'dead files',
  dead_exports: 'dead exports',
  unused_deps: 'unused deps',
  circular_deps: 'circular deps',
})

/** The baseline path named by caller arguments, if any. */
function baselineFromArgs(args) {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--baseline') return args[index + 1] ?? 'baseline'
    if (args[index].startsWith('--baseline=')) return args[index].slice('--baseline='.length)
  }
  return null
}

/**
 * Decide between native terminal output and concise Actions output.
 *
 * @param {{ args?: string[], environment?: Record<string, string | undefined> }} input Caller arguments and environment.
 * @returns {{ mode: 'terminal' | 'summary', args: string[], jsonArgs: string[] | null,
 *   markdownArgs: string[] | null, summaryPath: string | null }} Invocation plan.
 */
export function resolveHealthInvocation({ args = [], environment = process.env } = {}) {
  const summaryPath = environment.GITHUB_STEP_SUMMARY
  if (summaryPath === undefined || summaryPath === '') {
    return { mode: 'terminal', args: [...args], jsonArgs: null, markdownArgs: null, summaryPath: null }
  }
  return {
    mode: 'summary',
    args: [...args],
    jsonArgs: [...args, '--format', 'json', '--quiet'],
    markdownArgs: [...args, '--format', 'markdown', '--quiet'],
    summaryPath,
  }
}

function field(value, fallback) {
  return value === undefined ? fallback : String(value)
}

function coverageField(value) {
  return value === undefined ? 'n/a' : String(value)
}

/** Render one finding completely with its identity and scoring fields. */
function findingLine(finding) {
  const where = `${field(finding.path, '(unknown)')}:${field(finding.line, '?')}`
  const severity = `${field(finding.severity, '?')}/${field(finding.effective_severity, '?')}`
  const metrics = [
    `cyclomatic=${field(finding.cyclomatic, '?')}`,
    `cognitive=${field(finding.cognitive, '?')}`,
    `lines=${field(finding.line_count, '?')}`,
    `CRAP=${field(finding.crap, '?')}`,
    `exceeded=${field(finding.exceeded, '?')}`,
    `coverage=${coverageField(finding.coverage_tier)}/${coverageField(finding.coverage_source)}`,
  ].join(' ')
  return `  ✗ ${where} ${field(finding.name, '(anonymous)')} [${severity}] ${metrics}`
}

function penaltyValue(penalties, key) {
  return Number(penalties[key] ?? 0)
}

function deductionsOf(penalties = {}) {
  const parts = []
  for (const key of PENALTY_ORDER) {
    const value = penaltyValue(penalties, key)
    if (value > 0) parts.push(`${PENALTY_TEXT[key]} -${value.toFixed(1)}`)
  }
  return parts.length === 0 ? 'none' : parts.join(' · ')
}

function scoreLines(score) {
  const grade = score.grade === undefined ? '' : String(score.grade)
  const rounded = Math.round(Number(score.score))
  return [
    `● Health score: ${String(rounded)} ${grade}`,
    `  Deductions: ${deductionsOf(score.penalties ?? {})}`,
  ]
}

function baselineLine(staleness, baselinePath) {
  const label = baselinePath === null ? 'baseline' : baselinePath
  return `Baseline comparison (${label}): ${String(staleness.baseline_entries)} entries, `
    + `${String(staleness.matched_entries)} matched, ${String(staleness.stale_entries)} stale, `
    + `${String(staleness.current_findings)} current findings, ${String(staleness.remaining_findings)} remaining`
}

function healthFailed(report, findings) {
  const gate = report.gate_outcomes?.['health-findings']
  if (gate !== undefined) return gate.status === 'fail' && gate.enforced !== false
  return findings.length > 0
}

function decisionLine(report, findings) {
  const summary = report.summary
  const mark = healthFailed(report, findings) ? '✗' : '✓'
  const seconds = (Number(report.elapsed_ms) / 1000).toFixed(2)
  return `${mark} ${String(summary.functions_above_threshold)} above threshold · ${String(summary.functions_analyzed)} analyzed · `
    + `maintainability ${String(summary.average_maintainability)} (${seconds}s)`
}

function readFindings(report) {
  return Array.isArray(report.findings) ? report.findings : []
}

function findingLines(findings) {
  if (findings.length === 0) return []
  return [`Findings (${String(findings.length)}):`, ...findings.map(findingLine)]
}

/**
 * Render the concise CI health log from fallow's JSON report.
 *
 * @param {object} report Parsed `fallow health --format json` report.
 * @param {{ baselinePath?: string | null }} [options] Baseline path for display.
 * @returns {string} Multi-line concise log.
 */
export function formatHealthLog(report, { baselinePath = null } = {}) {
  const findings = readFindings(report)
  const lines = []
  if (report.health_score !== undefined) lines.push(...scoreLines(report.health_score))
  const staleness = report.summary?.baseline_staleness
  if (staleness !== undefined) lines.push(baselineLine(staleness, baselinePath))
  lines.push(decisionLine(report, findings), ...findingLines(findings))
  return lines.join('\n')
}

function readRun(run, label) {
  if (run.error !== undefined) throw new Error(`cannot start fallow: ${run.error.message}`)
  if (run.status === null) throw new Error(`${label} ended without an exit code`)
  return run
}

function parseHealthJson(run) {
  try {
    return JSON.parse(run.stdout)
  } catch {
    return null
  }
}

function writeStderrIf(stderr, text) {
  if (text.trim() !== '') stderr(`${text.trim()}\n`)
}

function runTerminal({ args, spawn, entry, cwd }) {
  const run = spawn(process.execPath, [entry, 'health', ...args], { cwd, stdio: 'inherit' })
  return readRun(run, 'fallow health').status
}

function readSummaryMarkdown({ spawn, entry, cwd, invocation }) {
  const run = readRun(
    spawn(process.execPath, [entry, 'health', ...invocation.markdownArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
    }),
    'fallow health',
  )
  return run.stdout.trim()
}

function recordFallowHealth({ fallowHealth, invocation, environment, writeFile }) {
  if (writeSummaryFragment('fallow-health', { job: 'unit', fallowHealth }, { environment })) return
  if (environment.DSH_JOB_SUMMARY_EXTERNAL === '1') return
  writeJobSummary(renderUnitSummary({
    event: environment.GITHUB_EVENT_NAME ?? 'local',
    base: environment.BASE_SHA ?? null,
    head: environment.HEAD_SHA ?? environment.GITHUB_SHA ?? null,
    codeHealth: { fallowHealth },
  }), { environment, path: invocation.summaryPath, writeFile })
}

function failSummary(jsonRun, stderr, context) {
  writeStderrIf(stderr, jsonRun.stderr)
  const message = 'fallow-health: fallow did not print JSON'
  stderr(`${message}\n`)
  recordFallowHealth({
    fallowHealth: { ok: false, decisionLine: message, score: 'n/a', report: '' },
    invocation: context.invocation,
    environment: context.environment,
    writeFile: context.writeFile,
  })
  return jsonRun.status === 0 ? 1 : jsonRun.status
}

function healthScoreText(report) {
  if (report.health_score === undefined) return 'n/a'
  const grade = report.health_score.grade === undefined ? '' : ` ${String(report.health_score.grade)}`
  return `${String(Math.round(Number(report.health_score.score)))}${grade}`
}

function runSummaryMode({ invocation, spawn, entry, cwd, stdout, stderr, environment, writeFile }) {
  const jsonRun = readRun(
    spawn(process.execPath, [entry, 'health', ...invocation.jsonArgs], {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
    }),
    'fallow health',
  )
  const report = parseHealthJson(jsonRun)
  if (report === null) return failSummary(jsonRun, stderr, { invocation, environment, writeFile })
  if (report.error === true) {
    const message = `fallow-health: ${field(report.message, 'fallow failed')}`
    stderr(`${message}\n`)
    recordFallowHealth({
      fallowHealth: { ok: false, decisionLine: message, score: 'n/a', report: '' },
      invocation,
      environment,
      writeFile,
    })
    return jsonRun.status === 0 ? 1 : jsonRun.status
  }
  const findings = readFindings(report)
  writeStderrIf(stderr, jsonRun.stderr)
  const ok = jsonRun.status === 0 && !healthFailed(report, findings)
  stdout(`${formatHealthLog(report, { baselinePath: baselineFromArgs(invocation.args) })}\n`)
  const fullReport = readSummaryMarkdown({ spawn, entry, cwd, invocation })
  recordFallowHealth({
    fallowHealth: {
      ok,
      decisionLine: decisionLine(report, findings),
      score: healthScoreText(report),
      report: fullReport,
    },
    invocation,
    environment,
    writeFile,
  })
  return ok ? jsonRun.status : Math.max(jsonRun.status, 1)
}

/**
 * Run fallow health with terminal or Actions output.
 *
 * @param {{ args?: string[], environment?: Record<string, string | undefined>,
 *   spawn?: typeof spawnSync, entry?: string, cwd?: string,
 *   stdout?: (text: string) => void, stderr?: (text: string) => void,
 *   appendFile?: typeof appendFileSync }} [options] Injectable seams for tests.
 * @returns {number} Fallow's exit status.
 */
export function runFallowHealth({
  args = [],
  environment = process.env,
  spawn = spawnSync,
  entry = FALLOW_ENTRY,
  cwd = REPOSITORY_ROOT,
  stdout = (text) => process.stdout.write(text),
  stderr = (text) => process.stderr.write(text),
  writeFile = undefined,
} = {}) {
  const invocation = resolveHealthInvocation({ args, environment })
  if (invocation.mode === 'terminal') return runTerminal({ args, spawn, entry, cwd })
  return runSummaryMode({ invocation, spawn, entry, cwd, stdout, stderr, environment, writeFile })
}

runWhenMain(import.meta.url, 'fallow-health', () => {
  process.exitCode = runFallowHealth({ args: process.argv.slice(2) })
})
