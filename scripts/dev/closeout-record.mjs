#!/usr/bin/env node
/**
 * Write one stage closeout record from its sources: gate ledgers and
 * `dev:session-cost`. The record is generated, not hand-typed, so its counts,
 * durations, and tokens start equal to the sources; `tools/closeout-verify.mjs`
 * re-reads the sources and fails if the record was edited afterwards.
 *
 * Records live under `.dsh-cowork/closeout/` (gitignored process evidence). The
 * dispatcher verifies the record at the stage boundary, after the executing
 * session has gone idle: a live session keeps growing, so its token count is
 * only stable once the session stops.
 *
 * Usage:
 *   npm run dev:closeout-record -- --stage <id> --run <runId> [--run ...]
 *     --session <id> [--session ...] [--base <sha>] [--head <sha>]
 *     [--ledger-dir <dir>] [--projcache <dir>] [--out <path>]
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'
import { readSessionCost, projcacheDir } from './session-cost.mjs'
import { CLOSEOUT_FORMAT_VERSION, closeoutRecordProblems, readJson } from '../../tools/closeout-verify.mjs'

/** The default ledger directory, relative to the repository root. */
const LEDGER_HOME = ['.dsh-cowork', 'gates']

/** The default output directory, relative to the repository root. */
const OUTPUT_HOME = ['.dsh-cowork', 'closeout']

/** The ledger path for one run id. */
function ledgerPath(runId, ledgerDir) {
  return join(ledgerDir, `${runId}.json`)
}

/** Read one run ledger, failing with the path a reader can fix. */
function requireLedger(runId, ledgerDir) {
  const path = ledgerPath(runId, ledgerDir)
  if (!existsSync(path)) throw new Error(`ledger not found: ${path}`)
  return readJson(path)
}

/** A list length, or zero when the ledger summary omits the list. */
function listLength(value) {
  return (value ?? []).length
}

/** Counts of one ledger summary. */
function summaryCounts(summary = {}) {
  return {
    totalMs: summary.totalMs,
    passed: listLength(summary.passed),
    reused: listLength(summary.reused),
    failed: listLength(summary.failed),
    skipped: listLength(summary.skipped),
    notSelected: listLength(summary.notSelected),
  }
}

/**
 * One run row: the ledger, its path relative to the repository, and its counts.
 *
 * @param {string} runId Gate run id.
 * @param {string} ledgerDir Directory holding `<runId>.json`.
 * @param {string} relativeTo Directory the recorded ledger path is relative to.
 * @returns {{ledger: object, row: object}} The ledger and the record row.
 */
function runRow(runId, ledgerDir, relativeTo) {
  const ledger = requireLedger(runId, ledgerDir)
  const path = ledgerPath(runId, ledgerDir)
  return {
    ledger,
    row: {
      runId,
      ledger: relative(resolve(relativeTo), path).split('\\').join('/'),
      mode: ledger.mode,
      ...summaryCounts(ledger.summary),
    },
  }
}

/** One session row from the projection cache. */
function sessionRow(id, cacheDir) {
  const row = readSessionCost(id, cacheDir)
  if (row.missing === true) throw new Error(`session ${id} is missing from the projection cache ${cacheDir}`)
  return { id, tokens: row.tokens, steps: row.steps ?? null }
}

/** The head one loaded ledger is bound to. */
function ledgerHead(entry) {
  return entry.ledger.identity?.headSha
}

/** Refuse ledgers that disagree on the head. */
function requireSharedHead(loaded) {
  const head = ledgerHead(loaded[0])
  for (const entry of loaded) {
    if (ledgerHead(entry) !== head) {
      throw new Error(`ledgers disagree on the head: ${String(ledgerHead(entry))} vs ${String(head)}`)
    }
  }
}

/** Sum one numeric field across rows. */
function sumOf(rows, field) {
  return rows.reduce((sum, row) => sum + row[field], 0)
}

/** Totals of one record's rows. */
function totalsOf(runs, sessions) {
  const steps = sessions.some((session) => session.steps === null) ? null : sumOf(sessions, 'steps')
  return { totalMs: sumOf(runs, 'totalMs'), failed: sumOf(runs, 'failed'), tokens: sumOf(sessions, 'tokens'), steps }
}

/**
 * Build one closeout record from its sources.
 *
 * @param {object} options Resolved inputs.
 * @param {string} options.stage Stage id recorded in the record.
 * @param {string[]} options.runIds Gate run ids to read from `ledgerDir`.
 * @param {string[]} options.sessionIds Session ids to read from `cacheDir`.
 * @param {string} options.ledgerDir Directory holding `<runId>.json`.
 * @param {string} options.cacheDir Projection-cache directory for `dev:session-cost`.
 * @param {string} options.cwd Directory the recorded ledger paths are relative to.
 * @param {string} options.headSha Full commit id the record is bound to.
 * @param {string} [options.baseSha] Verified base; defaults to the ledger identity.
 * @returns {object} The record, before verification.
 */
function buildRecord(options) {
  const loaded = options.runIds.map((runId) => runRow(runId, options.ledgerDir, options.cwd))
  requireSharedHead(loaded)
  const runs = loaded.map((entry) => entry.row)
  const sessions = options.sessionIds.map((id) => sessionRow(id, options.cacheDir))
  const base = options.baseSha ?? loaded[0].ledger.identity?.baseSha
  return {
    formatVersion: CLOSEOUT_FORMAT_VERSION,
    stage: options.stage,
    headSha: options.headSha,
    baseSha: base,
    runs,
    sessions,
    totals: totalsOf(runs, sessions),
    commands: {
      gates: `npm run gates -- report --since ${String(base)}`,
      sessionCost: `npm run dev:session-cost -- ${options.sessionIds.map((id) => `--session ${id}`).join(' ')}`,
    },
  }
}

/** Verify a record against the same sources it was built from. */
function verifyRecord(record, options) {
  const ledgers = new Map(record.runs.map((run) => [run.runId, readJson(ledgerPath(run.runId, options.ledgerDir))]))
  const costs = new Map(record.sessions.map((session) => [session.id, readSessionCost(session.id, options.cacheDir)]))
  return closeoutRecordProblems({ record, ledgers, costs })
}

/** Resolve one git revision to its full commit id. */
function gitHead(cwd, revision) {
  const result = spawnSync('git', ['-C', cwd, 'rev-parse', revision], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git rev-parse ${revision} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

/** Throw unless `value` is a non-empty string. */
function requireText(value, message) {
  if (value === undefined || value.trim() === '') throw new Error(message)
}

/** Throw unless `value` is a non-empty array. */
function requireNonEmpty(value, message) {
  if (!Array.isArray(value) || value.length === 0) throw new Error(message)
}

/** Parse one CLI invocation. */
function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      stage: { type: 'string' },
      run: { type: 'string', multiple: true },
      session: { type: 'string', multiple: true },
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      'ledger-dir': { type: 'string' },
      projcache: { type: 'string' },
      out: { type: 'string' },
    },
    strict: true,
  })
  requireText(values.stage, '--stage <id> is required')
  requireNonEmpty(values.run, 'at least one --run <runId> is required')
  requireNonEmpty(values.session, 'at least one --session <id> is required')
  return values
}

/** Resolve the CLI values into the builder's inputs. */
function resolveOptions(values, cwd) {
  return {
    stage: values.stage,
    runIds: values.run,
    sessionIds: values.session,
    ledgerDir: resolve(cwd, values['ledger-dir'] ?? join(...LEDGER_HOME)),
    cacheDir: values.projcache ?? projcacheDir(),
    cwd,
    headSha: gitHead(cwd, values.head),
    baseSha: values.base,
  }
}

/** The output path for one record. */
function outPath(values, cwd) {
  return resolve(cwd, values.out ?? join(...OUTPUT_HOME, `${values.stage}.json`))
}

function main() {
  const values = parseOptions(process.argv.slice(2))
  const cwd = process.cwd()
  const options = resolveOptions(values, cwd)
  const record = buildRecord(options)
  const problems = verifyRecord(record, options)
  if (problems.length > 0) {
    console.error('closeout-record: refusing to write an unverifiable record')
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
    return
  }
  const out = outPath(values, cwd)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`)
  console.log(`closeout-record: wrote ${out}`)
  console.log(`  head ${record.headSha}; ${String(record.runs.length)} run(s), ${String(record.sessions.length)} session(s), ${String(record.totals.tokens)} tokens, failed ${String(record.totals.failed)}`)
}

runScript(import.meta.url, main, 'closeout-record')
