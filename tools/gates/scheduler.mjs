/**
 * Schedule one gate mode, record it in the run ledger, and report the verdict.
 *
 * The scheduler reads a graph (see `tools/gates/graph.mjs`), validates it before
 * the first process starts, and runs gates in declaration order subject to four
 * limits: the global `--max`, the per-resource caps in `RESOURCES`, the
 * requirement that an `exclusive` gate runs alone, and the machine-wide heavy
 * lock shared with `scripts/dev/heavy-lock.mjs`. `needs` gates must pass first
 * and propagate a skip when an upstream fails or is skipped; `after` gates only
 * order, and never propagate failure.
 *
 * Every gate runs in its own process group so fail-fast can terminate the whole
 * group, including grandchildren. Gates that hold the `host` or `live`
 * resource, or are `exclusive`, take the machine lock through
 * `scripts/dev/heavy-lock.mjs`; when the caller already inherited
 * `DSH_HEAVY_LOCK_HELD=1` the run does not take it again, and the ledger records
 * how long the lock queue cost.
 *
 * When the run environment sets `GITHUB_STEP_SUMMARY`, a finished run also
 * appends one Markdown table of its gates to that file: gate, result, duration,
 * and whether the result was reused. Without the variable no summary is written.
 *
 * The ledger is `.dsh-cowork/gates/<runId>.json`; PLAN-V0.4 §4.2 owns its
 * fields. A record run also keeps intermediate recorder inputs under
 * `.dsh-cowork/gates/<runId>/`, and the gate that declares
 * `prepare: 'record-lanes'` (the `evidence-compose` gate) makes the runner derive, from
 * the completed gate records, the build/unit/budget lanes no channel script
 * writes. This module never calls `process.exit`; `tools/gates/cli.mjs` maps the
 * verdict to an exit code.
 *
 * In `record` mode the runner also reuses a passing channel result from an
 * ancestor HEAD when its reuse key still matches (PLAN-V0.4 §7 E6): the same
 * gate id, input content digest, build artifact digest, and DSH/Node/model
 * versions. `tools/gates/record-lanes.mjs` owns the key and the candidate
 * rules; the runner owns when the decision is made, records `state: 'reused'`
 * with `reusedFrom: { runId, headSha }`, and copies the lane into the current
 * run. `test-budget` and the other `reuse: 'never'` gates always run. A clean `pr`
 * or `heavy` run records the same keys without reusing, so a later `record`
 * on that HEAD takes their passing lanes instead of running them again.
 */

import { mkdirSync, readFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join, resolve } from 'node:path'
import { collectChangeScope } from '../../scripts/review/change-scope.mjs'
import { patternMatches } from '../doc-gate-engine.mjs'
import { journeyList } from '../invariant-journeys.mjs'
import { REACH } from '../invariant-rules.mjs'
import { defaultFailFast } from './modes.mjs'
import { reuseHostFloorGates } from './host-floor.mjs'
import { budgetReportPath, deriveRecordLanes } from './record-lanes.mjs'
import { isStringArray, validateGraph } from './graph-validation.mjs'
import {
  BASE_EQUALS_HEAD_SKIP_REASON,
  LEDGER_HOME,
  buildReuseContext,
  collectIdentity,
  createRunId,
  finalizeRun,
  initialRecords,
  nowIso,
  recordGateCommand,
  reuseKeyFor,
  tryReuseGate,
  writeCommandResults,
} from './ledger.mjs'
import {
  DEFAULT_GATE_OUTPUT_LIMIT_BYTES,
  DEFAULT_LOCK_WAIT_SECONDS,
  TIMEOUT_EXIT_FALLBACK_MS,
  cancelLockAcquisition,
  flushGateOutput,
  interruptGate,
  needsMachineLock,
  requestLock,
  startGate,
  terminateGateGroup,
} from './process.mjs'


const DEFAULT_MAX_GATES = 6
/** States a gate never leaves. */
const TERMINAL = new Set(['passed', 'failed', 'skipped', 'not-selected', 'reused'])

/** States that satisfy a `needs` dependency: a reused result passed too. */
const PASSING = new Set(['passed', 'reused'])
/**
 * The default global concurrency: the smaller of the CPU count and 6, and never
 * below one.
 *
 * @returns {number} Max parallel gates.
 */
export function defaultMaxGates() {
  return Math.max(1, Math.min(cpus().length, DEFAULT_MAX_GATES))
}


/**
 * Whether `--affected` keeps one gate.
 *
 * A gate with no `reach` is static and always applies; otherwise the changed
 * paths must touch one of the gate's invariant reaches or match one of its
 * `inputs` globs.
 *
 * @param {object} gate Gate declaration.
 * @param {{reach: Set<string>, paths: string[]}} affected Affected scope.
 * @returns {boolean} True when the gate is selected.
 */
function affectedSelects(gate, affected) {
  if (gate.reach.length === 0) return true
  if (gate.reach.some((reach) => affected.reach.has(reach))) return true
  return gate.inputs.some((pattern) => affected.paths.some((path) => patternMatches(pattern, path)))
}

/**
 * Group selected gates into scheduler layers for `--dry-run`.
 *
 * @param {object[]} gates Selected gates.
 * @returns {string[][]} Gate ids by depth: a gate sits below its `needs`/`after`.
 */
function layersOf(gates) {
  const byId = new Map(gates.map((gate) => [gate.id, gate]))
  const depth = new Map()
  const depthOf = (id) => {
    if (depth.has(id)) return depth.get(id)
    const upstream = [...byId.get(id).needs, ...byId.get(id).after].filter((ref) => byId.has(ref))
    const value = upstream.length === 0 ? 0 : Math.max(...upstream.map((ref) => depthOf(ref) + 1))
    depth.set(id, value)
    return value
  }
  const layers = []
  for (const gate of gates) {
    const index = depthOf(gate.id)
    layers[index] = [...(layers[index] ?? []), gate.id]
  }
  return layers
}

/**
 * Choose the gates one mode runs.
 *
 * @param {object} graph Validated gate graph.
 * @param {string} mode Aggregate name.
 * @param {{affected?: {reach: Set<string>, paths: string[]} | null, skip?: string[]}} [options] Selection inputs.
 * @returns {{mode: string, gates: object[], notSelected: string[], skippedByUser: string[], layers: string[][]}} Selection.
 * @throws {Error} When the mode is unknown or `--skip` names a gate outside it.
 */
function validateSkipIds(skip, byId, modeGateIds, mode) {
  for (const id of skip) {
    if (!byId.has(id)) throw new Error(`--skip names unknown gate "${id}"`)
    if (!modeGateIds.includes(id)) throw new Error(`--skip names gate "${id}", which mode "${mode}" does not run`)
  }
}

function selectionBucket(id, { skipSet, affected, byId }) {
  if (skipSet.has(id)) return 'skippedByUser'
  if (affected !== null && !affectedSelects(byId.get(id), affected)) return 'notSelected'
  return 'selected'
}

export function selectGates(graph, mode, options = {}) {
  const modeGateIds = graph.modes[mode]
  if (!Array.isArray(modeGateIds)) throw new Error(`unknown gate mode "${mode}"`)
  const byId = new Map(graph.gates.map((gate) => [gate.id, gate]))
  const skip = options.skip ?? []
  validateSkipIds(skip, byId, modeGateIds, mode)
  const conditions = { skipSet: new Set(skip), affected: options.affected ?? null, byId }
  const buckets = { selected: [], notSelected: [], skippedByUser: [] }
  for (const id of modeGateIds) buckets[selectionBucket(id, conditions)].push(id)
  const selected = buckets.selected.map((id) => byId.get(id))
  return { mode, gates: selected, notSelected: buckets.notSelected, skippedByUser: buckets.skippedByUser, layers: layersOf(selected) }
}

/**
 * Read one repository JSON file, naming the path in the error.
 *
 * @param {string} cwd Repository root.
 * @param {string} rel Repo-relative path.
 * @returns {any} Parsed JSON.
 */
function readJson(cwd, rel) {
  try {
    return JSON.parse(readFileSync(join(cwd, rel), 'utf8'))
  } catch (error) {
    throw new Error(`cannot read ${rel}: ${error.message}`)
  }
}

/**
 * Derive the affected scope from changed paths (PLAN-V0.4 §4.6).
 *
 * Reuses the journey catalog shape owned by `tools/invariant-journeys.mjs` and
 * the reach values owned by `tools/invariant-rules.mjs`; it adds no rules of its
 * own beyond joining them through the changed paths.
 *
 * @param {{cwd?: string, paths: string[]}} options Changed paths and repository root.
 * @returns {{paths: string[], journeys: string[], reach: Set<string>}} Affected scope.
 */
function readReachByInvariant(cwd) {
  const catalog = readJson(cwd, 'tests/acceptance/invariants.json')
  const invariants = Array.isArray(catalog?.invariants) ? catalog.invariants : []
  return new Map(invariants.map((invariant) => [invariant.id, invariant.reach ?? []]))
}

function journeyTouches(journey, paths) {
  if (!isStringArray(journey.paths)) return false
  return journey.paths.some((pattern) => paths.some((path) => patternMatches(pattern, path)))
}

function addJourneyReach(reach, journey, reachByInvariant) {
  for (const id of journey.invariants ?? []) {
    for (const value of reachByInvariant.get(id) ?? []) reach.add(value)
  }
}

export function affectedFromPaths({ cwd = process.cwd(), paths }) {
  const journeys = journeyList(readJson(cwd, 'tests/acceptance/journeys.json'))
  const reachByInvariant = readReachByInvariant(cwd)
  const matched = []
  const reach = new Set()
  for (const journey of journeys) {
    if (!journeyTouches(journey, paths)) continue
    matched.push(journey.id)
    addJourneyReach(reach, journey, reachByInvariant)
  }
  return { paths: [...paths], journeys: matched, reach }
}

/**
 * Derive the affected scope from the committed, staged, unstaged, and untracked
 * paths between `base` and HEAD.
 *
 * @param {{cwd?: string, base?: string}} [options] Repository root and verified base ref.
 * @returns {{paths: string[], journeys: string[], reach: Set<string>}} Affected scope.
 */
export function affectedFromChange({ cwd = process.cwd(), base = 'HEAD' } = {}) {
  const scope = collectChangeScope(['--base', base], cwd)
  const paths = [...new Set(Object.values(scope.paths).flat())].sort()
  return affectedFromPaths({ cwd, paths })
}

/**
 * The scheduler's progress invariant: a round with pending gates but nothing
 * running and no lock acquisition in flight can never finish.
 *
 * Exported so the guard test can prove the assertion rejects that round; the
 * scheduler calls it on every pass, and a validated acyclic graph never trips it.
 *
 * @param {{pendingCount: number, runningCount: number, acquiring: boolean}} round Scheduler round.
 * @returns {void}
 * @throws {Error} When the round cannot make progress.
 */
export function assertSchedulingProgress(round) {
  if (round.pendingCount > 0 && round.runningCount === 0 && !round.acquiring) {
    throw new Error(`gate scheduler cannot make progress: ${String(round.pendingCount)} gate(s) pending, nothing running`)
  }
}

/**
 * Schedule and run one mode.
 *
 * @param {object} options Run options.
 * @param {object} options.graph Gate graph.
 * @param {string} options.mode Aggregate name.
 * @param {string} [options.cwd] Repository root.
 * @param {string} [options.base] Verified base ref (default `HEAD`).
 * @param {number} [options.max] Global concurrency (default `min(cpu, 6)`).
 * @param {boolean} [options.failFast] Stop after the first blocking failure.
 * @param {{reach: Set<string>, paths: string[]} | null} [options.affected] Affected scope.
 * @param {string[]} [options.skip] Gate ids the user skipped.
 * @param {string[]} [options.argv] Invocation recorded in the ledger.
 * @param {string} [options.runId] Run id (default: generated).
 * @param {object} [options.env] Environment for gate processes; its
 *   `GITHUB_STEP_SUMMARY` selects the file that receives the gate summary table
 *   (default: `process.env`).
 * @param {string} [options.ledgerDir] Ledger directory (default: `<cwd>/.dsh-cowork/gates`).
 * @param {number} [options.lockWaitSeconds] Lock wait bound.
 * @param {number} [options.timeoutKillGraceMs] Time between SIGTERM and SIGKILL for a timed-out or interrupted gate.
 * @param {number} [options.timeoutExitFallbackMs] Bound on draining pipes of a terminating gate after escalation.
 * @param {number} [options.gateOutputLimitBytes] Memory cap before a gate's output spills to a log file.
 * @param {string|null} [options.commandsFile] JSONL file receiving `{name, exitCode}`
 *   rows in aggregate order after each run (the heavy workflow's publisher input).
 * @param {boolean} [options.reuse] Reuse passing channel results; defaults to on
 *   for `record` and off for every other aggregate. A clean `pr`/`heavy` run
 *   still records reuse keys unless reuse is explicitly disabled, so its
 *   passing lanes can serve a later `record` on the same HEAD.
 * @param {{nodeVersion: string, dshVersion: string|null, modelVersion: string|null}} [options.versions]
 *   Toolchain versions for the reuse key; defaults to `process.version`,
 *   `dsh --version`, and the live model environment.
 * @param {(line: string) => void} [options.log] Progress sink.
 * @returns {Promise<{ledger: object, ledgerPath: string, exitCode: number}>} Ledger and verdict.
 */
export async function runGates(options) {
  const ctx = prepareRun(options)
  await runGateLoop(ctx)
  return finalizeRun(ctx)
}

/**
 * Parse and validate the run options, select the gates, and build the mutable
 * scheduler context the loop mutates.
 *
 * @param {object} options Run options (see `runGates`).
 * @returns {object} The scheduler context.
 */
function prepareRun(options) {
  const graph = options.graph
  validateGraph(graph)
  const mode = options.mode
  const modeGateIds = graph.modes[mode]
  if (!Array.isArray(modeGateIds)) throw new Error(`unknown gate mode "${mode}"`)
  const run = resolveRunOptions(options, mode)
  const selection = selectGates(graph, mode, { affected: options.affected ?? null, skip: options.skip ?? [] })
  const identity = collectIdentity(run.cwd, run.base)
  const startedMs = Date.now()
  const reuseContext = buildReuseContext(mode, selection, identity, run, graph, options)
  const ctx = {
    ...run,
    graph, mode, modeGateIds, selection, identity, startedMs,
    summaryDir: typeof run.env.DSH_SUMMARY_DIR === 'string' && run.env.DSH_SUMMARY_DIR !== ''
      ? run.env.DSH_SUMMARY_DIR
      : join(run.ledgerDir, run.runId, 'summary'),
    startedAt: new Date(startedMs).toISOString(),
    reuseContext,
    reuseKeys: new Map(),
    selectedIds: new Set(selection.gates.map((gate) => gate.id)),
    skippedByUser: new Set(selection.skippedByUser),
    records: initialRecords(modeGateIds),
    readyAt: new Map(),
    gateCommands: new Map(),
    prepared: new Set(),
    pending: [...selection.gates],
    running: new Map(),
    terminations: new Set(),
    // An inherited lock means an outer heavy command already owns the machine;
    // taking it again would deadlock, so gates run directly and inherit the flag.
    lock: { held: run.env.DSH_HEAVY_LOCK_HELD === '1', acquiring: null, abort: null, release: null, error: null, queueMs: 0 },
    stopReason: null,
    commandResults: new Map(),
    commandSignals: new Map(),
    commandsPath: options.commandsFile == null ? null : resolve(run.cwd, options.commandsFile),
  }
  if (mode === 'record') mkdirSync(join(run.ledgerDir, run.runId), { recursive: true })
  if (ctx.commandsPath !== null) writeCommandResults(ctx)
  markInitialStates(ctx, selection, run)
  return ctx
}

/** Resolve the optional cleanup grace override and pipe-drain fallback bound. */
function resolveGraceOptions(options) {
  const timeoutKillGraceMs = options.timeoutKillGraceMs ?? null
  if (timeoutKillGraceMs !== null && (!Number.isSafeInteger(timeoutKillGraceMs) || timeoutKillGraceMs <= 0)) {
    throw new Error(`timeoutKillGraceMs must be a positive integer, got ${String(timeoutKillGraceMs)}`)
  }
  const timeoutExitFallbackMs = options.timeoutExitFallbackMs ?? TIMEOUT_EXIT_FALLBACK_MS
  if (!Number.isSafeInteger(timeoutExitFallbackMs) || timeoutExitFallbackMs <= 0) {
    throw new Error(`timeoutExitFallbackMs must be a positive integer, got ${String(timeoutExitFallbackMs)}`)
  }
  return { timeoutKillGraceMs, timeoutExitFallbackMs }
}

/** Resolve the run's scalar options, applying defaults and validating `max`. */
function resolveRunOptions(options, mode) {
  const schedule = resolveSchedulerOptions(options, mode)
  return {
    ...schedule,
    env: options.env ?? process.env,
    log: options.log ?? (() => {}),
    gateOutputLimitBytes: options.gateOutputLimitBytes ?? DEFAULT_GATE_OUTPUT_LIMIT_BYTES,
    runId: options.runId ?? createRunId(),
    ledgerDir: options.ledgerDir ?? join(schedule.cwd, ...LEDGER_HOME),
    lockWaitSeconds: options.lockWaitSeconds ?? DEFAULT_LOCK_WAIT_SECONDS,
    ...resolveGraceOptions(options),
    argv: options.argv ?? [],
  }
}

/** The schedule-scoped scalars: max, cwd, base, fail-fast, and reuse. */
function resolveSchedulerOptions(options, mode) {
  const max = options.max ?? defaultMaxGates()
  if (!Number.isSafeInteger(max) || max < 1) throw new Error(`--max must be a positive integer, got ${String(max)}`)
  return {
    max,
    cwd: options.cwd ?? process.cwd(),
    base: options.base ?? 'HEAD',
    failFast: options.failFast ?? defaultFailFast(mode),
    reuseEnabled: options.reuse ?? mode === 'record',
  }
}

/** Mark user-skipped, not-selected, and base-less gates terminal before the loop starts. */
function markInitialStates(ctx, selection, run) {
  for (const id of selection.notSelected) ctx.records.get(id).state = 'not-selected'
  for (const id of ctx.skippedByUser) {
    Object.assign(ctx.records.get(id), { state: 'skipped', skipReason: 'user skip', finishedAt: nowIso() })
    run.log(`SKIP ${id} (user skip)`)
  }
  if (ctx.identity.baseSha !== ctx.identity.headSha) return
  for (const gate of [...ctx.pending]) {
    if (gate.base !== 'required') continue
    Object.assign(ctx.records.get(gate.id), {
      state: 'skipped',
      skipReason: BASE_EQUALS_HEAD_SKIP_REASON,
      finishedAt: nowIso(),
    })
    ctx.pending.splice(ctx.pending.indexOf(gate), 1)
    run.log(`SKIP ${gate.id} (${BASE_EQUALS_HEAD_SKIP_REASON})`)
  }
}

/**
 * Run the scheduler loop until every selected gate is terminal, then release
 * the machine lock.
 *
 * @param {object} ctx Scheduler context from `prepareRun`.
 * @returns {Promise<void>}
 */
async function runGateLoop(ctx) {
  const uninstallSignals = installRunnerSignals(ctx)
  try {
    while (ctx.pending.length > 0 || ctx.running.size > 0) {
      collectCompleted(ctx)
      settleBlocked(ctx)
      prepareReadyGates(ctx)
      markReady(ctx)
      reuseHostFloorGates(ctx, {
        ready: (gate) => needsSatisfied(ctx, gate) && afterSettled(ctx, gate),
        participates: (id) => participates(ctx, id),
        now: nowIso,
        flushCommands: writeCommandResults,
      })
      reuseReadyGates(ctx)
      startReadyGates(ctx)
      assertSchedulingProgress({ pendingCount: ctx.pending.length, runningCount: ctx.running.size, acquiring: ctx.lock.acquiring !== null })
      await nextSettle(ctx)
    }
  } finally {
    try {
      await Promise.allSettled([...ctx.terminations])
      if (ctx.lock.release !== null) await ctx.lock.release()
    } finally {
      uninstallSignals()
    }
  }
}

/** Install the runner's SIGINT/SIGTERM handling for one run. */
function installRunnerSignals(ctx) {
  let received = false
  let repeatedLogged = false
  const onSignal = (signal) => {
    if (received) {
      if (!repeatedLogged) {
        repeatedLogged = true
        ctx.log(`SIGNAL ${signal}: cleanup already in progress`)
      }
      return
    }
    received = true
    ctx.stopReason = 'signal'
    ctx.log(`SIGNAL ${signal}: terminating running gates`)
    cancelLockAcquisition(ctx)
    interruptRunningGates(ctx)
  }
  const signals = ['SIGINT', 'SIGTERM']
  for (const signal of signals) process.on(signal, onSignal)
  return () => {
    for (const signal of signals) process.off(signal, onSignal)
  }
}

/** Terminate every running gate group and mark its gate interrupted. */
function interruptRunningGates(ctx) {
  for (const entry of ctx.running.values()) interruptGate(ctx, entry)
}

/** Complete every running entry whose process already settled. */
function collectCompleted(ctx) {
  for (const entry of [...ctx.running.values()]) {
    if (entry.result !== undefined) completeGate(ctx, entry)
  }
}

/** Settle pending gates that can never run: stop, a needs blocker, or a lock failure. */
function settleBlocked(ctx) {
  for (const gate of [...ctx.pending]) {
    if (ctx.stopReason !== null) {
      settle(ctx, gate, 'skipped', ctx.stopReason)
      continue
    }
    const blocker = needsBlocker(ctx, gate)
    if (blocker !== null) settle(ctx, gate, 'skipped', `needs ${blocker.id} ${blocker.state}`)
    else if (ctx.lock.error !== null && needsMachineLock(gate)) settle(ctx, gate, 'failed', `machine lock unavailable: ${ctx.lock.error}`)
  }
}

/** Run each ready gate's in-process preparation once. */
function prepareReadyGates(ctx) {
  for (const gate of [...ctx.pending]) {
    if (gate.prepare == null || ctx.prepared.has(gate.id) || !needsSatisfied(ctx, gate) || !afterSettled(ctx, gate)) continue
    ctx.prepared.add(gate.id)
    try {
      const preparedLanes = deriveRecordLanes({ cwd: ctx.cwd, runId: ctx.runId, commands: ctx.gateCommands, budgetReport: budgetReportPath(ctx.runId) })
      ctx.log(`PREPARED ${gate.id} (${gate.prepare}: ${String(preparedLanes.lanes.length)} lanes)`)
    } catch (error) {
      settle(ctx, gate, 'failed', `prepare ${gate.prepare}: ${error.message}`)
    }
  }
}

/** Record the moment each ready gate first became startable, for queue time. */
function markReady(ctx) {
  for (const gate of ctx.pending) {
    if (!ctx.readyAt.has(gate.id) && needsSatisfied(ctx, gate) && afterSettled(ctx, gate)) ctx.readyAt.set(gate.id, Date.now())
  }
}

/** Reuse a passing ancestor result for each ready reusable gate, before capping. */
function reuseReadyGates(ctx) {
  if (ctx.reuseContext === null) return
  for (const gate of [...ctx.pending]) {
    if (ctx.stopReason !== null) continue
    if (!needsSatisfied(ctx, gate) || !afterSettled(ctx, gate)) continue
    tryReuseGate(ctx, gate)
  }
}

/** Start every startable gate up to the concurrency and resource caps. */
function startReadyGate(ctx, gate) {
  const record = ctx.records.get(gate.id)
  record.startedAt ??= nowIso()
  startGate(ctx, gate, () => {
    if (ctx.reuseContext === null || gate.reuse !== 'inputs') return
    record.reuseKey = reuseKeyFor(ctx, gate)?.key ?? null
    record.artifactSha256 = ctx.reuseContext.artifactDependent.has(gate.id) ? ctx.reuseContext.artifactSha256 : null
  })
}

function startReadyGates(ctx) {
  for (const gate of [...ctx.pending]) {
    if (ctx.running.size >= ctx.max) return
    const barrier = gateStartBarrier(ctx, gate)
    if (barrier === 'lock') {
      requestLock(ctx)
      continue
    }
    if (barrier === null) startReadyGate(ctx, gate)
  }
}

/** Why a ready gate cannot start yet, or null when it can start now. */
function gateStartBarrier(ctx, gate) {
  if (!needsSatisfied(ctx, gate) || !afterSettled(ctx, gate)) return 'not-ready'
  if (gate.exclusive && ctx.running.size > 0) return 'exclusive-waits'
  if (hasRunningExclusive(ctx)) return 'exclusive-running'
  if (!resourceFree(ctx, gate)) return 'resource-busy'
  if (needsMachineLock(gate) && !ctx.lock.held) return 'lock'
  return null
}

/** Wait for the first settled child or lock acquisition, if any is in flight. */
function nextSettle(ctx) {
  const waits = [...ctx.running.values()].map((entry) => entry.settled)
  if (ctx.lock.acquiring !== null) waits.push(ctx.lock.acquiring)
  return waits.length > 0 ? Promise.race(waits) : Promise.resolve()
}

/** Whether a gate's `needs` are all satisfied (a reused upstream passed too). */
function needsSatisfied(ctx, gate) {
  return gate.needs.every((id) => !participates(ctx, id) || PASSING.has(ctx.records.get(id).state))
}

/** The first unsatisfied `needs` upstream that is terminal, or null. */
function needsBlocker(ctx, gate) {
  for (const id of gate.needs) {
    if (!participates(ctx, id)) continue
    const upstream = ctx.records.get(id)
    if (PASSING.has(upstream.state)) continue
    return TERMINAL.has(upstream.state) ? upstream : null
  }
  return null
}

/** Whether a gate's `after` gates are all settled. */
function afterSettled(ctx, gate) {
  return gate.after.every((id) => !participates(ctx, id) || TERMINAL.has(ctx.records.get(id).state))
}

/** Whether a gate's shared resource still has a free slot. */
function resourceFree(ctx, gate) {
  if (gate.resource === null) return true
  let used = 0
  for (const entry of ctx.running.values()) if (entry.gate.resource === gate.resource) used += 1
  return used < ctx.graph.resources[gate.resource]
}

/** Whether an exclusive gate is currently running. */
function hasRunningExclusive(ctx) {
  return [...ctx.running.values()].some((entry) => entry.gate.exclusive)
}

/** Whether a gate id participates in this run (selected or user-skipped). */
function participates(ctx, id) {
  return ctx.selectedIds.has(id) || ctx.skippedByUser.has(id)
}

/** Settle a pending gate into a terminal skipped/failed state. */
function settle(ctx, gate, state, reason) {
  Object.assign(ctx.records.get(gate.id), { state, skipReason: reason, finishedAt: nowIso() })
  ctx.pending.splice(ctx.pending.indexOf(gate), 1)
  ctx.log(`${state === 'skipped' ? 'SKIP' : 'FAIL'} ${gate.id} (${reason})`)
}

/**
 * Finish one settled gate: record its command, handle reuse re-keying, retries,
 * and fail-fast, then update the record and possibly the pending list.
 */
function skipInterruptedGate(ctx, entry, record) {
  const reason = ctx.stopReason ?? 'fail-fast'
  record.state = 'skipped'
  record.skipReason = reason
  flushGateOutput(ctx, entry, `FAIL ${entry.gate.id} ${String(record.durationMs)}ms (interrupted)`, true)
  ctx.log(`SKIP ${entry.gate.id} (${reason})`)
}

function retryGate(ctx, entry, record) {
  flushGateOutput(ctx, entry, `FAIL ${entry.gate.id} ${String(record.durationMs)}ms (${failureDetail(entry.result)}, retrying)`, true)
  Object.assign(record, { startedAt: null, finishedAt: null, durationMs: null, exitCode: null, signal: null })
  ctx.pending.push(entry.gate)
  ctx.log(`RETRY ${entry.gate.id} (attempt ${String(record.attempts)})`)
}

function failGate(ctx, entry, record, detail = failureDetail(entry.result), reason = entry.result.error) {
  record.state = 'failed'
  if (reason !== undefined) record.skipReason = reason
  flushGateOutput(ctx, entry, `FAIL ${entry.gate.id} ${String(record.durationMs)}ms (${detail})`, true)
  if (!entry.gate.allowFailure && ctx.failFast) {
    ctx.stopReason = 'fail-fast'
    interruptRunningGates(ctx)
    if (!entry.terminationStarted) terminateGateGroup(ctx, entry)
  }
}

function completeGate(ctx, entry) {
  if (entry.timeoutHandle !== undefined) clearTimeout(entry.timeoutHandle)
  if (entry.terminationFallbackHandle !== undefined) clearTimeout(entry.terminationFallbackHandle)
  ctx.running.delete(entry.gate.id)
  const record = ctx.records.get(entry.gate.id)
  recordGateCommand(ctx, entry, record)
  if (entry.timedOut) {
    failGate(ctx, entry, record, timeoutDetail(entry), `timeout after ${String(entry.gate.timeoutMs)}ms`)
    return
  }
  if (entry.interrupted) {
    skipInterruptedGate(ctx, entry, record)
    return
  }
  if (entry.result.code === 0) {
    record.state = 'passed'
    flushGateOutput(ctx, entry, `PASS ${entry.gate.id} ${String(record.durationMs)}ms`, false)
    return
  }
  if (record.attempts <= entry.gate.retries) {
    retryGate(ctx, entry, record)
    return
  }
  failGate(ctx, entry, record)
}

function failureDetail(result) {
  if (result.error !== undefined) return result.error
  if (result.signal !== null && result.signal !== undefined) return `signal ${result.signal}`
  return `exit=${String(result.code)}`
}

function timeoutDetail(entry) {
  const signal = entry.result?.signal
  const ended = signal !== null && signal !== undefined
    ? `signal ${String(signal)}`
    : `exit ${String(entry.result?.code)}`
  return `timeout after ${String(entry.gate.timeoutMs)}ms; ${ended}`
}
