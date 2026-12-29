/**
 * Run-summary rendering for the gate runner: mode assembly over the shared
 * job-summary fragments and the runner's GITHUB_STEP_SUMMARY sink.
 */
import { durableWrite, outputPath } from '../../scripts/lib/build-record.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { readJobFragments, renderModeSummary, writeJobSummary } from '../../scripts/lib/job-summary.mjs'

/** Summary title for each aggregate; CI job display names match their mode. */
const MODE_TITLES = Object.freeze({
  static: 'Run static checks',
  unit: 'Run unit tests with coverage',
  heavy: 'Run host checks on the heavy runner',
  quick: 'Quick aggregate',
  pr: 'PR aggregate',
  record: 'Record aggregate',
  nightly: 'Heavy Nightly',
  live: 'Live evaluation',
  release: 'Publish plugin',
})

function readInvariantDelta(ledgerDir, runId) {
  const path = join(ledgerDir, runId, 'invariant-delta.json')
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Format a run's gates as its GitHub job summary using the shared summary module.
 *
 * @param {object} ledger Run ledger.
 * @param {{title?: string, invariantDelta?: object|null, event?: string, fragments?: object[]}} [options] Summary options.
 * @returns {string} Summary Markdown.
 */
export function formatJobSummary(ledger, options = {}) {
  return renderModeSummary({
    mode: ledger.mode,
    ledger,
    graph: options.graph ?? null,
    fragments: options.fragments,
    invariantDelta: options.invariantDelta ?? null,
    event: options.event ?? 'local',
    title: options.title ?? MODE_TITLES[ledger.mode] ?? null,
  })
}

/**
 * Append the job summary when Actions provided `GITHUB_STEP_SUMMARY`.
 *
 * `unit` and `heavy` have dedicated producers (test coverage and the heavy
 * publisher) that include more than the gate table, so the runner leaves those
 * summaries to them. A write failure is logged instead of replacing the gate
 * verdict with a runner error.
 *
 * @param {object} ctx Scheduler context.
 * @param {object} ledger Run ledger.
 * @returns {void}
 */
function unitSummaryForRun(ctx, ledger) {
  const fragments = readJobFragments('unit', { dir: ctx.summaryDir })
  return renderModeSummary({
    mode: 'unit',
    ledger,
    graph: ctx.graph,
    fragments,
    environment: {
      ...ctx.env,
      BASE_SHA: ctx.env.BASE_SHA ?? ctx.identity.baseSha,
      HEAD_SHA: ctx.env.HEAD_SHA ?? ctx.identity.headSha,
    },
  })
}

function formatRunSummary(ctx, ledger) {
  if (ctx.mode === 'unit') return unitSummaryForRun(ctx, ledger)
  const invariantDelta = ctx.mode === 'static' ? readInvariantDelta(ctx.ledgerDir, ctx.runId) : null
  return formatJobSummary(ledger, {
    graph: ctx.graph,
    fragments: readJobFragments(ctx.mode, { dir: ctx.summaryDir }),
    invariantDelta,
    event: ctx.env.GITHUB_EVENT_NAME ?? 'local',
  })
}

function strictSummary(ctx) {
  return ctx.mode === 'record' && !ctx.abortReason
}

function summaryWriter(ctx) {
  return ctx.mode === 'record' ? durableWrite : undefined
}

export function writeJobSummaryForRun(ctx, ledger) {
  if (ctx.mode === 'heavy' || ctx.env.DSH_JOB_SUMMARY_EXTERNAL === '1') return
  const summaryPath = ctx.env.GITHUB_STEP_SUMMARY
  if (typeof summaryPath !== 'string' || summaryPath === '') return
  if (ctx.summaryAttempted) return
  ctx.summaryAttempted = true
  try {
    const path = outputPath(ctx.cwd, resolve(summaryPath), { reserved: ctx.reservedOutputs })
    writeJobSummary(formatRunSummary(ctx, ledger), { path, writeFile: summaryWriter(ctx) })
  } catch (error) {
    if (strictSummary(ctx)) throw error
    ctx.log(`WARN job summary: cannot append ${summaryPath}: ${error.message}`)
  }
}

/**
 * Print the ledger verdict, one line per gate, and the skipped ids.
 *
 * @param {object} ledger Written run ledger.
 * @param {(line: string) => void} log Line sink.
 * @returns {void}
 */
/** One summary row for a gate record. */
function gateSummaryLine(gate) {
  const reason = gate.skipReason === null ? '' : ` (${gate.skipReason})`
  return `  ${gate.state.padEnd(12)} ${gate.id}${reason}`
}

/** One optional summary section line, or null when the id list is empty. */
function summarySection(label, ids, suffix) {
  return ids.length === 0 ? null : `${label}: ${ids.join(', ')}${suffix}`
}

export function printLedgerSummary(ledger, log) {
  const { summary } = ledger
  log(`gates ${ledger.mode}: ${summary.verdict.toUpperCase()} in ${String(summary.totalMs)}ms (run ${ledger.runId})`)
  if (typeof ledger.abortReason === 'string' && ledger.abortReason !== '') log(`abort: ${ledger.abortReason}`)
  for (const gate of ledger.gates) log(gateSummaryLine(gate))
  const lines = [
    summarySection('reused', summary.reused ?? [], ' — results taken from an ancestor run with unchanged inputs'),
    summarySection('skipped', summary.skipped ?? [], ' — the verdict does not count these as passed'),
    summarySection('not-selected', summary.notSelected ?? [], ''),
  ]
  for (const line of lines) {
    if (line !== null) log(line)
  }
}
