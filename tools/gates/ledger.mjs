/**
 * Run ledgers, result reuse, and summaries.
 *
 * The ledger is `.dsh-cowork/gates/<runId>.json`; PLAN-V0.4 §4.2 owns its
 * fields. A record run also keeps intermediate recorder inputs under
 * `.dsh-cowork/gates/<runId>/`. This module reads and writes those ledger
 * files, decides reuse from `record-lanes.mjs`, and renders the job summary; it
 * never spawns a gate or acquires a process lock.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { collectGateArtifact } from '../../scripts/review/gate-artifact.mjs'
import { buildArtifactSha256 } from '../../scripts/evidence/lane-result.mjs'
import { readJobFragments, renderGatesSummary, renderStaticSummary, renderUnitFragments, writeJobSummary } from '../../scripts/ci/job-summary.mjs'
import { isObject } from './graph-validation.mjs'
import { commandResultRow } from './host-floor.mjs'
import {
  createReuseContext,
  findReusedGate,
  repositoryFiles,
  reuseKeyOf,
  reuseVersions,
  writeReusedLane,
} from './record-lanes.mjs'

/** Ledger format version; bump on an incompatible field change. */
const FORMAT_VERSION = 1
/** Skip reason recorded when a base-required gate has no change range. */
export const BASE_EQUALS_HEAD_SKIP_REASON = 'no change scope (base equals HEAD)'
/** Ledger directory relative to the repository root. */
export const LEDGER_HOME = ['.dsh-cowork', 'gates']

export const nowIso = () => new Date().toISOString()

/**
 * Read every ledger in one directory, skipping files that are not valid JSON.
 *
 * A truncated ledger is not evidence; the run that owns it rewrites it, and a
 * later `report` must not fail because of it.
 *
 * @param {string} ledgerDir Absolute ledger directory.
 * @returns {object[]} Parsed ledgers, oldest file name first.
 */
export function readLedgers(ledgerDir) {
  let names
  try {
    names = readdirSync(ledgerDir).filter((name) => name.endsWith('.json')).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const ledgers = []
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(join(ledgerDir, name), 'utf8'))
      if (isObject(parsed)) ledgers.push(parsed)
    } catch {
      // A half-written ledger is skipped; the run that owns it rewrites it.
    }
  }
  return ledgers
}

/**
 * The artifact identity shared with `npm run dev:gate-artifact` and `change-scope`:
 * the same HEAD, base, binary diff SHA-256, and porcelain lines.
 *
 * @param {string} cwd Repository root.
 * @param {string} base Verified base ref.
 * @returns {{headSha: string, baseSha: string, diffSha256: string, porcelain: string[]}} Identity.
 */
export function collectIdentity(cwd, base) {
  const artifact = collectGateArtifact(['--base', base], cwd)
  return {
    headSha: artifact.resolved.headSha,
    baseSha: artifact.resolved.baseSha,
    diffSha256: artifact.diff.sha256,
    porcelain: artifact.porcelain,
  }
}

/**
 * Create the ledger id for one run: a sortable UTC stamp plus a short suffix.
 *
 * @param {Date} [now] Clock, for tests.
 * @returns {string} Run id.
 */
export function createRunId(now = new Date()) {
  const stamp = now.toISOString().replaceAll(':', '-').replace('.', '-')
  return `${stamp}-${randomUUID().slice(0, 8)}`
}

/**
 * Build the reuse context, or null when the run does not record reuse keys.
 *
 * Reuse is a record-mode decision: only that aggregate assembles evidence from
 * the lanes it produces, and only it may claim an unchanged channel. `pr` and
 * `heavy` still record the keys of the channels they run, so a later `record`
 * on the same HEAD reuses their passing results. A dirty tree records nothing.
 */
export function buildReuseContext(mode, selection, identity, run, graph, options) {
  const clean = identity.porcelain.length === 0
  const keysRequested = options.reuse ?? (mode === 'record' || mode === 'pr' || mode === 'heavy')
  if (!keysRequested || !clean || !selection.gates.some((gate) => gate.reuse === 'inputs')) return null
  const context = createReuseContext({
    cwd: run.cwd,
    headSha: identity.headSha,
    clean,
    artifactSha256: buildArtifactSha256(run.cwd),
    versions: options.versions ?? reuseVersions({ env: run.env }),
    ledgers: readLedgers(run.ledgerDir),
    graph,
  })
  context.fileList = repositoryFiles(run.cwd)
  return context
}

/** One fresh `pending` record per aggregate gate. */
export function initialRecords(modeGateIds) {
  return new Map(modeGateIds.map((id) => [id, {
    id,
    state: 'pending',
    exitCode: null,
    signal: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    queueMs: null,
    skipReason: null,
    reusedFrom: null,
    command: null,
    reuseKey: null,
    artifactSha256: null,
    attempts: 0,
  }]))
}

/**
 * The reuse key of one gate for this run, cached until the build artifact
 * changes. Null when the run does not reuse results.
 */
export function reuseKeyFor(ctx, gate) {
  if (ctx.reuseContext === null) return null
  const cached = ctx.reuseKeys.get(gate.id)
  if (cached !== undefined) return cached
  const artifactDependent = ctx.reuseContext.artifactDependent.has(gate.id)
  const key = reuseKeyOf({
    gate,
    cwd: ctx.cwd,
    artifactSha256: artifactDependent ? ctx.reuseContext.artifactSha256 : null,
    versions: ctx.reuseContext.versions,
    digestCache: ctx.reuseContext.digestCache,
    files: ctx.reuseContext.fileList,
  })
  ctx.reuseKeys.set(gate.id, key)
  return key
}

/**
 * Reuse one gate's result from an ancestor run, or return false and let the
 * gate run. The copied lane lands in this run's lane directory before the
 * ledger records the decision, so a lane-write failure reruns the gate.
 */
export function tryReuseGate(ctx, gate) {
  if (!ctx.reuseEnabled || ctx.reuseContext === null || gate.reuse !== 'inputs') return false
  const decision = findReusedGate({ gate, context: ctx.reuseContext, key: reuseKeyFor(ctx, gate) })
  if (!decision.reused) return false
  const finishedAt = nowIso()
  const artifactDependent = ctx.reuseContext.artifactDependent.has(gate.id)
  let lane = null
  try {
    lane = writeReusedLane({
      cwd: ctx.cwd,
      runId: ctx.runId,
      gateId: gate.id,
      reusedFrom: decision.reusedFrom,
      key: decision.key,
      lane: decision.lane,
      headSha: ctx.identity.headSha,
      diffSha256: ctx.identity.diffSha256,
    })
  } catch (error) {
    ctx.log(`WARN reuse ${gate.id} failed (${error.message}); rerunning`)
    return false
  }
  const record = ctx.records.get(gate.id)
  Object.assign(record, {
    state: 'reused',
    exitCode: 0,
    startedAt: finishedAt,
    finishedAt,
    durationMs: 0,
    queueMs: 0,
    reusedFrom: decision.reusedFrom,
    command: decision.command,
    reuseKey: decision.key.key,
    artifactSha256: artifactDependent ? ctx.reuseContext.artifactSha256 : null,
  })
  ctx.pending.splice(ctx.pending.indexOf(gate), 1)
  ctx.gateCommands.set(gate.id, { id: gate.id, ...decision.command, reusedFrom: decision.reusedFrom })
  ctx.commandResults.set(gate.id, 0)
  ctx.commandSignals.set(gate.id, null)
  writeCommandResults(ctx)
  ctx.log(`REUSE ${gate.id} (${decision.reusedFrom.runId} at ${decision.reusedFrom.headSha.slice(0, 8)})${lane === null ? '' : ` lane ${lane.gateId}`}`)
  return true
}

function exitCodeOf(result) {
  return Number.isInteger(result.code) ? result.code : 1
}

/** Record one finished gate command and its build-artifact side effects. */
export function recordGateCommand(ctx, entry, record) {
  record.exitCode = entry.result.code
  record.signal = entry.result.signal ?? null
  record.finishedAt = nowIso()
  record.durationMs = Date.now() - entry.startedAtMs
  record.command = {
    command: entry.commandLine,
    exitCode: entry.result.code,
    signal: entry.result.signal ?? null,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
  }
  ctx.gateCommands.set(entry.gate.id, {
    id: entry.gate.id,
    command: entry.commandLine,
    exitCode: entry.result.code,
    signal: entry.result.signal ?? null,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
  })
  recordBuildArtifact(ctx, entry, record)
  if (!entry.interrupted) {
    ctx.commandResults.set(entry.gate.id, exitCodeOf(entry.result))
    ctx.commandSignals.set(entry.gate.id, entry.result.signal ?? null)
    writeCommandResults(ctx)
  }
}

/**
 * After a passing `build` gate, record the new build artifact digest and re-key
 * the build itself with it, since every later lane's reuse key depends on it.
 */
function recordBuildArtifact(ctx, entry, record) {
  if (entry.result.code !== 0 || entry.gate.id !== 'build' || ctx.reuseContext === null) return
  ctx.reuseContext.artifactSha256 = buildArtifactSha256(ctx.cwd)
  ctx.reuseKeys.delete('build')
  record.reuseKey = reuseKeyFor(ctx, entry.gate)?.key ?? null
  record.artifactSha256 = ctx.reuseContext.artifactSha256
}

/** Rewrite `--commands-file` from the completed gates, in aggregate order. */
export function writeCommandResults(ctx) {
  if (ctx.commandsPath === null) return
  mkdirSync(dirname(ctx.commandsPath), { recursive: true })
  const rows = ctx.modeGateIds
    .filter((id) => ctx.commandResults.has(id))
    .map((id) => JSON.stringify(commandResultRow({
      id,
      exitCode: ctx.commandResults.get(id),
      signal: ctx.commandSignals.get(id) ?? null,
      record: ctx.records.get(id),
    })))
  writeFileSync(ctx.commandsPath, rows.length === 0 ? '' : `${rows.join('\n')}\n`)
}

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
 * @param {{title?: string, invariantDelta?: object|null, event?: string}} [options] Summary options.
 * @returns {string} Summary Markdown.
 */
export function formatJobSummary(ledger, options = {}) {
  const event = options.event ?? 'local'
  if (ledger.mode === 'static') {
    return renderStaticSummary({ ledger, invariantDelta: options.invariantDelta ?? null, event })
  }
  return renderGatesSummary({
    ledger,
    title: options.title ?? MODE_TITLES[ledger.mode] ?? `Gates (${String(ledger.mode)})`,
    event,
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
function unitSummaryForRun(ctx) {
  const fragments = readJobFragments('unit', { dir: ctx.summaryDir })
  return renderUnitFragments(fragments, {
    environment: {
      ...ctx.env,
      BASE_SHA: ctx.env.BASE_SHA ?? ctx.identity.baseSha,
      HEAD_SHA: ctx.env.HEAD_SHA ?? ctx.identity.headSha,
    },
  })
}

function formatRunSummary(ctx, ledger) {
  if (ctx.mode === 'unit') return unitSummaryForRun(ctx)
  const invariantDelta = ctx.mode === 'static' ? readInvariantDelta(ctx.ledgerDir, ctx.runId) : null
  return formatJobSummary(ledger, {
    invariantDelta,
    event: ctx.env.GITHUB_EVENT_NAME ?? 'local',
  })
}

function writeJobSummaryForRun(ctx, ledger) {
  if (ctx.mode === 'heavy' || ctx.env.DSH_JOB_SUMMARY_EXTERNAL === '1') return
  const summaryPath = ctx.env.GITHUB_STEP_SUMMARY
  if (typeof summaryPath !== 'string' || summaryPath === '') return
  try {
    writeJobSummary(formatRunSummary(ctx, ledger), { path: summaryPath })
  } catch (error) {
    ctx.log(`WARN job summary: cannot append ${summaryPath}: ${error.message}`)
  }
}

/** Build and write the run ledger, then return it with the verdict exit code. */
export function finalizeRun(ctx) {
  const ledgerGates = ctx.modeGateIds.map((id) => {
    const record = ctx.records.get(id)
    return {
      id,
      state: record.state,
      exitCode: record.exitCode,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      durationMs: record.durationMs,
      queueMs: record.queueMs,
      skipReason: record.skipReason,
      signal: record.signal ?? null,
      reusedFrom: record.reusedFrom,
      command: record.command,
      reuseKey: record.reuseKey,
      artifactSha256: record.artifactSha256,
      attempts: record.attempts,
    }
  })
  const summary = summarizeRun(ctx, ledgerGates)
  const ledger = {
    formatVersion: FORMAT_VERSION,
    runId: ctx.runId,
    mode: ctx.mode,
    argv: ctx.argv,
    failFast: ctx.failFast,
    identity: ctx.identity,
    gates: ledgerGates,
    summary,
    duplicates: duplicatesOf(ctx.ledgerDir, ctx.identity, ctx.runId, ledgerGates),
  }
  mkdirSync(ctx.ledgerDir, { recursive: true })
  const ledgerPath = join(ctx.ledgerDir, `${ctx.runId}.json`)
  writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`)
  writeJobSummaryForRun(ctx, ledger)
  return { ledger, ledgerPath, exitCode: summary.verdict === 'passed' ? 0 : 1 }
}

/**
 * Compute the run verdict and the summary the ledger records: verdict, timing,
 * queue/lock time, critical path, resource busy time, and the per-state ids.
 */
function summarizeRun(ctx, ledgerGates) {
  const byId = new Map(ctx.graph.gates.map((gate) => [gate.id, gate]))
  const verdict = runVerdict(byId, ledgerGates)
  const finishedMs = Date.now()
  const durations = new Map(ledgerGates.filter((gate) => gate.durationMs !== null).map((gate) => [gate.id, gate.durationMs]))
  const stateIds = ledgerStateIds(ledgerGates)
  return {
    verdict,
    startedAt: ctx.startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    totalMs: finishedMs - ctx.startedMs,
    queueMs: ctx.lock.queueMs,
    criticalPath: criticalPathOf(ctx.selection.gates, durations),
    resources: resourceBusyMs(ctx.graph, ctx.selection.gates, durations),
    passed: stateIds.passed,
    reused: stateIds.reused,
    failed: stateIds.failed,
    skipped: stateIds.skipped,
    notSelected: stateIds['not-selected'],
  }
}

/** The verdict: failed on a blocking failure or skip, else incomplete or passed. */
function runVerdict(byId, ledgerGates) {
  const blocking = (gate) => !byId.get(gate.id).allowFailure
  const failedBlocking = ledgerGates.filter((gate) => gate.state === 'failed' && blocking(gate))
  const skippedBlocking = ledgerGates.filter((gate) => gate.state === 'skipped' && blocking(gate)
    && gate.skipReason !== 'user skip' && gate.skipReason !== BASE_EQUALS_HEAD_SKIP_REASON)
  const userSkippedBlocking = ledgerGates.filter((gate) => gate.state === 'skipped' && blocking(gate) && gate.skipReason === 'user skip')
  if (failedBlocking.length + skippedBlocking.length > 0) return 'failed'
  return userSkippedBlocking.length > 0 ? 'incomplete' : 'passed'
}

/** The ledger gate ids grouped by terminal state, in aggregate order. */
function ledgerStateIds(ledgerGates) {
  const ids = { passed: [], reused: [], failed: [], skipped: [], 'not-selected': [] }
  for (const gate of ledgerGates) {
    if (ids[gate.state] !== undefined) ids[gate.state].push(gate.id)
  }
  return ids
}

/**
 * The dependency chain with the largest summed measured duration.
 *
 * @param {object[]} gates Selected gates.
 * @param {Map<string, number>} durations Measured gate durations.
 * @returns {string[]} Gate ids along the critical path, empty when nothing ran.
 */
function criticalPathOf(gates, durations) {
  const byId = new Map(gates.map((gate) => [gate.id, gate]))
  const memo = new Map()
  const best = (id) => {
    if (memo.has(id)) return memo.get(id)
    const upstream = [...byId.get(id).needs, ...byId.get(id).after].filter((ref) => byId.has(ref) && durations.has(ref))
    let tail = { ids: [], ms: 0 }
    for (const ref of upstream) {
      const candidate = best(ref)
      if (candidate.ms > tail.ms) tail = candidate
    }
    const path = { ids: [...tail.ids, id], ms: tail.ms + durations.get(id) }
    memo.set(id, path)
    return path
  }
  let longest = { ids: [], ms: 0 }
  for (const gate of gates) {
    const candidate = best(gate.id)
    if (candidate.ms > longest.ms) longest = candidate
  }
  return longest.ids
}

/**
 * Measured busy time per shared resource.
 *
 * @param {object} graph Gate graph.
 * @param {object[]} gates Selected gates.
 * @param {Map<string, number>} durations Measured gate durations.
 * @returns {Record<string, number>} Milliseconds per resource name.
 */
function resourceBusyMs(graph, gates, durations) {
  const busy = {}
  for (const name of Object.keys(graph.resources)) {
    busy[name] = gates
      .filter((gate) => gate.resource === name && durations.has(gate.id))
      .reduce((total, gate) => total + durations.get(gate.id), 0)
  }
  return busy
}

/**
 * Gates this run passed that an earlier run of the same identity already passed.
 *
 * Reported only; a duplicate is a signal that a run was repeated, not a failure.
 *
 * @param {string} ledgerDir Ledger directory.
 * @param {object} identity Current artifact identity.
 * @param {string} runId Current run id.
 * @param {object[]} gates Current ledger gates.
 * @returns {Array<{id: string, runId: string}>} Previously passing gates.
 */
function duplicatesOf(ledgerDir, identity, runId, gates) {
  const duplicates = []
  const seen = new Set()
  const passingIds = new Set(gates.filter((gate) => gate.state === 'passed').map((gate) => gate.id))
  for (const previous of readLedgers(ledgerDir)) {
    if (previous.runId === runId || !sameIdentity(previous, identity)) continue
    for (const gate of previous.gates ?? []) {
      if (gate.state !== 'passed' || seen.has(gate.id) || !passingIds.has(gate.id)) continue
      seen.add(gate.id)
      duplicates.push({ id: gate.id, runId: previous.runId })
    }
  }
  return duplicates
}

/** Whether a previous ledger has the same artifact identity as the current run. */
function sameIdentity(previous, identity) {
  return previous.identity?.headSha === identity.headSha && previous.identity?.diffSha256 === identity.diffSha256
}
