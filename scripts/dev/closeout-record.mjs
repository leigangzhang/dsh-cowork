#!/usr/bin/env node
/**
 * Write one stage closeout record from its sources: gate ledgers and
 * `session:cost`. The record is generated, not hand-typed, so its counts,
 * durations, and tokens start equal to the sources; `tools/closeout-verify.mjs`
 * re-reads the sources and fails if the record was edited afterwards.
 *
 * Records live under `.dsh-cowork/closeout/` (gitignored process evidence). The
 * dispatcher verifies the record at the stage boundary, after the executing
 * session has gone idle: a live session keeps growing, so its token count is
 * only stable once the session stops.
 *
 * Usage:
 *   node scripts/dev/closeout-record.mjs --stage <id> --run <runId> [--run ...]
 *     --session <id> [--session ...] [--base <sha>] [--head <sha>]
 *     [--ledger-dir <dir>] [--projcache <dir>] [--out <path>]
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'
import { readSessionCost, projcacheDir } from './session-cost.mjs'
import { CLOSEOUT_FORMAT_VERSION, closeoutRecordProblems } from '../../tools/closeout-verify.mjs'

/** The default ledger directory, relative to the repository root. */
const LEDGER_HOME = ['.dsh-cowork', 'gates']

/** The default output directory, relative to the repository root. */
const OUTPUT_HOME = ['.dsh-cowork', 'closeout']

/** Read one JSON file with a path-bearing error. */
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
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
  if (values.stage === undefined || values.stage.trim() === '') throw new Error('--stage <id> is required')
  if (!Array.isArray(values.run) || values.run.length === 0) throw new Error('at least one --run <runId> is required')
  if (!Array.isArray(values.session) || values.session.length === 0) throw new Error('at least one --session <id> is required')
  return values
}

/** Resolve one git revision to its full commit id. */
function gitHead(cwd, revision) {
  const result = spawnSync('git', ['-C', cwd, 'rev-parse', revision], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git rev-parse ${revision} failed: ${result.stderr.trim()}`)
  return result.stdout.trim()
}

/** One run row read from its ledger. */
function runRow(runId, ledgerDir, relativeTo) {
  const path = join(ledgerDir, `${runId}.json`)
  if (!existsSync(path)) throw new Error(`ledger not found: ${path}`)
  const ledger = readJson(path)
  const summary = ledger.summary ?? {}
  return {
    ledger,
    row: {
      runId,
      ledger: relative(resolve(relativeTo), path).split('\\').join('/'),
      mode: ledger.mode,
      totalMs: summary.totalMs,
      passed: (summary.passed ?? []).length,
      reused: (summary.reused ?? []).length,
      failed: (summary.failed ?? []).length,
      skipped: (summary.skipped ?? []).length,
      notSelected: (summary.notSelected ?? []).length,
    },
  }
}

/** The record for the supplied sources. */
function buildRecord(values, cwd) {
  const ledgerDir = resolve(cwd, values['ledger-dir'] ?? join(...LEDGER_HOME))
  const loaded = values.run.map((runId) => runRow(runId, ledgerDir, cwd))
  const rows = loaded.map((entry) => entry.row)
  const headFromLedger = loaded[0].ledger.identity?.headSha
  const baseFromLedger = loaded[0].ledger.identity?.baseSha
  for (const entry of loaded) {
    if (entry.ledger.identity?.headSha !== headFromLedger) throw new Error(`ledgers disagree on the head: ${String(entry.ledger.identity?.headSha)} vs ${String(headFromLedger)}`)
  }
  const cacheDir = values.projcache ?? projcacheDir()
  const sessions = values.session.map((id) => {
    const row = readSessionCost(id, cacheDir)
    if (row.missing === true) throw new Error(`session ${id} is missing from the projection cache ${cacheDir}`)
    return { id, tokens: row.tokens, steps: row.steps ?? null }
  })
  const steps = sessions.some((session) => session.steps === null)
    ? null
    : sessions.reduce((sum, session) => sum + session.steps, 0)
  return {
    formatVersion: CLOSEOUT_FORMAT_VERSION,
    stage: values.stage,
    headSha: gitHead(cwd, values.head),
    baseSha: values.base ?? baseFromLedger,
    runs: rows,
    sessions,
    totals: {
      totalMs: rows.reduce((sum, run) => sum + run.totalMs, 0),
      failed: rows.reduce((sum, run) => sum + run.failed, 0),
      tokens: sessions.reduce((sum, session) => sum + session.tokens, 0),
      steps,
    },
    commands: {
      gates: `npm run gates -- report --since ${values.base ?? baseFromLedger}`,
      sessionCost: `npm run session:cost -- ${values.session.map((id) => `--session ${id}`).join(' ')}`,
    },
  }
}

/** Verify the record against the same sources. */
function verifyRecord(record, values, cwd) {
  const ledgerDir = resolve(cwd, values['ledger-dir'] ?? join(...LEDGER_HOME))
  const ledgers = new Map()
  for (const run of record.runs) {
    ledgers.set(run.runId, readJson(join(ledgerDir, `${run.runId}.json`)))
  }
  const cacheDir = values.projcache ?? projcacheDir()
  const costs = new Map(record.sessions.map((session) => [session.id, readSessionCost(session.id, cacheDir)]))
  return closeoutRecordProblems({ record, ledgers, costs })
}

async function main() {
  const values = parseOptions(process.argv.slice(2))
  const cwd = process.cwd()
  if (values.base === undefined && values.run.length === 0) throw new Error('--base is required when no ledger is supplied')
  const record = buildRecord(values, cwd)
  const problems = verifyRecord(record, values, cwd)
  if (problems.length > 0) {
    console.error('closeout-record: refusing to write an unverifiable record')
    for (const problem of problems) console.error(`  ${problem}`)
    process.exitCode = 1
    return
  }
  const out = resolve(cwd, values.out ?? join(...OUTPUT_HOME, `${values.stage}.json`))
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, `${JSON.stringify(record, null, 2)}\n`)
  console.log(`closeout-record: wrote ${out}`)
  console.log(`  head ${record.headSha}; ${String(record.runs.length)} run(s), ${String(record.sessions.length)} session(s), ${String(record.totals.tokens)} tokens, failed ${String(record.totals.failed)}`)
}

runScript(import.meta.url, main, 'closeout-record')
