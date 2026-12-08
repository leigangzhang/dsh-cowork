#!/usr/bin/env node
/**
 * The `closeout-verify` gate: stage closeout numbers must be reproducible from
 * their sources.
 *
 * A closeout record is generated from gate ledgers and `session:cost`, not
 * hand-written. It carries the stage head, one row per gate run (run id, mode,
 * duration, and gate counts), one row per counted session (tokens and steps),
 * and the totals. Verification reloads every named ledger and session
 * projection and compares the record with them, so a mistyped failure count or
 * a cost quoted from the wrong session is red.
 *
 * Records are process evidence, not tracked files: the executing session writes
 * `.dsh-cowork/closeout/<stage>.json` (gitignored) and the dispatcher verifies
 * it at the stage boundary. `npm run check` verifies any such local records and
 * prints an explicit `not-applicable` when none exist; CI has none.
 *
 * The pure half is exported for `check-invariants.mjs` and the guard test.
 * The CLI verifies one record:
 *   node tools/closeout-verify.mjs --record <path> [--head <sha>]
 *     [--ledger-dir <dir>] [--projcache <dir>]
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { projcacheDir, readSessionCost } from '../scripts/dev/session-cost.mjs'

/** The record format this gate understands. */
export const CLOSEOUT_FORMAT_VERSION = 1

/** A 40-character lowercase or uppercase hex commit id. */
const SHA = /^[0-9a-f]{40}$/iu

/** The directory that owns local closeout records. */
export const CLOSEOUT_HOME = ['.dsh-cowork', 'closeout']

/**
 * Problems in one closeout record. Every named ledger and session cost row must
 * be supplied; a missing source is a problem, never a zero.
 *
 * @param {object} input Verification inputs.
 * @param {object|null} input.record Parsed closeout record.
 * @param {Map<string, object>} [input.ledgers] Parsed gate ledgers by run id.
 * @param {Map<string, object>} [input.costs] Cost rows by session id (`readSessionCost` shape).
 * @param {string} [input.expectedHead] HEAD that must equal the recorded head.
 * @returns {string[]} One problem per mismatch, missing source, or malformed field.
 */
export function closeoutRecordProblems(input) {
  const record = input.record
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return ['closeout record must be an object']
  const shape = recordShapeProblems(record)
  if (shape.length > 0) return shape
  const problems = []
  if (input.expectedHead !== undefined && record.headSha.toLowerCase() !== input.expectedHead.toLowerCase()) {
    problems.push(`closeout record is bound to ${record.headSha} but HEAD is ${input.expectedHead}`)
  }
  problems.push(...runProblems(record, input.ledgers ?? new Map()))
  problems.push(...sessionProblems(record, input.costs ?? new Map()))
  problems.push(...totalProblems(record))
  return problems
}

/** Required fields and their types. */
function recordShapeProblems(record) {
  const problems = []
  if (record.formatVersion !== CLOSEOUT_FORMAT_VERSION) {
    problems.push(`closeout record formatVersion must be ${String(CLOSEOUT_FORMAT_VERSION)}`)
  }
  if (typeof record.stage !== 'string' || record.stage.trim() === '') problems.push('closeout record needs a non-empty stage')
  for (const field of ['headSha', 'baseSha']) {
    if (typeof record[field] !== 'string' || !SHA.test(record[field])) problems.push(`closeout record ${field} must be a 40-character commit id`)
  }
  if (!Array.isArray(record.runs) || record.runs.length === 0) problems.push('closeout record needs at least one gate run')
  if (!Array.isArray(record.sessions) || record.sessions.length === 0) problems.push('closeout record needs at least one session')
  if (record.totals === null || typeof record.totals !== 'object') problems.push('closeout record needs totals')
  if (record.commands === null || typeof record.commands !== 'object') problems.push('closeout record needs the generating commands')
  return problems
}

/** Run-row comparisons against the ledgers. */
function runProblems(record, ledgers) {
  const problems = []
  const seen = new Set()
  for (const run of record.runs) {
    problems.push(...oneRunShapeProblems(run))
    if (seen.has(run.runId)) problems.push(`closeout record repeats run id ${run.runId}`)
    seen.add(run.runId)
    const ledger = ledgers.get(run.runId)
    if (ledger === undefined) {
      problems.push(`closeout run ${run.runId} has no loaded ledger (${String(run.ledger)})`)
      continue
    }
    problems.push(...oneRunCompareProblems(run, ledger, record.headSha))
  }
  return problems
}

/** One run row's required fields. */
function oneRunShapeProblems(run) {
  const problems = []
  if (typeof run?.runId !== 'string' || run.runId.trim() === '') problems.push('closeout run needs a run id')
  if (typeof run?.ledger !== 'string' || run.ledger.trim() === '') problems.push(`closeout run ${String(run?.runId)} needs a ledger path`)
  for (const field of ['passed', 'reused', 'failed', 'skipped', 'notSelected', 'totalMs']) {
    if (!Number.isSafeInteger(run?.[field]) || run[field] < 0) problems.push(`closeout run ${String(run?.runId)} has an invalid ${field}`)
  }
  return problems
}

/** Run-row comparisons against one ledger's identity and summary. */
function oneRunCompareProblems(run, ledger, headSha) {
  const problems = []
  if (ledger.runId !== run.runId) problems.push(`closeout run ${run.runId} names ledger run ${String(ledger.runId)}`)
  if (ledger.identity?.headSha !== headSha) problems.push(`closeout run ${run.runId} ledger is bound to ${String(ledger.identity?.headSha)}, not ${String(headSha)}`)
  if (ledger.mode !== run.mode) problems.push(`closeout run ${run.runId} mode is ${String(run.mode)} but the ledger says ${String(ledger.mode)}`)
  const summary = ledger.summary ?? {}
  const expected = {
    passed: Array.isArray(summary.passed) ? summary.passed.length : null,
    reused: Array.isArray(summary.reused) ? summary.reused.length : null,
    failed: Array.isArray(summary.failed) ? summary.failed.length : null,
    skipped: Array.isArray(summary.skipped) ? summary.skipped.length : null,
    notSelected: Array.isArray(summary.notSelected) ? summary.notSelected.length : null,
    totalMs: summary.totalMs,
  }
  for (const field of Object.keys(expected)) {
    if (expected[field] === null) {
      problems.push(`closeout run ${run.runId} ledger has no ${field} list`)
      continue
    }
    if (expected[field] !== run[field]) {
      problems.push(`closeout run ${run.runId} records ${field}=${String(run[field])} but the ledger says ${String(expected[field])}`)
    }
  }
  return problems
}

/** Session-row comparisons against the projection cache. */
function sessionProblems(record, costs) {
  const problems = []
  const seen = new Set()
  for (const session of record.sessions) {
    if (typeof session?.id !== 'string' || session.id.trim() === '') {
      problems.push('closeout session needs an id')
      continue
    }
    if (seen.has(session.id)) problems.push(`closeout record repeats session ${session.id}`)
    seen.add(session.id)
    eventsProblems(session, problems)
    const row = costs.get(session.id)
    if (row === undefined) {
      problems.push(`closeout session ${session.id} has no loaded cost row`)
      continue
    }
    if (row.missing === true) {
      problems.push(`closeout session ${session.id} is missing from the projection cache`)
      continue
    }
    if (row.tokens !== session.tokens) {
      problems.push(`closeout session ${session.id} records tokens=${String(session.tokens)} but session:cost says ${String(row.tokens)}`)
    }
    const rowSteps = row.steps ?? null
    if (rowSteps !== session.steps) {
      problems.push(`closeout session ${session.id} records steps=${String(session.steps)} but session:cost says ${String(rowSteps)}`)
    }
  }
  return problems
}

/** Type checks for one session row's recorded values. */
function eventsProblems(session, problems) {
  if (!Number.isSafeInteger(session.tokens) || session.tokens < 0) {
    problems.push(`closeout session ${String(session.id)} has invalid tokens`)
  }
  if (session.steps !== null && (!Number.isSafeInteger(session.steps) || session.steps < 0)) {
    problems.push(`closeout session ${String(session.id)} has invalid steps (use null for a projection without sessionStats)`)
  }
}

/** Totals must equal the rows exactly. */
function totalProblems(record) {
  const problems = []
  const runs = record.runs
  const sessions = record.sessions
  const totalMs = runs.reduce((sum, run) => sum + (Number.isSafeInteger(run.totalMs) ? run.totalMs : 0), 0)
  const failed = runs.reduce((sum, run) => sum + (Number.isSafeInteger(run.failed) ? run.failed : 0), 0)
  const tokens = sessions.reduce((sum, session) => sum + (Number.isSafeInteger(session.tokens) ? session.tokens : 0), 0)
  const steps = sessions.some((session) => session.steps === null)
    ? null
    : sessions.reduce((sum, session) => sum + (Number.isSafeInteger(session.steps) ? session.steps : 0), 0)
  const expected = { totalMs, failed, tokens, steps }
  for (const [field, value] of Object.entries(expected)) {
    if (record.totals[field] !== value) {
      problems.push(`closeout totals ${field}=${String(record.totals[field])} do not equal the rows (${String(value)})`)
    }
  }
  return problems
}

/**
 * Verify every local closeout record under `.dsh-cowork/closeout/`.
 *
 * @param {object} input Repository inputs.
 * @param {string} input.root Repository root.
 * @param {(rel: string) => boolean} [input.fileExists] File probe, for tests.
 * @param {(dir: string) => string[]} [input.listDir] Directory listing, for tests.
 * @param {string} [input.headSha] Current HEAD.
 * @returns {{applicable: boolean, problems: string[], records: string[]}} Verdict.
 */
export function localCloseoutProblems(input) {
  const home = join(input.root, ...CLOSEOUT_HOME)
  const list = input.listDir ?? ((dir) => readdirSync(dir))
  const exists = input.fileExists ?? ((path) => existsSync(path))
  if (!exists(home)) return { applicable: false, problems: [], records: [] }
  const names = list(home).filter((name) => name.endsWith('.json')).sort()
  if (names.length === 0) return { applicable: false, problems: [], records: [] }
  const problems = []
  for (const name of names) {
    const path = join(home, name)
    let record
    try {
      record = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      problems.push(`${path}: cannot read closeout record: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    problems.push(...recordFileProblems(record, input, path))
  }
  return { applicable: true, problems, records: names }
}

/** Load one record's sources and verify it. */
function recordFileProblems(record, input, path) {
  const root = input.root
  const ledgers = new Map()
  const costs = new Map()
  for (const run of Array.isArray(record?.runs) ? record.runs : []) {
    if (typeof run?.ledger !== 'string') continue
    const ledgerPath = resolve(root, run.ledger)
    try {
      ledgers.set(run.runId, JSON.parse(readFileSync(ledgerPath, 'utf8')))
    } catch (error) {
      return [`${path}: cannot read ledger ${run.ledger}: ${error instanceof Error ? error.message : String(error)}`]
    }
  }
  const cacheDir = input.projcacheDir ?? projcacheDir()
  for (const session of Array.isArray(record?.sessions) ? record.sessions : []) {
    if (typeof session?.id !== 'string') continue
    costs.set(session.id, readSessionCost(session.id, cacheDir))
  }
  return closeoutRecordProblems({ record, ledgers, costs, expectedHead: input.headSha }).map((problem) => `${path}: ${problem}`)
}

/** Read a JSON file, reporting the path on failure. */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Parse one CLI invocation. */
function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      record: { type: 'string' },
      head: { type: 'string' },
      'ledger-dir': { type: 'string' },
      projcache: { type: 'string' },
    },
    strict: true,
  })
  if (values.record === undefined) throw new Error('--record <path> is required')
  return values
}

/** CLI mode: verify one record against its sources. */
export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const values = parseCli(argv)
  const recordPath = resolve(cwd, values.record)
  const record = readJson(recordPath)
  const ledgers = new Map()
  for (const run of record.runs ?? []) {
    if (typeof run?.ledger !== 'string') continue
    const ledgerPath = run.ledger.startsWith('/') ? run.ledger : resolve(cwd, run.ledger)
    ledgers.set(run.runId, readJson(ledgerPath))
  }
  const cacheDir = values.projcache ?? projcacheDir()
  const costs = new Map()
  for (const session of record.sessions ?? []) {
    if (typeof session?.id !== 'string') continue
    costs.set(session.id, readSessionCost(session.id, cacheDir))
  }
  const problems = closeoutRecordProblems({ record, ledgers, costs, expectedHead: values.head })
  if (problems.length === 0) {
    console.log(`PASS closeout-verify: ${record.stage} at ${record.headSha} (${String(record.runs.length)} run(s), ${String(record.sessions.length)} session(s))`)
    return 0
  }
  console.log('FAIL closeout-verify')
  for (const problem of problems) console.log(`  ${problem}`)
  return 1
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`closeout-verify: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}
