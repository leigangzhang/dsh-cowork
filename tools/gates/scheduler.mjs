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

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { assertRunId, createBuildRun, EVIDENCE_PATH, evidenceSnapshot, outputPath, verifyBuildRecord, withBuildLock } from '../../scripts/lib/build-record.mjs'
import { catalogDigestOf, verifyStagedEvidence } from '../../scripts/evidence/evidence-compose.mjs'
import { cpus } from 'node:os'
import { join, resolve } from 'node:path'
import { claimRun, coverageIndex, verifyAccepted } from './coverage-bundle.mjs'
import { defaultFailFast } from './modes.mjs'
import { validateGraph } from './graph-validation.mjs'
import { finalizeRecord, finalizeRun } from './finalize.mjs'
import {
  BASE_EQUALS_HEAD_SKIP_REASON,
  LEDGER_HOME,
  buildReuseContext,
  collectIdentity,
  createRunId,
  initialRecords,
  nowIso,
  reuseKeyFor,
  writeCommandResults,
} from './ledger.mjs'
import { DEFAULT_LOCK_WAIT_SECONDS } from './lock.mjs'
import { DEFAULT_GATE_OUTPUT_LIMIT_BYTES, TIMEOUT_EXIT_FALLBACK_MS } from './process.mjs'
import { createProcessTree } from './process-tree.mjs'
import { abortRun, installRunnerSignals, runGateLoop } from './run-loop.mjs'
import { selectGates } from './selection.mjs'


const DEFAULT_MAX_GATES = 6
/** The visual gate whose local darwin baselines are untracked. */
export const VISUAL_GATE_IDS = Object.freeze(['test-visual'])
/** The baseline directory layout shared with the visual lane guard. */
const VISUAL_BASELINE_DIR = Object.freeze(['tests', 'visual', '__screenshots__'])

/**
 * Every local baseline PNG under the visual baseline directory.
 *
 * @param {string} cwd Repository root.
 * @returns {string[]} Sorted absolute PNG paths.
 */
export function localVisualBaselinePngs(cwd) {
  const pngs = []
  const visit = (directory) => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'ENOENT' || /** @type {{code?: string}} */ (error).code === 'ENOTDIR') return
      throw error
    }
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && entry.name.endsWith('.png')) pngs.push(full)
    }
  }
  visit(join(cwd, ...VISUAL_BASELINE_DIR))
  return pngs.sort()
}

/**
 * Fail before any gate starts when a selected visual gate has no local baseline
 * PNG on darwin. A partially missing set is left to Playwright to report file by
 * file; non-darwin runs skip the visual specs.
 *
 * @param {{cwd: string, gates: object[], platform?: string}} input Selected gates and platform.
 * @returns {void}
 * @throws {Error} When a selected visual gate has no local baseline PNG.
 */
export function assertVisualBaselinesReady({ cwd, gates, platform = process.platform }) {
  if (platform !== 'darwin') return
  if (!gates.some((gate) => VISUAL_GATE_IDS.includes(gate.id))) return
  if (localVisualBaselinePngs(cwd).length > 0) return
  const relativeDir = VISUAL_BASELINE_DIR.join('/')
  throw new Error(`visual baselines are missing: no local PNG under ${relativeDir}; copy \`${relativeDir}\` from the main checkout (docs/testing.md; run npm run dev:visual-update only for intentional changes)`)
}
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
 * Schedule and run one mode.
 *
 * @param {object} options Run options.
 * @param {object} options.graph Gate graph.
 * @param {string} options.mode Aggregate name.
 * @param {string} [options.cwd] Repository root.
 * @param {string} [options.base] Verified base ref. Record defaults to the unique origin/main merge base, other modes to HEAD.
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
 * @param {object} [options.processTree] Injected process-tree registry (tests supply injected enumerators).
 * @param {object} [options.processTreeOptions] Options forwarded to `createProcessTree` when no registry is injected.
 * @param {(target: number, signal: string) => void} [options.killProcess] Signal primitive forwarded to the process tree.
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
 * @param {(line: string) => void} [options.errorLog] Error sink for persistence failures.
 * @param {() => void} [options.onReady] Test-only readiness hook: called once after signal handlers are installed and the lock waiter has spawned or failed to spawn. The production CLI does not pass it.
 * @returns {Promise<{ledger: object|null, ledgerPath: string|null, exitCode: number, aborted?: boolean}>} Ledger and verdict.
 */
export async function runGates(options) {
  const ctx = prepareRun(options)
  const uninstallSignals = installRunnerSignals(ctx)
  ctx.processTree.start()
  try {
    try {
      await runGateLoop(ctx)
      return await finishRun(ctx)
    } catch (error) {
      if (ctx.committed) return committedFailure(ctx, error)
      return await abortRun(ctx, error)
    }
  } finally {
    try {
      uninstallSignals()
      ctx.processTree.stop()
      ctx.processTree.clearRegistered?.()
    } catch (error) {
      if (!ctx.committed) throw error
      committedFailure(ctx, error)
    }
  }
}

async function finishRun(ctx) {
  if (ctx.builds.size === 0 && !ctx.selectedIds.has('evidence-compose') && !ctx.coverageIndex) return finalizeRun(ctx)
  const digest = ctx.records.get('evidence-compose')?.state === 'passed' ? await catalogDigestOf(ctx.cwd) : null
  return withBuildLock(ctx.cwd, () => {
    verifyRunBuilds(ctx)
    verifyAccepted(ctx)
    if (ctx.mode !== 'record') return finalizeRun(ctx)
    return finalizeRecord(ctx, () => verifyStagedEvidence(ctx.cwd, ctx.runId, ctx.previousEvidence, digest))
  }, { signal: ctx.buildAbort.signal })
}

function committedFailure(ctx, error) {
  ctx.committed.exitCode = 2
  ctx.committed.aborted = true
  ctx.errorLog(`COMMITTED ${ctx.runId}: post-publication failure: ${error.message}`)
  return ctx.committed
}

/**
 * Parse and validate the run options, select the gates, and build the mutable
 * scheduler context the loop mutates.
 *
 * @param {object} options Run options (see `runGates`).
 * @returns {object} The scheduler context.
 */
/** Summary directory for a run, preferring the environment override. */
function summaryDirFor(run) {
  const override = run.env.DSH_SUMMARY_DIR
  if (typeof override === 'string' && override !== '') return override
  return join(run.ledgerDir, run.runId, 'summary')
}

/** Build the mutable scheduler context for one prepared run. */
function buildRunContext({ options, graph, mode, modeGateIds, run, selection, identity, startedMs, reuseContext }) {
  const ctx = {
    ...run,
    graph, mode, modeGateIds, selection, identity, startedMs,
    summaryDir: summaryDirFor(run),
    startedAt: new Date(startedMs).toISOString(),
    reuseContext,
    reuseKeys: new Map(),
    reuseDeadlines: new Map(),
    builds: new Map(),
    buildAbort: new AbortController(),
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
    lock: { held: run.env.DSH_HEAVY_LOCK_HELD === '1', acquiring: null, abort: null, release: null, registerTarget: null, error: null, queueMs: 0, waiterSpawn: null },
    stopReason: null,
    commandResults: new Map(),
    commandSignals: new Map(),
    commandsPath: options.commandsFile == null ? null : resolve(run.cwd, options.commandsFile),
    errorLog: options.errorLog ?? ((line) => process.stderr.write(`${line}\n`)),
    processTree: null,
    killProcess: options.killProcess,
    signalReceived: null,
    onReady: options.onReady ?? null,
    readyReported: false,
    abortError: null,
    abortReason: null,
    abortWake: null,
  }
  ctx.processTree = options.processTree ?? createProcessTree({
    log: run.log,
    ...(options.processTreeOptions ?? {}),
    onDetachedDescendant: (target) => ctx.lock.registerTarget?.(target),
  })
  return ctx
}

/** Attach the scheduler's fatal-error callback to one context. */
function attachRunReporting(ctx) {
  ctx.reportRunError = (error) => {
    const failure = error instanceof Error ? error : new Error(String(error))
    if (ctx.abortError !== null) return
    ctx.abortError = failure
    ctx.abortWake?.()
  }
}

function verifyRunBuilds(ctx) {
  for (const [gateId, build] of ctx.builds) {
    try {
      verifyBuildRecord(ctx.cwd, build.record.mode, build.runId, build.record.generation)
    } catch (error) {
      const record = ctx.records.get(gateId)
      record.state = 'failed'
      record.skipReason = error.message
    }
  }
}

function recordOutputPaths(ctx) {
  const { cwd, runId } = ctx
  assertRunId(runId)
  const defaultDir = join(cwd, ...LEDGER_HOME)
  const ledgerDir = resolve(ctx.ledgerDir)
  const ledger = join(ledgerDir, runId + '.json')
  const runDir = join(ledgerDir, runId)
  const internal = ledgerDir === defaultDir
  const rawReports = join(defaultDir, runId)
  for (const name of ['invariant-delta.json', 'budget.raw.json']) {
    outputPath(cwd, join(rawReports, name), { internal: true })
  }
  outputPath(cwd, ledgerDir, { directory: true, internal, reserved: [join(cwd, EVIDENCE_PATH)] })
  if (existsSync(ledger)) throw new Error('record output already exists')
  outputPath(cwd, runDir, { directory: true, internal: true })
  for (const gate of ctx.selection.gates) {
    const log = join(runDir, gate.id + '.log')
    if (existsSync(log)) throw new Error('record log output already exists')
    outputPath(cwd, log, { internal: true })
  }
  return [join(cwd, EVIDENCE_PATH), ledger, runDir, rawReports]
}

function validateRecordOutputs(ctx) {
  const { cwd, runId, env } = ctx
  const reserved = recordOutputPaths(ctx)
  if (ctx.commandsPath) {
    for (const path of [ctx.commandsPath, ctx.commandsPath + '.' + runId]) {
      outputPath(cwd, path, { reserved })
      reserved.push(path)
    }
    if (existsSync(ctx.commandsPath + '.' + runId)) throw new Error('record command output already exists')
  }
  const dir = env.DSH_SUMMARY_DIR
    ? outputPath(cwd, ctx.summaryDir, { directory: true, reserved })
    : outputPath(cwd, ctx.summaryDir, { directory: true, internal: true })
  for (const name of ['test-unit', 'fallow-health', 'fallow-gate', 'invariant-delta', 'static-budget-warnings', 'unit-budget-warnings']) {
    outputPath(cwd, join(dir, name + '.json'), { internal: true })
  }
  if (env.DSH_SUMMARY_DIR) reserved.push(dir)
  ctx.reservedOutputs = reserved
  if (env.GITHUB_STEP_SUMMARY && env.DSH_JOB_SUMMARY_EXTERNAL !== '1') {
    outputPath(cwd, resolve(env.GITHUB_STEP_SUMMARY), { reserved })
  }
}

function prepareBuildRun(ctx) {
  if (ctx.mode === 'record') validateRecordOutputs(ctx)
  if (ctx.selectedIds.has('build') || ctx.selectedIds.has('release-build')) createBuildRun(ctx.cwd, ctx.runId)
  if (ctx.selectedIds.has('evidence-compose')) {
    ctx.evidenceSnapshot = evidenceSnapshot(ctx.cwd)
    ctx.previousEvidence = ctx.evidenceSnapshot?.sha256 ?? null
  }
}

const MAIN_REF = 'refs/remotes/origin/main'
const GIT_TIMEOUT_MS = 10_000

function recordBaseError(reason) {
  return new Error(`record base: ${reason}. Verify local history and ${MAIN_REF}, or pass --base <ref>`)
}

function recordGit(cwd, args, subject) {
  const result = spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', LC_ALL: 'C' },
  })
  if (result.error) throw recordBaseError(`${subject}: ${result.error.message}`)
  if (result.status !== 0) throw recordBaseError(`${subject}: ${result.stderr.trim() || 'git failed'}`)
  return result.stdout.trim()
}

function recordMain(cwd) {
  const id = recordGit(cwd, ['show-ref', '--verify', '--hash', MAIN_REF], `missing or invalid ${MAIN_REF}`)
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(id)) throw recordBaseError(`invalid object ID for ${MAIN_REF}`)
  const type = recordGit(cwd, ['cat-file', '-t', id], `missing object for ${MAIN_REF}`)
  if (type !== 'commit') throw recordBaseError(`${MAIN_REF} points to ${type}, expected commit`)
  return id
}

function recordHead(cwd) {
  return recordGit(cwd, ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'], 'invalid HEAD')
}

function resolveRecordBase(cwd) {
  if (recordGit(cwd, ['rev-parse', '--is-shallow-repository'], 'history check') !== 'false') {
    throw recordBaseError('shallow or incomplete history')
  }
  const main = recordMain(cwd)
  const head = recordHead(cwd)
  const bases = recordGit(cwd, ['merge-base', '--all', main, head], `no common ancestor of ${MAIN_REF} and HEAD`).split(/\r?\n/u)
  if (bases.length !== 1 || !/^[a-f0-9]+$/u.test(bases[0]) || bases[0].length !== main.length) {
    throw recordBaseError(`expected one merge base of ${MAIN_REF} and HEAD, found ${bases.length}`)
  }
  const [base] = bases
  for (const tip of [main, head]) {
    recordGit(cwd, ['merge-base', '--is-ancestor', base, tip], `invalid merge base for ${MAIN_REF} and HEAD`)
  }
  return { main, head, base }
}

function collectRunIdentity(run) {
  if (run.base !== undefined) return collectIdentity(run.cwd, run.base)
  const snapshot = resolveRecordBase(run.cwd)
  run.base = snapshot.base
  const identity = collectIdentity(run.cwd, run.base)
  if (identity.headSha !== snapshot.head || recordHead(run.cwd) !== snapshot.head || recordMain(run.cwd) !== snapshot.main) {
    throw recordBaseError(`${MAIN_REF} or HEAD changed during identity collection`)
  }
  return identity
}

function prepareRun(options) {
  const graph = options.graph
  validateGraph(graph)
  const mode = options.mode
  const modeGateIds = graph.modes[mode]
  if (!Array.isArray(modeGateIds)) throw new Error(`unknown gate mode "${mode}"`)
  const run = resolveRunOptions(options, mode)
  const identity = collectRunIdentity(run)
  const selection = selectGates(graph, mode, { affected: options.affected ?? null, skip: options.skip ?? [] })
  assertVisualBaselinesReady({ cwd: run.cwd, gates: selection.gates })
  const startedMs = Date.now()
  const reuseContext = buildReuseContext(mode, selection, identity, run, graph, options)
  const ctx = buildRunContext({ options, graph, mode, modeGateIds, run, selection, identity, startedMs, reuseContext })
  if (selection.gates.some(gate => ['test-unit', 'test-browser', 'coverage-layered', 'coverage-gaps', 'check-code-health'].includes(gate.id))) {
    ctx.coverageIndex = coverageIndex(run.cwd)
    claimRun(run.cwd, run.runId, run.ledgerDir)
  }
  prepareBuildRun(ctx)
  attachRunReporting(ctx)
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
    base: mode === 'record' ? options.base : options.base ?? 'HEAD',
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
