/**
 * The release gate: severity rules and blocking-lane coverage over recorded
 * release evidence.
 *
 * `tests/acceptance/evidence/release.json` is the only release evidence source;
 * this module decides whether that evidence allows a release. It does not
 * re-run lanes or re-record evidence: `npm run evidence:record` owns recording,
 * `npm run evidence:verify` owns freshness and structure, and
 * `npm run release:verify` (this module's CLI) owns the release decision.
 *
 * Rules:
 * - `critical` and `high` invariants must `holds`; there is no waiver in V9.
 * - `medium` and `low` may stay unproven only with an owner and a next action
 *   (or a cited KI); they are printed as report rows.
 * - every blocking lane (build, unit, keyless E2E, browser, live, budget,
 *   negative controls, reproductions) must have a recorded command with exit
 *   code 0.
 *
 * The module is pure: callers supply the parsed catalog and report, so the CLI,
 * the guard tests, and `--self-test` judge the same rules.
 */

import { RELEASE_LANES as GRAPH_RELEASE_LANES } from './gates/graph.mjs'
import { computedInvariantStatus, evidenceSummary, hostMatrixProblems, hostMatrixWarnings } from './invariant-evidence.mjs'
import { isNonEmptyString } from './invariant-rules.mjs'

/** The release-gate report format version. */
export const RELEASE_GATE_FORMAT_VERSION = 1

/** A known-issue id: `KI-1`. */
const KI_ID = /^KI-\d+$/u

/**
 * What a recorded command looks like for each blocking lane the graph declares.
 * The lane ids are derived from `RELEASE_LANES` in `tools/gates/graph.mjs`, so a
 * lane the graph removes can never be required here alone; a lane the graph adds
 * without a matcher fails closed at import instead of passing unverified.
 */
const laneScript = (command, name) => new RegExp(`(?:^|[\\s/])${name}(?:\\s|$)`, 'u').test(command)

const LANE_MATCHERS = Object.freeze({
  build: (command) => command.includes('npm run build') && !command.includes('dev:build-client'),
  unit: (command) => command.includes('node --test'),
  'keyless-e2e': (command) => laneScript(command, 'e2e\\.mjs') && !command.includes('--mode live'),
  browser: (command) => laneScript(command, 'browser-panel\\.mjs'),
  live: (command) => laneScript(command, 'e2e\\.mjs') && command.includes('--mode live'),
  budget: (command) => laneScript(command, 'budget\\.mjs'),
  negative: (command) => laneScript(command, 'negative-controls\\.mjs'),
  reproduction: (command) => command.includes('tests/acceptance/reproductions/index.mjs'),
})

/**
 * One blocking lane: its id and what the recorded command looks like. A
 * release needs every lane the gate graph declares, so none can be skipped
 * silently. The name is distinct from `RELEASE_LANES` in `tools/gates/graph.mjs`
 * (that constant is the ordered lane ids); this one adds the matchers.
 */
export const RELEASE_LANE_SPECS = Object.freeze(GRAPH_RELEASE_LANES.map((id) => {
  const match = LANE_MATCHERS[id]
  if (typeof match !== 'function') throw new Error(`release gate: blocking lane ${id} has no command matcher`)
  return Object.freeze({ id, match })
}))

/**
 * The recorded command rows that satisfy each release lane.
 *
 * @param {Array<{ command: string, exitCode: number }>} commands Recorded commands.
 * @returns {{ lanes: Array<{ id: string, commands: string[], passed: boolean }>, problems: string[] }} Lane coverage.
 */
export function laneCoverage(commands) {
  const rows = Array.isArray(commands) ? commands : []
  const lanes = []
  const problems = []
  for (const lane of RELEASE_LANE_SPECS) {
    const matched = rows.filter((row) => typeof row?.command === 'string' && lane.match(row.command))
    const failed = matched.filter((row) => row.exitCode !== 0)
    if (matched.length === 0) problems.push(`release gate: blocking lane ${lane.id} has no recorded command`)
    else if (failed.length > 0) problems.push(`release gate: blocking lane ${lane.id} recorded a non-zero exit code`)
    lanes.push({ id: lane.id, commands: matched.map((row) => row.command), passed: matched.length > 0 && failed.length === 0 })
  }
  return { lanes, problems }
}

/**
 * Whether an unproven medium/low invariant carries its owner and exit path.
 *
 * @param {object} invariant The invariant record.
 * @returns {boolean} True when owner and nextAction/KI are present.
 */
function hasUnprovenOwner(invariant) {
  const owner = Array.isArray(invariant.owner) ? invariant.owner : []
  const nextAction = isNonEmptyString(invariant.nextAction)
  const ki = (Array.isArray(invariant.sources) ? invariant.sources : []).some((source) => KI_ID.test(String(source)))
  return owner.length > 0 && (nextAction || ki)
}

/**
 * The severity rule for one invariant, or null when it passes.
 *
 * @param {object} invariant The invariant record.
 * @param {string} status Evidence-computed status.
 * @returns {string|null} Blocker text, or null.
 */
function severityProblem(invariant, status) {
  if (status === 'holds') return null
  if (invariant.severity === 'critical' || invariant.severity === 'high') {
    return `${String(invariant.id)}: ${String(invariant.severity)} invariant is ${status}; release requires holds`
  }
  if ((invariant.severity === 'medium' || invariant.severity === 'low') && !hasUnprovenOwner(invariant)) {
    return `${String(invariant.id)}: ${String(invariant.severity)} invariant is ${status} without an owner and a nextAction or KI`
  }
  return null
}

/**
 * One report row per invariant: severity, evidence-computed status, and the
 * blocker or report reason it carries.
 *
 * @param {object} catalog Parsed invariants catalog.
 * @param {object|null} report Parsed release evidence.
 * @returns {Array<{ id: string, severity: string, status: string, owner: string[], nextAction: string|null, reproductions: string[], problem: string|null }>} Rows.
 */
export function invariantGateRows(catalog, report) {
  const rows = []
  for (const invariant of catalog?.invariants ?? []) {
    const status = computedInvariantStatus(invariant, report)
    rows.push({
      id: String(invariant.id),
      severity: String(invariant.severity),
      status,
      owner: Array.isArray(invariant.owner) ? invariant.owner.map(String) : [],
      nextAction: isNonEmptyString(invariant.nextAction) ? invariant.nextAction : null,
      reproductions: (invariant.reproductions ?? []).map((reproduction) => String(reproduction.id)),
      problem: severityProblem(invariant, status),
    })
  }
  return rows
}

/**
 * The full release-gate decision.
 *
 * @param {{ catalog: object, report: object|null }} input Parsed catalog and report.
 * @returns {{ summary: object, rows: Array<object>, blockers: string[], lanes: Array<object>, warnings: string[] }} Decision.
 */
export function releaseGateReport({ catalog, report }) {
  const rows = invariantGateRows(catalog, report)
  const coverage = laneCoverage(report?.commands)
  const blockers = [
    ...(report === null ? ['release gate: tests/acceptance/evidence/release.json is missing'] : []),
    ...rows.map((row) => row.problem).filter((problem) => problem !== null),
    ...coverage.problems,
    // PLAN-V0.4 §7 E10: a release needs both host roles recorded, so evidence
    // from a run that skipped the floor host can never pass this gate.
    ...(report === null ? [] : hostMatrixProblems(report.hosts, { required: true })),
  ]
  // A matrix recorded against one binary passes the shape and role rules but
  // cannot prove newest-host compatibility; report that as a warning, never as
  // an unqualified dual-version pass (KI-95).
  const warnings = report === null ? [] : hostMatrixWarnings(report.hosts)
  return { summary: evidenceSummary(catalog, report), rows, blockers, lanes: coverage.lanes, warnings }
}

// ---------------------------------------------------------------------------
// self-test: one green synthetic decision and one negative control per rule
// ---------------------------------------------------------------------------

/** A synthetic catalog with one invariant per severity. */
function selfTestCatalog() {
  const check = (id) => ({ id, lane: 'unit', env: 'default', state: 'passing', description: 'd', evidence: ['tests/a.test.mjs#a works'] })
  return {
    invariants: [
      { id: 'INV-CRIT-1', severity: 'critical', owner: ['v0.6/T6'], sources: ['L2'], checks: [check('critical-check')], reproductions: [] },
      { id: 'INV-HIGH-1', severity: 'high', owner: ['v0.6/T3'], sources: ['L1'], checks: [check('high-check')], reproductions: [] },
      { id: 'INV-MED-1', severity: 'medium', owner: ['v0.7/L10'], sources: ['L3'], nextAction: 'v0.7/L10 fixes it', checks: [check('medium-check')], reproductions: [] },
      {
        id: 'INV-LOW-1',
        severity: 'low',
        owner: ['v0.6/T4'],
        sources: ['L10'],
        nextAction: 'v0.6/T4 removes the duplicate record',
        checks: [check('low-check')],
        reproductions: [{ id: 'low-repro', lane: 'unit', env: 'default', evidence: ['tests/a.test.mjs#a works'], expectedFailure: 'a works' }],
      },
    ],
  }
}

/** The synthetic report that makes the critical/high/medium rows hold and the low row violated. */
function selfTestReport(catalog) {
  const row = (id) => ({ id, status: 'passing', evidence: ['tests/a.test.mjs#a works'], negativeControl: { passed: true } })
  const commands = [
    { command: 'npm run build', exitCode: 0 },
    { command: 'node --test --test-reporter=tap tests/a.test.mjs', exitCode: 0 },
    { command: 'node scripts/lanes/e2e.mjs --out /tmp/run.json', exitCode: 0 },
    { command: 'DSH_BROWSER_STRICT=1 node scripts/lanes/browser-panel.mjs --json /tmp/browser.json', exitCode: 0 },
    { command: 'node scripts/lanes/transcripts.mjs --json /tmp/transcripts.json', exitCode: 0 },
    { command: 'node scripts/lanes/e2e.mjs --mode live --out /tmp/live.json', exitCode: 0 },
    { command: 'node scripts/lanes/budget.mjs --json /tmp/budget.json', exitCode: 0 },
    { command: 'node scripts/lanes/negative-controls.mjs --json /tmp/negative.json', exitCode: 0 },
    { command: 'node tests/acceptance/reproductions/index.mjs --json /tmp/reproduce.json', exitCode: 0 },
  ]
  const hosts = [
    { role: 'floor', version: '0.2.1-rc.2', binarySha256: 'a'.repeat(64), gates: ['host-smoke-floor', 'e2e-floor'] },
    { role: 'latest', version: '0.2.1-rc.2', binarySha256: 'b'.repeat(64), gates: ['host-smoke', 'e2e'] },
  ]
  const report = {
    hosts,
    commands,
    checks: catalog.invariants.flatMap((invariant) => invariant.checks.map((check) => row(check.id))),
    reproductions: [{ id: 'low-repro', matched: true }],
  }
  report.summary = evidenceSummary(catalog, report)
  return report
}

/** A deep-cloned synthetic gate input for one negative control. */
function syntheticGate() {
  const catalog = selfTestCatalog()
  const report = selfTestReport(catalog)
  return {
    catalog,
    report,
    invariant: (id) => catalog.invariants.find((entry) => entry.id === id),
  }
}

/**
 * One negative control per release-gate rule.
 *
 * @returns {Array<{ name: string, mutate: (input: object) => void, pattern: RegExp }>} Cases.
 */
export function releaseGateSelfTestCases() {
  return [
    { name: 'critical unproven', pattern: /INV-CRIT-1: critical invariant is unverified/u, mutate: (input) => { input.invariant('INV-CRIT-1').checks[0].state = 'missing' } },
    { name: 'high unproven', pattern: /INV-HIGH-1: high invariant is unverified/u, mutate: (input) => { input.invariant('INV-HIGH-1').checks[0].state = 'blocked' } },
    { name: 'critical reproduction', pattern: /INV-CRIT-1: critical invariant is violated/u, mutate: (input) => {
      input.invariant('INV-CRIT-1').reproductions.push({ id: 'crit-repro', lane: 'unit', env: 'default', evidence: ['tests/a.test.mjs#a works'], expectedFailure: 'a works' })
      input.report.reproductions.push({ id: 'crit-repro', matched: true })
    } },
    { name: 'medium without an exit path', pattern: /INV-MED-1: medium invariant is unverified without an owner and a nextAction or KI/u, mutate: (input) => { delete input.invariant('INV-MED-1').nextAction; input.invariant('INV-MED-1').checks[0].state = 'missing' } },
    { name: 'missing live lane', pattern: /blocking lane live has no recorded command/u, mutate: (input) => { input.report.commands = input.report.commands.filter((row) => !row.command.includes('--mode live')) } },
    { name: 'missing floor host record', pattern: /hosts\[\] is missing the floor host record/u, mutate: (input) => { input.report.hosts = input.report.hosts.filter((row) => row.role !== 'floor') } },
    { name: 'failed browser lane', pattern: /blocking lane browser recorded a non-zero exit code/u, mutate: (input) => { input.report.commands.find((row) => row.command.includes('browser-panel')).exitCode = 1 } },
    { name: 'missing report', pattern: /release\.json is missing/u, mutate: (input) => { input.report = null } },
  ]
}

/**
 * Names of self-test cases that did not go red, plus a green-baseline failure.
 *
 * @returns {string[]} Failed case names.
 */
export function releaseGateSelfTestFailures() {
  const failures = []
  for (const testCase of releaseGateSelfTestCases()) {
    const input = syntheticGate()
    testCase.mutate(input)
    const decision = releaseGateReport({ catalog: input.catalog, report: input.report })
    if (!decision.blockers.some((blocker) => testCase.pattern.test(blocker))) failures.push(testCase.name)
  }
  const green = syntheticGate()
  const decision = releaseGateReport({ catalog: green.catalog, report: green.report })
  if (decision.blockers.length > 0) failures.push(`the synthetic release decision is not green: ${decision.blockers.join('; ')}`)
  return failures
}
