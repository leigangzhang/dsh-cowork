#!/usr/bin/env node
/**
 * `npm run release:verify`: prove the recorded release evidence allows a
 * release, or name every promise that blocks it.
 *
 * It first runs `verification-report --verify` (the only freshness/structure
 * implementation), then applies `tools/release-gate.mjs`: `critical` and
 * `high` must hold, `medium`/`low` must carry an owner and exit path, and every
 * blocking lane must have a recorded zero-exit command. It never re-records
 * evidence and never re-runs a lane; `npm run evidence:record` owns recording.
 *
 * Usage:
 *   node scripts/evidence/release-gate.mjs [--json <path>]
 *   node scripts/evidence/release-gate.mjs --help
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { durableWrite, outputPath } from '../lib/build-record.mjs'
import { RELEASE_GATE_FORMAT_VERSION, releaseGateReport } from '../../tools/release-gate.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const CATALOG_PATH = 'tests/acceptance/invariants.json'
const EVIDENCE_PATH = 'tests/acceptance/evidence/release.json'
const VERIFY_EVIDENCE = ['scripts/evidence/verification-report.mjs', '--verify']

/** Read and parse one repository JSON file. */
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

/** Run the evidence freshness/structure check; its output is the user's. */
function verifyEvidence() {
  const result = spawnSync('node', VERIFY_EVIDENCE, { cwd: root, stdio: 'inherit' })
  return result.status === 0
}

/** The short artifact identity a reader can compare with the release tag. */
function shortArtifact(report) {
  return typeof report?.artifactSha256 === 'string' ? report.artifactSha256.slice(0, 12) : 'missing'
}

/** The severity counts in `holds/total` order. */
function severityLines(decision) {
  return Object.entries(decision.summary.bySeverity)
    .map(([severity, counts]) => {
      const total = counts.holds + counts.violated + counts.unverified
      return `${severity} ${String(counts.holds)}/${String(total)} holds`
    })
    .join(', ')
}

/** The lanes that ran, in contract order. */
function laneLine(decision) {
  return decision.lanes.map((lane) => `${lane.id}=${lane.passed ? 'ok' : 'missing'}`).join(' ')
}

/** The prose row for one invariant, including its exit path. */
function rowLine(row) {
  const owner = row.owner.length > 0 ? `owner ${row.owner.join(', ')}` : 'no owner'
  const exit = row.nextAction === null ? 'no nextAction' : `nextAction: ${row.nextAction}`
  const reproductions = row.reproductions.length > 0 ? `; reproductions ${row.reproductions.join(', ')}` : ''
  return `  - ${row.id} [${row.severity}] ${row.status}; ${owner}; ${exit}${reproductions}`
}

/** The identity and summary lines of the decision. */
function identityLines(decision, report) {
  const head = typeof report?.headSha === 'string' ? report.headSha.slice(0, 12) : 'missing'
  return [
    `RELEASE GATE: head ${head}, artifact ${shortArtifact(report)}`,
    `  invariants: holds ${String(decision.summary.invariants.holds)}, violated ${String(decision.summary.invariants.violated)}, unverified ${String(decision.summary.invariants.unverified)}`,
    `  by severity: ${severityLines(decision)}`,
    `  lanes: ${laneLine(decision)}`,
  ]
}

/** The medium/low rows that are reported but do not block. */
function reportOnlyRows(decision) {
  return decision.rows.filter((row) => row.problem === null && row.status !== 'holds')
}

/** The printable blocker lines: invariant rows plus lane or evidence blockers. */
function blockerLines(decision) {
  const rows = decision.rows.filter((entry) => entry.problem !== null).map(rowLine)
  const other = decision.blockers.filter((entry) => !entry.startsWith('INV-')).map((blocker) => `  - ${blocker}`)
  return [...rows, ...other]
}

/** Print one block of lines. */
function printLines(lines) {
  for (const line of lines) console.log(line)
}

/** Print the human-readable decision. */
function printReport(decision, report) {
  printLines(identityLines(decision, report))
  if (decision.warnings.length > 0) printLines(decision.warnings.map((warning) => `WARNING ${warning}`))
  const reportOnly = reportOnlyRows(decision)
  if (reportOnly.length > 0) printLines([`REPORT-ONLY medium/low (${String(reportOnly.length)})`, ...reportOnly.map(rowLine)])
  const blockers = blockerLines(decision)
  if (blockers.length > 0) printLines([`BLOCKERS (${String(decision.blockers.length)})`, ...blockers])
}

/** One nullable report identity field. */
function reportField(report, field) {
  return report?.[field] ?? null
}

/** The machine-readable decision payload. */
function decisionPayload(decision, report) {
  return {
    formatVersion: RELEASE_GATE_FORMAT_VERSION,
    generatedAt: new Date().toISOString(),
    headSha: reportField(report, 'headSha'),
    artifactSha256: reportField(report, 'artifactSha256'),
    summary: decision.summary,
    lanes: decision.lanes,
    rows: decision.rows,
    blockers: decision.blockers,
    warnings: decision.warnings,
  }
}

/** Write the machine-readable decision when the caller asked for it. */
function writeDecision(path, decision, report) {
  const target = outputPath(root, path)
  mkdirSync(dirname(target), { recursive: true })
  durableWrite(outputPath(root, path), `${JSON.stringify(decisionPayload(decision, report), null, 2)}\n`)
  console.log(`WROTE ${path}`)
}

/** The PASS-line suffix that keeps a host matrix warning on the conclusion line. */
function passWarningSuffix(decision) {
  return decision.warnings.length === 0
    ? ''
    : ` (${String(decision.warnings.length)} host matrix warning: not dual-version evidence)`
}

/** Render and write the decision, returning the exit code. */
function judge(values) {
  if (!verifyEvidence()) {
    console.error('FAIL verify:release: release evidence is missing or stale; run `npm run evidence:record` from a clean tested worktree')
    return 1
  }
  const catalog = readJson(CATALOG_PATH)
  const report = readJson(EVIDENCE_PATH)
  const decision = releaseGateReport({ catalog, report })
  printReport(decision, report)
  if (values.json !== undefined) writeDecision(values.json, decision, report)
  if (decision.blockers.length > 0) {
    console.error(`FAIL verify:release: ${String(decision.blockers.length)} release blocker(s)`)
    return 1
  }
  console.log(`PASS verify:release: every critical/high invariant holds and every blocking lane ran${passWarningSuffix(decision)}`)
  return 0
}

function main() {
  const { values } = parseArgs({
    options: {
      json: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: node scripts/evidence/release-gate.mjs [--json <path>]')
    return
  }
  process.exitCode = judge(values)
}

try {
  main()
} catch (error) {
  console.error(`FAIL verify:release: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
