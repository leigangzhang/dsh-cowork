#!/usr/bin/env node
/**
 * Gate a saved `fallow audit --format json` report on its severity-aware
 * complexity findings.
 *
 * `fallow audit` can exit 0 while its JSON records a line-count regression as
 * warn-level `complexity_worsened`, so the exit code alone cannot prove the
 * gate. This script reads the JSON, blocks every introduced complexity finding
 * with effective severity `error`, and accepts a `warn` finding only when fallow
 * itself attached a `gate_exemption` (the tool's own test-file exemption). A
 * bare `warn` is not exempt, a missing severity or exemption shape is a
 * failure, and `complexity_worsened` stays strict. It also binds the report to
 * the compared commit range and the pinned CLI version.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { messageOf, readReport, runWhenMain } from './fallow-script-support.mjs'
import { writeJobSummary, writeSummaryFragment } from '../../scripts/lib/job-summary.mjs'
import { renderUnitSummary } from '../../scripts/lib/gate-summary-fragments.mjs'

const REPOSITORY_ROOT = fileURLToPath(new URL('../..', import.meta.url))

/** Severities fallow emits for complexity findings; anything else fails closed. */
const KNOWN_SEVERITIES = new Set(['error', 'warn'])

/**
 * Read the exact CLI version pinned in `devDependencies`.
 *
 * @returns {string | undefined} Pinned fallow version, if the manifest declares one.
 */
export function pinnedFallowVersion() {
  const manifest = JSON.parse(readFileSync(resolve(REPOSITORY_ROOT, 'package.json'), 'utf8'))
  const version = manifest.devDependencies?.fallow
  return typeof version === 'string' ? version : undefined
}

const isObject = (value) => Object.prototype.toString.call(value) === '[object Object]'

/** A stable name for one complexity finding in a gate message. */
function findingLabel(finding) {
  const path = typeof finding.path === 'string' && finding.path !== '' ? finding.path : '(unknown path)'
  const line = Number.isInteger(finding.line) ? `:${finding.line}` : ''
  const name = typeof finding.name === 'string' && finding.name !== '' ? ` ${finding.name}` : ''
  return `${path}${line}${name}`
}

/** Whether a warn finding carries fallow's own exemption marker. */
function hasToolExemption(finding) {
  return typeof finding.gate_exemption === 'string' && finding.gate_exemption.trim() !== ''
}

/**
 * Judge one complexity finding against the gate policy.
 *
 * @param {unknown} finding One `complexity.findings` entry.
 * @returns {{ introduced: boolean, blocking: boolean, problem: string | null }} Verdict.
 */
function classifyFinding(finding) {
  if (!isObject(finding)) {
    return { introduced: false, blocking: true, problem: 'audit complexity finding is not an object' }
  }
  if (typeof finding.introduced !== 'boolean') {
    return {
      introduced: false,
      blocking: true,
      problem: `complexity finding ${findingLabel(finding)} has no boolean introduced flag`,
    }
  }
  if (!finding.introduced) return { introduced: false, blocking: false, problem: null }
  const severity = finding.effective_severity
  if (!KNOWN_SEVERITIES.has(severity)) {
    return {
      introduced: true,
      blocking: true,
      problem: `introduced complexity finding ${findingLabel(finding)} has unknown effective severity ${String(severity)}`,
    }
  }
  if (severity === 'error') {
    return {
      introduced: true,
      blocking: true,
      problem: `introduced complexity finding ${findingLabel(finding)} has effective severity error`,
    }
  }
  if (!hasToolExemption(finding)) {
    return {
      introduced: true,
      blocking: true,
      problem: `introduced complexity finding ${findingLabel(finding)} is warn without a gate_exemption; a bare warn is not exempt`,
    }
  }
  return { introduced: true, blocking: false, problem: null }
}

/**
 * Judge every introduced complexity finding by fallow's severity model.
 *
 * `attribution.*` ignores severity by design (fallow's JSON contract says so),
 * so the counter cannot decide a gate whose policy is "error blocks, warn needs
 * the tool's own exemption". The findings array is the source of truth; the
 * counter must agree with it or the report shape changed and the gate fails
 * closed.
 *
 * @param {unknown} findings The `complexity.findings` array.
 * @param {unknown} reportedIntroduced The `attribution.complexity_introduced` value.
 * @returns {{ problems: string[], introduced: number, blocking: number }} Problems and counts.
 */
function complexityFindingProblems(findings, reportedIntroduced) {
  if (!Array.isArray(findings)) {
    return { problems: ['audit report has no complexity findings; introduced findings cannot be judged'], introduced: 0, blocking: 0 }
  }
  const problems = []
  let introduced = 0
  let blocking = 0
  for (const finding of findings) {
    const verdict = classifyFinding(finding)
    if (verdict.introduced) introduced += 1
    if (verdict.blocking) blocking += 1
    if (verdict.problem !== null) problems.push(verdict.problem)
  }
  if (Number.isInteger(reportedIntroduced) && reportedIntroduced !== introduced) {
    problems.push(`complexity_introduced is ${String(reportedIntroduced)} but the report lists ${String(introduced)} introduced complexity findings`)
  }
  return { problems, introduced, blocking }
}

function attributionProblems(report) {
  const attribution = report.attribution
  if (attribution === null || typeof attribution !== 'object') {
    return ['audit report has no attribution counters']
  }
  const problems = []
  if (!Number.isInteger(attribution.complexity_introduced)) {
    problems.push(`complexity_introduced is not an integer: ${String(attribution.complexity_introduced)}`)
  }
  if (!Number.isInteger(attribution.complexity_worsened)) {
    problems.push(`complexity_worsened is not an integer: ${String(attribution.complexity_worsened)}`)
  } else if (attribution.complexity_worsened !== 0) {
    problems.push(`complexity_worsened is ${String(attribution.complexity_worsened)}, expected 0`)
  }
  problems.push(...complexityFindingProblems(report.complexity?.findings, attribution.complexity_introduced).problems)
  return problems
}

/**
 * Compare a commit from a fallow report with the expected full SHA.
 *
 * `fallow audit --format json` reports `head_sha` with git's abbreviated form,
 * while the workflow knows the full 40-character SHA. An abbreviated value is
 * accepted only when it is a hex prefix of the expected commit.
 *
 * @param {unknown} actual Commit reported by fallow.
 * @param {string} expected Full expected commit SHA.
 * @returns {boolean} Whether the two values name the same commit.
 */
function sameCommit(actual, expected) {
  if (actual === expected) return true
  return typeof actual === 'string' && /^[0-9a-f]{7,40}$/.test(actual) && expected.startsWith(actual)
}

function identityProblems(report, expected) {
  const problems = []
  if (expected.expectVersion !== undefined && report.version !== expected.expectVersion) {
    problems.push(`CLI version ${String(report.version)} does not match the pinned ${expected.expectVersion}`)
  }
  if (expected.expectBase !== undefined && !sameCommit(report.base_ref, expected.expectBase)) {
    problems.push(`base ${String(report.base_ref)} does not match the resolved base ${expected.expectBase}`)
  }
  if (expected.expectHead !== undefined && !sameCommit(report.head_sha, expected.expectHead)) {
    problems.push(`head ${String(report.head_sha)} does not match the compared head ${expected.expectHead}`)
  }
  return problems
}

/** Whether one Istanbul coverage value has the fields the audit reads. */
function isIstanbulFileEntry(entry) {
  return isObject(entry)
    && isObject(entry.statementMap)
    && isObject(entry.s)
    && isObject(entry.fnMap)
    && isObject(entry.f)
}

/**
 * Check the Istanbul input the audit consumed.
 *
 * The audit keeps a static estimate when it cannot read coverage, and that
 * fallback is invisible in the attribution counters. Re-reading the input here
 * proves the file exists, parses, and carries at least one file entry; the
 * report check below proves fallow actually matched those entries.
 *
 * @param {string} path Istanbul `coverage-final.json` path.
 * @returns {string[]} Concrete problems; an empty array means usable input.
 */
function coverageInputProblems(path) {
  let coverage
  try {
    coverage = readReport(path)
  } catch (error) {
    return [`coverage input is unreadable: ${messageOf(error)}`]
  }
  if (!isObject(coverage)) return [`coverage input ${path} is not a JSON object`]
  const entries = Object.entries(coverage)
  if (entries.length === 0) return [`coverage input ${path} has no file entries`]
  return entries
    .filter(([, entry]) => !isIstanbulFileEntry(entry))
    .slice(0, 3)
    .map(([key]) => `coverage input entry ${key} is not an Istanbul file entry`)
}

/**
 * Require the audit report to prove measured coverage was matched.
 *
 * `complexity.summary.istanbul_*` exists only when fallow read a coverage file
 * and matched it; an estimated report has no such fields.
 *
 * @param {object} report A report that passed {@link fallowGateProblems}.
 * @returns {string[]} Concrete problems; an empty array means measured coverage.
 */
function measuredCoverageProblems(report) {
  if (report === null || typeof report !== 'object') return ['audit report is not a JSON object']
  const summary = report.complexity?.summary
  if (!isObject(summary)) return ['audit report has no complexity summary to prove measured coverage']
  const problems = []
  for (const field of ['istanbul_files_matched', 'istanbul_matched']) {
    const value = summary[field]
    if (!Number.isInteger(value) || value < 1) {
      problems.push(`complexity.summary.${field} is ${String(value)}, expected at least 1`)
    }
  }
  return problems
}

/**
 * Collect every reason a saved audit report cannot serve as gate evidence.
 *
 * @param {unknown} report Parsed `fallow audit --format json` output.
 * @param {{ expectBase?: string, expectHead?: string, expectVersion?: string }} [expected] Compared commit and CLI identity.
 * @returns {string[]} Concrete problems; an empty array passes the gate.
 */
export function fallowGateProblems(report, expected = {}) {
  if (report === null || typeof report !== 'object') return ['audit report is not a JSON object']
  const problems = []
  if (report.kind !== 'audit') problems.push(`unexpected report kind: ${String(report.kind)}`)
  problems.push(...attributionProblems(report), ...identityProblems(report, expected))
  return problems
}

function parseOptions(args) {
  const { values } = parseArgs({
    args,
    allowPositionals: false,
    options: {
      audit: { type: 'string' },
      'expect-base': { type: 'string' },
      'expect-head': { type: 'string' },
      'expect-version': { type: 'string' },
      'coverage-input': { type: 'string' },
    },
    strict: true,
  })
  const audit = values.audit
  if (audit === undefined || audit.trim() === '') throw new Error('missing required --audit <path>')
  return { audit, ...values }
}

function fallowGateModel({ report, problems, introduced, exempted }) {
  const worsened = report?.attribution?.complexity_worsened
  return {
    ok: problems.length === 0,
    introduced: introduced.length,
    exempted,
    worsened: Number.isInteger(worsened) ? worsened : 0,
    problems,
  }
}

function fallowGateIdentity(report, options) {
  const base = options['expect-base'] ?? report?.base_ref ?? null
  const head = options['expect-head'] ?? report?.head_sha ?? null
  return { base, head }
}

function fallowGateCanWriteDirect(environment) {
  return environment.DSH_JOB_SUMMARY_EXTERNAL !== '1'
}

function writeFallowGateSummary({ report, options, problems, introduced = [], exempted = 0 }) {
  const fallowGate = fallowGateModel({ report, problems, introduced, exempted })
  const environment = process.env
  if (writeSummaryFragment('fallow-gate', { job: 'unit', fallowGate }, { environment })) return
  if (!fallowGateCanWriteDirect(environment)) return
  const identity = fallowGateIdentity(report, options)
  writeJobSummary(renderUnitSummary({
    event: environment.GITHUB_EVENT_NAME ?? 'local',
    base: identity.base,
    head: identity.head,
    codeHealth: { fallowGate },
  }), { environment })
}

function main() {
  const options = parseOptions(process.argv.slice(2))
  let report
  try {
    report = readReport(options.audit)
  } catch (error) {
    const message = messageOf(error)
    writeFallowGateSummary({ report: null, options, problems: [message], introduced: [], exempted: 0 })
    throw error
  }
  const problems = fallowGateProblems(report, {
    expectBase: options['expect-base'],
    expectHead: options['expect-head'],
    expectVersion: options['expect-version'] ?? pinnedFallowVersion(),
  })
  if (options['coverage-input'] !== undefined) {
    problems.push(...coverageInputProblems(options['coverage-input']), ...measuredCoverageProblems(report))
  }
  const findings = Array.isArray(report?.complexity?.findings) ? report.complexity.findings : []
  const introduced = findings.filter((finding) => finding.introduced === true)
  const exempted = introduced.filter((finding) => finding.effective_severity === 'warn' && hasToolExemption(finding)).length
  writeFallowGateSummary({ report, options, problems, introduced, exempted })
  if (problems.length > 0) {
    for (const problem of problems) process.stderr.write(`fallow-gate: ${problem}\n`)
    process.exitCode = 1
    return
  }
  const attribution = report.attribution
  const measured = options['coverage-input'] === undefined
    ? ''
    : ` with ${String(report.complexity.summary.istanbul_files_matched)} measured coverage files`
  process.stdout.write(
    `fallow-gate: fallow ${String(report.version)} audit passed for base ${String(report.base_ref)} / head ${String(report.head_sha)}: ` +
      `${String(introduced.length)} introduced complexity findings (${String(exempted)} tool-declared warnings), ` +
      `${String(attribution.complexity_worsened)} worsened${measured}\n`,
  )
}

runWhenMain(import.meta.url, 'fallow-gate', main)
