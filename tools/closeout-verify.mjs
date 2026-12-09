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
 * The same local pass audits the permission log. Every `dsh-orch permission`
 * call appends one line; a session the run listed in the record and left at
 * `danger-full-access` makes the record red until the run switches it back to
 * `workspace-write` or records it as `archived`.
 *
 * The pure half is exported for `check-invariants.mjs`, `closeout-record.mjs`,
 * and the guard test. The CLI verifies one record:
 *   node tools/closeout-verify.mjs --record <path> [--head <sha>]
 *     [--ledger-dir <dir>] [--projcache <dir>]
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { runScript } from '../scripts/cli-entry.mjs'
import { projcacheDir, readSessionCost } from '../scripts/dev/session-cost.mjs'

/** The record format this gate understands. */
export const CLOSEOUT_FORMAT_VERSION = 1

/** A 40-character lowercase or uppercase hex commit id. */
const SHA = /^[0-9a-f]{40}$/iu

/** The directory that owns local closeout records. */
export const CLOSEOUT_HOME = ['.dsh-cowork', 'closeout']

/** Repository-relative permission audit log, written by `dsh-orch permission`. */
export const PERMISSION_LOG_RELATIVE_PATH = '.dsh-cowork/orchestration/permission-log.jsonl'

/** The permission value that leaves a session fully authorized. */
const DANGER_FULL_ACCESS = 'danger-full-access'

/** Ledger summary lists counted per gate run, in output order. */
const RUN_LIST_FIELDS = Object.freeze(['passed', 'reused', 'failed', 'skipped', 'notSelected'])

/** Every gate-run count compared with its ledger, in output order. */
const RUN_COUNT_FIELDS = Object.freeze([...RUN_LIST_FIELDS, 'totalMs'])

/** Read one JSON file, reporting the path on failure. */
export function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Whether a value is a non-empty string. */
function isText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** Whether a value is a 40-character commit id. */
function isCommitId(value) {
  return typeof value === 'string' && SHA.test(value)
}

/**
 * Problems in one closeout record. Every named ledger and session cost row must
 * be supplied; a missing source is a problem, never a zero.
 *
 * @param {object} input Verification inputs.
 * @param {object|null} input.record Parsed closeout record.
 * @param {Map<string, object>} [input.ledgers] Parsed gate ledgers by run id.
 * @param {Map<string, object>} [input.costs] Cost rows by session id (`readSessionCost` shape).
 * @param {string} [input.expectedHead] HEAD that must equal the recorded head.
 * @param {object[]} [input.permissionEntries] Parsed permission-log entries, when the caller read the log.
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
  if (Array.isArray(input.permissionEntries)) {
    problems.push(...permissionLogProblems(input.permissionEntries, record.sessions.map((session) => session.id)))
  }
  return problems
}

/** Required fields and their types. */
function recordShapeProblems(record) {
  const problems = []
  if (record.formatVersion !== CLOSEOUT_FORMAT_VERSION) {
    problems.push(`closeout record formatVersion must be ${String(CLOSEOUT_FORMAT_VERSION)}`)
  }
  if (!isText(record.stage)) problems.push('closeout record needs a non-empty stage')
  problems.push(...commitIdProblems(record))
  problems.push(...listFieldProblems(record, [['runs', 'needs at least one gate run'], ['sessions', 'needs at least one session']]))
  problems.push(...objectFieldProblems(record, [['totals', 'needs totals'], ['commands', 'needs the generating commands']]))
  return problems
}

/** Missing or malformed commit ids. */
function commitIdProblems(record) {
  const problems = []
  for (const field of ['headSha', 'baseSha']) {
    if (!isCommitId(record[field])) problems.push(`closeout record ${field} must be a 40-character commit id`)
  }
  return problems
}

/** Missing or empty list fields, named by their message. */
function listFieldProblems(record, fields) {
  const problems = []
  for (const [field, message] of fields) {
    const value = record[field]
    if (!Array.isArray(value) || value.length === 0) problems.push(`closeout record ${message}`)
  }
  return problems
}

/** Missing object fields, named by their message. */
function objectFieldProblems(record, fields) {
  const problems = []
  for (const [field, message] of fields) {
    const value = record[field]
    if (value === null || typeof value !== 'object') problems.push(`closeout record ${message}`)
  }
  return problems
}

/** Run-row comparisons against the ledgers. */
function runProblems(record, ledgers) {
  const problems = []
  const seen = new Set()
  for (const run of record.runs) {
    problems.push(...oneRunShapeProblems(run))
    if (seen.has(run.runId)) problems.push(`closeout record repeats run id ${String(run.runId)}`)
    seen.add(run.runId)
    const ledger = ledgers.get(run.runId)
    if (ledger === undefined) {
      problems.push(`closeout run ${String(run.runId)} has no loaded ledger (${String(run.ledger)})`)
      continue
    }
    problems.push(...oneRunCompareProblems(run, ledger, record))
  }
  return problems
}

/** One run row's required fields. */
function oneRunShapeProblems(run) {
  const problems = []
  if (!isText(run?.runId)) problems.push('closeout run needs a run id')
  if (!isText(run?.ledger)) problems.push(`closeout run ${String(run?.runId)} needs a ledger path`)
  return [...problems, ...invalidCountProblems(run, `closeout run ${String(run?.runId)}`)]
}

/** Non-negative integer problems for one row's counted fields. */
function invalidCountProblems(row, prefix) {
  const problems = []
  for (const field of RUN_COUNT_FIELDS) {
    const value = row?.[field]
    if (!Number.isSafeInteger(value) || value < 0) problems.push(`${prefix} has an invalid ${field}`)
  }
  return problems
}

/** Run-row comparisons against one ledger's identity and summary. */
function oneRunCompareProblems(run, ledger, record) {
  const problems = []
  if (ledger.runId !== run.runId) problems.push(`closeout run ${String(run.runId)} names ledger run ${String(ledger.runId)}`)
  if (ledger.identity?.headSha !== record.headSha) {
    problems.push(`closeout run ${String(run.runId)} ledger is bound to ${String(ledger.identity?.headSha)}, not ${String(record.headSha)}`)
  }
  if (ledger.identity?.baseSha !== record.baseSha) {
    problems.push(`closeout run ${String(run.runId)} ledger is bound to base ${String(ledger.identity?.baseSha)}, not ${String(record.baseSha)}`)
  }
  if (ledger.mode !== run.mode) problems.push(`closeout run ${String(run.runId)} mode is ${String(run.mode)} but the ledger says ${String(ledger.mode)}`)
  problems.push(...countProblems(run, expectedRunCounts(ledger.summary)))
  return problems
}

/** The counts a ledger summary supports, or `null` for a missing list. */
function expectedRunCounts(summary = {}) {
  const counts = { totalMs: summary.totalMs ?? null }
  for (const field of RUN_LIST_FIELDS) counts[field] = countOrNull(summary[field])
  return counts
}

/** A list length, or `null` when the ledger has no list. */
function countOrNull(value) {
  return Array.isArray(value) ? value.length : null
}

/** Run-row counts against the ledger's expected values. */
function countProblems(run, expected) {
  const problems = []
  for (const field of RUN_COUNT_FIELDS) {
    if (expected[field] === null) {
      problems.push(`closeout run ${String(run.runId)} ledger has no ${field} list`)
      continue
    }
    if (expected[field] !== run[field]) {
      problems.push(`closeout run ${String(run.runId)} records ${field}=${String(run[field])} but the ledger says ${String(expected[field])}`)
    }
  }
  return problems
}

/** Session-row comparisons against the projection cache. */
function sessionProblems(record, costs) {
  const problems = []
  const seen = new Set()
  for (const session of record.sessions) {
    if (!isText(session?.id)) {
      problems.push('closeout session needs an id')
      continue
    }
    if (seen.has(session.id)) problems.push(`closeout record repeats session ${session.id}`)
    seen.add(session.id)
    problems.push(...sessionValueProblems(session))
    problems.push(...oneSessionCompare(session, costs.get(session.id)))
  }
  return problems
}

/** Type checks for one session row's recorded values. */
function sessionValueProblems(session) {
  const problems = []
  if (!Number.isSafeInteger(session.tokens) || session.tokens < 0) {
    problems.push(`closeout session ${String(session.id)} has invalid tokens`)
  }
  if (session.steps !== null && (!Number.isSafeInteger(session.steps) || session.steps < 0)) {
    problems.push(`closeout session ${String(session.id)} has invalid steps (use null for a projection without sessionStats)`)
  }
  return problems
}

/** One session row against its `session:cost` row. */
function oneSessionCompare(session, row) {
  if (row === undefined) return [`closeout session ${session.id} has no loaded cost row`]
  if (row.missing === true) return [`closeout session ${session.id} is missing from the projection cache`]
  const problems = []
  if (row.tokens !== session.tokens) {
    problems.push(`closeout session ${session.id} records tokens=${String(session.tokens)} but session:cost says ${String(row.tokens)}`)
  }
  if ((row.steps ?? null) !== session.steps) {
    problems.push(`closeout session ${session.id} records steps=${String(session.steps)} but session:cost says ${String(row.steps ?? null)}`)
  }
  return problems
}

/** Totals must equal the rows exactly. */
function totalProblems(record) {
  const runs = record.runs
  const sessions = record.sessions
  const steps = sessions.some((session) => session.steps === null)
    ? null
    : sessions.reduce((sum, session) => sum + (Number.isSafeInteger(session.steps) ? session.steps : 0), 0)
  const expected = {
    totalMs: runs.reduce((sum, run) => sum + (Number.isSafeInteger(run.totalMs) ? run.totalMs : 0), 0),
    failed: runs.reduce((sum, run) => sum + (Number.isSafeInteger(run.failed) ? run.failed : 0), 0),
    tokens: sessions.reduce((sum, session) => sum + (Number.isSafeInteger(session.tokens) ? session.tokens : 0), 0),
    steps,
  }
  const problems = []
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
    problems.push(...localRecordProblems(path, input))
  }
  return { applicable: true, problems, records: names }
}

/** One local record file, read and verified. */
function localRecordProblems(path, input) {
  const read = tryReadJson(path)
  if (read.error !== undefined) return [`${path}: ${read.error}`]
  try {
    const sources = loadSources(read.value, input)
    const permission = readPermissionLog(input.root, input.fileExists)
    return [
      ...closeoutRecordProblems({
        record: read.value,
        ...sources,
        expectedHead: input.headSha,
        permissionEntries: permission.entries,
      }),
      ...permission.problems,
    ].map((problem) => `${path}: ${problem}`)
  } catch (error) {
    return [`${path}: ${error instanceof Error ? error.message : String(error)}`]
  }
}

/** Read the permission log under one root, with an injectable file probe. */
function readPermissionLog(root, fileExists) {
  const path = join(root, ...PERMISSION_LOG_RELATIVE_PATH.split('/'))
  const exists = fileExists ?? ((candidate) => existsSync(candidate))
  if (!exists(path)) return { entries: [], problems: [] }
  return parsePermissionLog(readFileSync(path, 'utf8'))
}

/**
 * Parse the permission log's JSONL text.
 *
 * A malformed line is a problem, not a skipped row: the log is the audit trail,
 * and dropping a line would let a running session disappear from the check.
 *
 * @param {string} text File contents.
 * @returns {{entries: object[], problems: string[]}} Parsed entries and line problems.
 */
export function parsePermissionLog(text) {
  const entries = []
  const problems = []
  const lines = String(text ?? '').split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    let value
    try {
      value = JSON.parse(line)
    } catch (error) {
      problems.push(`permission log line ${String(index + 1)} is not JSON: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const problem = permissionLogEntryProblem(value, index + 1)
    if (problem === null) entries.push(value)
    else problems.push(problem)
  }
  return { entries, problems }
}

/** The shape problem of one permission-log entry, or `null`. */
function permissionLogEntryProblem(value, line) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return `permission log line ${String(line)} is not an object`
  }
  if (typeof value.at !== 'string' || value.at === '') return `permission log line ${String(line)} has no at`
  if (typeof value.sessionId !== 'string' || value.sessionId === '') {
    return `permission log line ${String(line)} has no sessionId`
  }
  if (typeof value.newValue !== 'string' || value.newValue === '') {
    return `permission log line ${String(line)} has no newValue`
  }
  return null
}

/**
 * Permission-log problems for one closeout.
 *
 * Only the sessions the closeout record lists are audited, so a parallel run's
 * still-open session does not fail another run's closeout. The last entry per
 * session counts; the log is append-only, so file order is time order. A
 * session whose last change is `danger-full-access` is red until the run
 * switches it back to `workspace-write` or records it as `archived`.
 *
 * @param {object[]} entries Parsed entries in file order.
 * @param {string[]} sessionIds Session ids the closeout record lists.
 * @returns {string[]} One problem per session left in super mode.
 */
export function permissionLogProblems(entries, sessionIds) {
  const wanted = new Set(sessionIds)
  const last = new Map()
  for (const entry of entries) {
    if (wanted.has(entry.sessionId)) last.set(entry.sessionId, entry)
  }
  const problems = []
  for (const [sessionId, entry] of last) {
    if (entry.newValue !== DANGER_FULL_ACCESS) continue
    problems.push(
      `session ${sessionId} was left at ${DANGER_FULL_ACCESS} (last change ${entry.at}, title ${String(entry.title ?? '<none>')}); switch it back to workspace-write or record it as archived`,
    )
  }
  return problems
}

/** Parse a JSON file as a value or a read error. */
function tryReadJson(path) {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { error: `cannot read closeout record: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Load one record's ledgers and cost rows. */
function loadSources(record, input) {
  return {
    ledgers: loadLedgers(record, input.root),
    costs: loadCosts(record, input.projcacheDir ?? projcacheDir()),
  }
}

/** Ledgers named by one record, resolved from the repository root. */
function loadLedgers(record, root) {
  const ledgers = new Map()
  for (const run of Array.isArray(record?.runs) ? record.runs : []) {
    if (typeof run?.ledger !== 'string') continue
    ledgers.set(run.runId, readLedger(root, run.ledger))
  }
  return ledgers
}

/** Read one ledger, naming the record's relative path on failure. */
function readLedger(root, rel) {
  try {
    return readJson(resolve(root, rel))
  } catch (error) {
    throw new Error(`cannot read ledger ${rel}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Session cost rows named by one record. */
function loadCosts(record, cacheDir) {
  const costs = new Map()
  for (const session of Array.isArray(record?.sessions) ? record.sessions : []) {
    if (typeof session?.id !== 'string') continue
    costs.set(session.id, readSessionCost(session.id, cacheDir))
  }
  return costs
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

/** Ledgers named by a CLI record, resolved from the working directory. */
function cliLedgers(record, cwd) {
  const ledgers = new Map()
  for (const run of record.runs ?? []) {
    if (typeof run?.ledger !== 'string') continue
    ledgers.set(run.runId, readJson(run.ledger.startsWith('/') ? run.ledger : resolve(cwd, run.ledger)))
  }
  return ledgers
}

/** Session cost rows named by a CLI record. */
function cliCosts(record, cacheDir) {
  const costs = new Map()
  for (const session of record.sessions ?? []) {
    if (typeof session?.id !== 'string') continue
    costs.set(session.id, readSessionCost(session.id, cacheDir))
  }
  return costs
}

/** CLI mode: verify one record against its sources. */
export function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const values = parseCli(argv)
  const record = readJson(resolve(cwd, values.record))
  const permission = readPermissionLog(cwd)
  const problems = [
    ...closeoutRecordProblems({
      record,
      ledgers: cliLedgers(record, cwd),
      costs: cliCosts(record, values.projcache ?? projcacheDir()),
      expectedHead: values.head,
      permissionEntries: permission.entries,
    }),
    ...permission.problems,
  ]
  if (problems.length === 0) {
    console.log(`PASS closeout-verify: ${record.stage} at ${record.headSha} (${String(record.runs.length)} run(s), ${String(record.sessions.length)} session(s))`)
    return 0
  }
  console.log('FAIL closeout-verify')
  for (const problem of problems) console.log(`  ${problem}`)
  return 1
}

runScript(import.meta.url, () => { process.exitCode = main() }, 'closeout-verify')
