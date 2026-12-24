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
 * group, including grandchildren. Gates that hold the `host` resource or are
 * `exclusive` take the machine lock through `scripts/dev/heavy-lock.mjs`; when
 * the caller already inherited `DSH_HEAVY_LOCK_HELD=1` the run does not take it
 * again, and the ledger records how long the lock queue cost.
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

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectChangeScope } from '../../scripts/review/change-scope.mjs'
import { collectGateArtifact } from '../../scripts/review/gate-artifact.mjs'
import { buildArtifactSha256 } from '../../scripts/evidence/lane-result.mjs'
import { CLEANUP_FORCE_EXIT_MS, SHUTDOWN_TIMEOUT_MS } from '../../scripts/evidence/dsh-host-session.mjs'
import { patternMatches } from '../doc-gate-engine.mjs'
import { journeyList } from '../invariant-journeys.mjs'
import { REACH } from '../invariant-rules.mjs'
import { defaultFailFast } from './modes.mjs'
import { commandResultRow, reuseHostFloorGates } from './host-floor.mjs'
import { readJobFragments, renderGatesSummary, renderStaticSummary, renderUnitFragments, writeJobSummary } from '../../scripts/ci/job-summary.mjs'
import {
  budgetReportPath,
  createReuseContext,
  deriveRecordLanes,
  findReusedGate,
  repositoryFiles,
  reuseKeyOf,
  reuseVersions,
  writeReusedLane,
} from './record-lanes.mjs'
import { isObject, isStringArray, validateGraph } from './graph-validation.mjs'
import { processGroupAlive, terminateProcessGroup } from './gate-process.mjs'

export { validateGraph }

/** Ledger format version; bump on an incompatible field change. */
const FORMAT_VERSION = 1
const DEFAULT_MAX_GATES = 6
const DEFAULT_LOCK_WAIT_SECONDS = 3600
/** Grace between SIGTERM and SIGKILL for a cancelled lock waiter. */
export const LOCK_CANCEL_GRACE_MS = 2_000
/**
 * Time a terminating gate gets for its own cleanup before the group SIGKILL.
 *
 * Both timeout and fail-fast share this cleanup grace. Detached host processes
 * receive their signal only through the gate script's `installSignalCleanup`,
 * which can spend `SHUTDOWN_TIMEOUT_MS` per `stopChild` grace and
 * `CLEANUP_FORCE_EXIT_MS` on its hard exit. The grace must cover that whole
 * chain plus a margin for browser close and event-loop work, or the runner
 * SIGKILLs the script before it can clean up the host groups.
 */
export const CLEANUP_KILL_GRACE_MS = SHUTDOWN_TIMEOUT_MS + CLEANUP_FORCE_EXIT_MS + 5_000
/** Bound for a terminating gate's still-open output pipes after escalation. */
export const TIMEOUT_EXIT_FALLBACK_MS = 2_000
/** Per-gate memory cap before child output spills to a run log file. */
const DEFAULT_GATE_OUTPUT_LIMIT_BYTES = 1024 * 1024
/** States a gate never leaves. */
const TERMINAL = new Set(['passed', 'failed', 'skipped', 'not-selected', 'reused'])

/** States that satisfy a `needs` dependency: a reused result passed too. */
const PASSING = new Set(['passed', 'reused'])
/** Skip reason recorded when a base-required gate has no change range. */
export const BASE_EQUALS_HEAD_SKIP_REASON = 'no change scope (base equals HEAD)'
const LEDGER_HOME = ['.dsh-cowork', 'gates']
const LOCK_SCRIPT = fileURLToPath(new URL('../../scripts/dev/heavy-lock.mjs', import.meta.url))
/**
 * The idle child the heavy-lock wrapper holds for the run: it prints one line
 * when the lock is acquired and exits when the runner closes its stdin, which
 * releases the lock even if this process dies.
 */
const LOCK_HOLD_SCRIPT = "process.stdout.write('LOCKED\\n');process.stdin.resume();process.stdin.on('end',() => process.exit(0))"

const nowIso = () => new Date().toISOString()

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
export function selectGates(graph, mode, options = {}) {
  const modeGateIds = graph.modes[mode]
  if (!Array.isArray(modeGateIds)) throw new Error(`unknown gate mode "${mode}"`)
  const byId = new Map(graph.gates.map((gate) => [gate.id, gate]))
  const skip = options.skip ?? []
  for (const id of skip) {
    if (!byId.has(id)) throw new Error(`--skip names unknown gate "${id}"`)
    if (!modeGateIds.includes(id)) throw new Error(`--skip names gate "${id}", which mode "${mode}" does not run`)
  }
  const skipSet = new Set(skip)
  const affected = options.affected ?? null
  const selected = []
  const notSelected = []
  const skippedByUser = []
  for (const id of modeGateIds) {
    if (skipSet.has(id)) skippedByUser.push(id)
    else if (affected !== null && !affectedSelects(byId.get(id), affected)) notSelected.push(id)
    else selected.push(byId.get(id))
  }
  return { mode, gates: selected, notSelected, skippedByUser, layers: layersOf(selected) }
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
export function affectedFromPaths({ cwd = process.cwd(), paths }) {
  const journeys = journeyList(readJson(cwd, 'tests/acceptance/journeys.json'))
  const catalog = readJson(cwd, 'tests/acceptance/invariants.json')
  const invariants = Array.isArray(catalog?.invariants) ? catalog.invariants : []
  const reachByInvariant = new Map(invariants.map((invariant) => [invariant.id, invariant.reach ?? []]))
  const matched = []
  const reach = new Set()
  for (const journey of journeys) {
    if (!isStringArray(journey.paths)) continue
    if (!journey.paths.some((pattern) => paths.some((path) => patternMatches(pattern, path)))) continue
    matched.push(journey.id)
    for (const id of journey.invariants ?? []) {
      for (const value of reachByInvariant.get(id) ?? []) reach.add(value)
    }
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
function collectIdentity(cwd, base) {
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
 * Whether a gate must hold the machine-wide heavy lock.
 *
 * The `host` resource and every `exclusive` gate take it; a `test-e2e-live` gate's own
 * command already wraps `scripts/dev/heavy-lock.mjs`.
 *
 * @param {object} gate Gate declaration.
 * @returns {boolean} True when the runner takes the lock for this gate.
 */
function needsMachineLock(gate) {
  return gate.resource === 'host' || gate.exclusive
}

/**
 * Take the machine-wide heavy lock through `scripts/dev/heavy-lock.mjs` and keep
 * it until the returned release is called.
 *
 * @param {{cwd: string, env: object, waitSeconds: number, signal?: AbortSignal}} options Lock options.
 * @returns {Promise<{queueMs: number, release: () => Promise<void>}>} Held lock and its queue time.
 */
function acquireMachineLock({ cwd, env, waitSeconds, signal }) {
  const lockEnv = { ...env }
  delete lockEnv.DSH_HEAVY_LOCK_HELD
  return new Promise((resolveLock, rejectLock) => {
    const queuedAt = Date.now()
    const child = spawn(process.execPath, [LOCK_SCRIPT, '--wait', String(waitSeconds), '--', process.execPath, '-e', LOCK_HOLD_SCRIPT], {
      cwd,
      env: lockEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = ''
    let stderr = ''
    let settled = false
    let cancelled = false
    let killTimer
    const cleanupListeners = () => {
      if (killTimer !== undefined) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
    }
    const failLock = (error) => {
      if (settled) return
      settled = true
      cleanupListeners()
      rejectLock(error)
    }
    const onAbort = () => {
      if (settled || cancelled) return
      cancelled = true
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, LOCK_CANCEL_GRACE_MS)
    }
    child.stdout.on('data', (chunk) => {
      output += chunk.toString()
      if (!output.includes('LOCKED\n')) return
      // A holder that announces LOCKED after cancellation still owns the lock
      // until its stdin closes; release it and never report acquisition.
      if (cancelled) {
        child.stdin.end()
        return
      }
      if (settled) return
      settled = true
      cleanupListeners()
      resolveLock({
        queueMs: Date.now() - queuedAt,
        release: async () => {
          child.stdin.end()
          if (child.exitCode === null && child.signalCode === null) {
            await new Promise((resolveExit) => child.once('exit', resolveExit))
          }
        },
      })
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => failLock(error))
    child.once('exit', (code) => {
      if (cancelled) failLock(new Error('machine lock acquisition cancelled'))
      else failLock(new Error(stderr.trim() || `heavy-lock exited with ${String(code)}`))
    })
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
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

/** Resolve the cleanup grace and pipe-drain fallback bounds. */
function resolveGraceOptions(options) {
  const timeoutKillGraceMs = options.timeoutKillGraceMs ?? CLEANUP_KILL_GRACE_MS
  if (!Number.isSafeInteger(timeoutKillGraceMs) || timeoutKillGraceMs <= 0) {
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

/**
 * Build the reuse context, or null when the run does not record reuse keys.
 *
 * Reuse is a record-mode decision: only that aggregate assembles evidence from
 * the lanes it produces, and only it may claim an unchanged channel. `pr` and
 * `heavy` still record the keys of the channels they run, so a later `record`
 * on the same HEAD reuses their passing results. A dirty tree records nothing.
 */
function buildReuseContext(mode, selection, identity, run, graph, options) {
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
function initialRecords(modeGateIds) {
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

/** Abort a lock waiter so its child exits and nextSettle wakes. */
function cancelLockAcquisition(ctx) {
  if (ctx.lock.acquiring !== null && ctx.lock.abort !== null) ctx.lock.abort.abort()
}

/** Track one background termination promise until it settles before lock release. */
function trackTermination(ctx, promise) {
  const tracked = promise.catch(() => {}).finally(() => ctx.terminations.delete(tracked))
  ctx.terminations.add(tracked)
}

/** Terminate every running gate group and mark its gate interrupted. */
function interruptRunningGates(ctx) {
  for (const entry of ctx.running.values()) interruptGate(ctx, entry)
}

/** Immediately stop one gate's process group for fail-fast or a runner signal. */
function interruptGate(ctx, entry) {
  if (entry.result !== undefined || entry.timedOut || entry.interrupted) return
  entry.interrupted = true
  beginTermination(ctx, entry)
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
function startReadyGates(ctx) {
  for (const gate of [...ctx.pending]) {
    if (ctx.running.size >= ctx.max) break
    const barrier = gateStartBarrier(ctx, gate)
    if (barrier === 'lock') {
      requestLock(ctx)
      continue
    }
    if (barrier !== null) continue
    startGate(ctx, gate)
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

/** Take the machine lock once, if it is needed and not already held. */
function requestLock(ctx) {
  if (ctx.lock.held || ctx.lock.acquiring !== null || ctx.lock.error !== null) return
  const controller = new AbortController()
  ctx.lock.abort = controller
  ctx.lock.acquiring = acquireMachineLock({
    cwd: ctx.cwd,
    env: ctx.env,
    waitSeconds: ctx.lockWaitSeconds,
    signal: controller.signal,
  }).then(
    (held) => {
      ctx.lock.held = true
      ctx.lock.release = held.release
      ctx.lock.queueMs += held.queueMs
      ctx.lock.acquiring = null
      ctx.lock.abort = null
      ctx.log(`LOCK acquired after ${String(held.queueMs)}ms`)
    },
    (error) => {
      ctx.lock.error = error.message
      ctx.lock.acquiring = null
      ctx.lock.abort = null
    },
  ).then(() => undefined)
}

/**
 * The reuse key of one gate for this run, cached until the build artifact
 * changes. Null when the run does not reuse results.
 */
function reuseKeyFor(ctx, gate) {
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
function tryReuseGate(ctx, gate) {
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

/**
 * Buffer one gate attempt's stdout/stderr, spilling to a log file past the cap.
 * The first limit bytes stay in memory for the printed block; every byte also
 * lands in the log file once the cap is crossed.
 */
function createGateCapture(limitBytes, logPath) {
  const chunks = []
  let previewBytes = 0
  let totalBytes = 0
  let initialized = false
  const append = (chunk) => {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    if (!initialized) {
      mkdirSync(dirname(logPath), { recursive: true })
      initialized = true
    }
    totalBytes += buffer.length
    appendFileSync(logPath, buffer)
    if (previewBytes >= limitBytes) return
    const remaining = limitBytes - previewBytes
    if (buffer.length <= remaining) {
      chunks.push(buffer)
      previewBytes += buffer.length
      return
    }
    chunks.push(buffer.subarray(0, remaining))
    previewBytes += remaining
  }
  return {
    append,
    finish: () => ({
      text: Buffer.concat(chunks).toString('utf8'),
      totalBytes,
      spilled: totalBytes > previewBytes,
    }),
  }
}

function displayLogPath(ctx, logPath) {
  const rel = relative(ctx.cwd, logPath)
  return rel.startsWith('..') ? logPath : rel
}

function splitOutputLines(text) {
  if (text === '') return []
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  return body.split(/\r?\n/u)
}

/** Print one complete gate block, grouped in Actions and expanded on failure. */
function flushGateOutput(ctx, entry, footer, failed) {
  const { text, totalBytes, spilled } = entry.capture.finish()
  const actions = ctx.env.GITHUB_ACTIONS === 'true'
  const lines = []
  if (actions) lines.push(`::group::${entry.gate.id}`)
  else lines.push(`START ${entry.gate.id}`)
  lines.push(...splitOutputLines(text))
  if (spilled) {
    lines.push(`[output truncated after ${String(ctx.gateOutputLimitBytes)} of ${String(totalBytes)} bytes; full log: ${displayLogPath(ctx, entry.logPath)}]`)
  }
  lines.push(footer)
  if (actions) {
    lines.push('::endgroup::')
    if (failed) lines.push(footer)
  }
  for (const line of lines) ctx.log(line)
}

/** Start one gate process, record its queue time, and enqueue its settle promise. */
function startGate(ctx, gate) {
  const record = ctx.records.get(gate.id)
  record.attempts += 1
  record.startedAt ??= nowIso()
  const startedAtMs = Date.now()
  const readyAtMs = ctx.readyAt.get(gate.id)
  record.queueMs = readyAtMs === undefined ? 0 : startedAtMs - readyAtMs
  const args = gate.args.map((arg) => arg.replaceAll('{base}', ctx.base).replaceAll('{runId}', ctx.runId))
  const commandLine = [...Object.entries(gate.env).map(([name, value]) => `${name}=${value}`), gate.command, ...args].join(' ')
  const childEnv = { ...ctx.env, ...gate.env, DSH_GATE_RUN: ctx.runId, DSH_SUMMARY_DIR: ctx.summaryDir }
  delete childEnv.GITHUB_STEP_SUMMARY
  if (ctx.lock.held) childEnv.DSH_HEAVY_LOCK_HELD = '1'
  if (ctx.reuseContext !== null && gate.reuse === 'inputs') {
    record.reuseKey = reuseKeyFor(ctx, gate)?.key ?? null
    record.artifactSha256 = ctx.reuseContext.artifactDependent.has(gate.id) ? ctx.reuseContext.artifactSha256 : null
  }
  const logPath = join(ctx.ledgerDir, ctx.runId, `${gate.id}.log`)
  const capture = createGateCapture(ctx.gateOutputLimitBytes, logPath)
  const child = spawn(gate.command, args, {
    cwd: ctx.cwd,
    env: childEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', capture.append)
  child.stderr.on('data', capture.append)
  const entry = {
    gate, child, startedAtMs, commandLine, interrupted: false, timedOut: false,
    terminationStarted: false, terminationEscalated: false,
    timeoutHandle: undefined, terminationFallbackHandle: undefined,
    exitInfo: undefined, result: undefined, capture, logPath,
  }
  entry.settled = new Promise((resolveExit) => {
    const settle = () => {
      if (entry.result === undefined) return
      if (isTerminatingEntry(entry) && !entry.terminationEscalated) return
      resolveExit()
    }
    entry.checkSettled = settle
    child.once('exit', (code, signal) => noteChildExit(ctx, entry, code, signal))
    child.once('close', (code, signal) => {
      if (entry.result !== undefined) return
      entry.result = { code, signal }
      settle()
    })
    child.once('error', (error) => {
      if (entry.result !== undefined) return
      entry.result = { code: 1, signal: null, error: error.message }
      settle()
    })
  })
  ctx.running.set(gate.id, entry)
  ctx.pending.splice(ctx.pending.indexOf(gate), 1)
  armGateTimeout(ctx, entry)
}

/** Whether a timeout or fail-fast termination owns this gate's settlement. */
function isTerminatingEntry(entry) {
  return entry.timedOut || entry.interrupted
}

/** Record the gate process exit without waiting for its stdio pipes to close. */
function noteChildExit(ctx, entry, code, signal) {
  entry.exitInfo = { code, signal }
  if (isTerminatingEntry(entry) && entry.terminationEscalated) armTerminationFallback(ctx, entry)
  entry.checkSettled?.()
}

/** Destroy the gate's pipes so a detached grandchild holding them cannot block close. */
function destroyGateStreams(entry) {
  entry.child.stdout?.destroy()
  entry.child.stderr?.destroy()
}

/** The result to record when a terminating gate's pipes never close. */
function terminationFallbackResult(entry) {
  if (entry.exitInfo !== undefined && (entry.exitInfo.code !== null || entry.exitInfo.signal !== null)) {
    return { ...entry.exitInfo }
  }
  const code = entry.child.exitCode
  const signal = entry.child.signalCode
  return code !== null || signal !== null ? { code, signal } : { code: null, signal: 'SIGKILL' }
}

/**
 * Bound how long a terminating gate may keep its output pipes open after
 * escalation. Exit status (or an empty process group) supplies the result;
 * the fallback timer destroys the pipes and settles the gate.
 */
function armTerminationFallback(ctx, entry) {
  if (entry.terminationFallbackHandle !== undefined) return
  if (entry.exitInfo === undefined && !processGroupAlive(entry.child.pid)) {
    entry.exitInfo = { code: entry.child.exitCode, signal: entry.child.signalCode }
  }
  entry.terminationFallbackHandle = setTimeout(() => {
    if (entry.result === undefined) entry.result = terminationFallbackResult(entry)
    destroyGateStreams(entry)
    entry.checkSettled?.()
  }, ctx.timeoutExitFallbackMs)
}

/** Start one shared SIGTERM -> grace -> SIGKILL termination for a gate group. */
function beginTermination(ctx, entry) {
  if (entry.terminationStarted) return
  entry.terminationStarted = true
  const termination = terminateProcessGroup(entry.child.pid, ctx.timeoutKillGraceMs)
    .catch((error) => ctx.log(`WARN terminate ${entry.gate.id}: ${error.message}`))
    .finally(() => {
      entry.terminationEscalated = true
      armTerminationFallback(ctx, entry)
      entry.checkSettled?.()
    })
  trackTermination(ctx, termination)
}

/** Terminate the failed gate's leftover process group after it settled. */
function terminateGateGroup(ctx, entry) {
  trackTermination(ctx, terminateProcessGroup(entry.child.pid, ctx.timeoutKillGraceMs)
    .catch((error) => ctx.log(`WARN terminate ${entry.gate.id}: ${error.message}`)))
}

/** Start one gate's timeout clock, sharing the fail-fast termination path. */
function armGateTimeout(ctx, entry) {
  const timeoutMs = entry.gate.timeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return
  entry.timeoutHandle = setTimeout(() => {
    if (entry.result !== undefined || entry.interrupted || entry.timedOut) return
    entry.timedOut = true
    ctx.log(`TIMEOUT ${entry.gate.id} after ${String(timeoutMs)}ms`)
    beginTermination(ctx, entry)
  }, timeoutMs)
}

/**
 * Finish one settled gate: record its command, handle reuse re-keying, retries,
 * and fail-fast, then update the record and possibly the pending list.
 */
function exitCodeOf(result) {
  return Number.isInteger(result.code) ? result.code : 1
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

function recordGateCommand(ctx, entry, record) {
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
function writeCommandResults(ctx) {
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
function finalizeRun(ctx) {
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
