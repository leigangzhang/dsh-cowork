/**
 * Scheduler state machine loop: dependency settling, reuse, concurrency and
 * resource barriers, fail-fast, retries, gate completion, and process
 * termination.
 */
import { reuseHostFloorGates } from './host-floor.mjs'
import { budgetReportPath, deriveRecordLanes } from './record-lanes.mjs'
import { acceptBuildResult, nowIso, recordGateCommand, reuseKeyFor, tryReuseGate, writeCommandResults } from './ledger.mjs'
import { isLiveEntry, prepareLiveEndpoint } from '../../scripts/lib/live-runner.mjs'
import { cancelAndJoinLockAcquisition, cancelLockAcquisition, releaseMachineLock, requestLock } from './lock.mjs'
import { reportPersistenceFailure, writeRunLedger } from './finalize.mjs'
import { consumesCoverage, prepareCoverageEndpoint } from './coverage-bundle.mjs'
import { checkDeadline, withBuildLock } from '../../scripts/lib/build-record.mjs'
import { printLedgerSummary } from './summary.mjs'
import {
  flushGateOutput,
  interruptGate,
  needsMachineLock,
  signalNumber,
  startGate,
  terminateGateGroup,
} from './process.mjs'

/** States a gate never leaves. */
const TERMINAL = new Set(['passed', 'failed', 'skipped', 'not-selected', 'reused'])

/** States that satisfy a `needs` dependency: a reused result passed too. */
const PASSING = new Set(['passed', 'reused'])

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
 * Run the scheduler loop until every selected gate is terminal, then release
 * the machine lock.
 *
 * @param {object} ctx Scheduler context from `prepareRun`.
 * @returns {Promise<void>}
 */
export async function runGateLoop(ctx) {
  const abortWait = new Promise((resolveAbort) => { ctx.abortWake = resolveAbort })
  try {
    while (ctx.pending.length > 0 || ctx.running.size > 0) {
      if (ctx.abortError !== null) throw ctx.abortError
      await collectCompleted(ctx)
      settleBlocked(ctx)
      await prepareReadyGates(ctx)
      markReady(ctx)
      await reuseHostFloorGates(ctx, {
        ready: (gate) => needsSatisfied(ctx, gate) && afterSettled(ctx, gate),
        participates: (id) => participates(ctx, id),
        now: nowIso,
        flushCommands: writeCommandResults,
      })
      await reuseReadyGates(ctx)
      await startReadyGates(ctx)
      await signalReadyWhenStarted(ctx)
      assertSchedulingProgress({ pendingCount: ctx.pending.length, runningCount: ctx.running.size, acquiring: ctx.lock.acquiring !== null })
      await nextSettle(ctx, abortWait)
    }
    if (ctx.abortError !== null) throw ctx.abortError
    await cancelAndJoinLockAcquisition(ctx)
    await Promise.allSettled([...ctx.terminations])
    await releaseMachineLock(ctx)
  } finally {
    ctx.abortWake = null
  }
}

/**
 * Report readiness once both signal handlers are installed and any lock waiter
 * spawned by the first scheduling pass exists or has failed to spawn. The hook
 * is test-only; the production CLI does not pass `onReady`. No callback means
 * no output.
 *
 * @param {object} ctx Scheduler context.
 * @returns {Promise<void>}
 */
async function signalReadyWhenStarted(ctx) {
  if (ctx.onReady === null || ctx.readyReported) return
  ctx.readyReported = true
  await ctx.lock.waiterSpawn
  ctx.onReady()
}

/**
 * One abort path for scheduling and callback errors: stop scheduling, cancel
 * and join a lock waiter, terminate every owned process group and wait for it
 * to exit, release the lock, then atomically write and print the failed ledger.
 *
 * @param {object} ctx Scheduler context.
 * @param {unknown} error Cause.
 * @returns {Promise<{ledger: object|null, ledgerPath: string|null, exitCode: number, aborted: boolean}>} Abort result.
 */
export async function abortRun(ctx, error) {
  const cause = error instanceof Error ? error : new Error(String(error))
  if (ctx.abortReason === null) ctx.abortReason = cause.message
  if (ctx.stopReason === null) ctx.stopReason = `abort: ${cause.message}`
  settlePendingForAbort(ctx, cause)
  await cancelAndJoinLockAcquisition(ctx)
  await terminateOwnedGroups(ctx)
  settleRunningForAbort(ctx, cause)
  await releaseMachineLock(ctx)
  try {
    const result = writeRunLedger(ctx)
    printLedgerSummary(result.ledger, ctx.log)
    return { ...result, aborted: true }
  } catch (persistError) {
    reportPersistenceFailure(ctx, cause, persistError)
    return { ledger: null, ledgerPath: null, exitCode: 2, aborted: true }
  }
}

/** Stop scheduling and mark pending gates terminal before any cleanup work. */
function settlePendingForAbort(ctx, cause) {
  for (const gate of [...ctx.pending]) {
    const record = ctx.records.get(gate.id)
    const reason = cause.gateId === gate.id ? cause.message : `abort: ${cause.message}`
    record.state = cause.gateId === gate.id ? 'failed' : 'skipped'
    record.skipReason = reason
    record.finishedAt = nowIso()
    ctx.pending.splice(ctx.pending.indexOf(gate), 1)
    ctx.log(`${record.state === 'failed' ? 'FAIL' : 'SKIP'} ${gate.id} (${reason})`)
  }
}

/** Terminate every gate group this runner owns and wait until all are gone. */
async function terminateOwnedGroups(ctx) {
  for (const entry of [...ctx.running.values()]) {
    if (entry.result === undefined) interruptGate(ctx, entry)
    else if (!entry.terminationStarted) terminateGateGroup(ctx, entry)
  }
  await Promise.allSettled([...ctx.terminations])
  await Promise.allSettled([...ctx.running.values()].map((entry) => entry.settled))
  await Promise.allSettled([...ctx.terminations])
}

/** Clear one running entry's timeout and fallback timers. */
function clearEntryTimers(entry) {
  if (entry.timeoutHandle !== undefined) clearTimeout(entry.timeoutHandle)
  if (entry.terminationFallbackHandle !== undefined) clearTimeout(entry.terminationFallbackHandle)
}

/** Command and exit fields of a gate terminated by the abort path. */
function abortEntryFields(entry, record) {
  const result = entry.result ?? { code: null, signal: null }
  const finishedAt = nowIso()
  return {
    exitCode: result.code ?? null,
    signal: result.signal ?? null,
    finishedAt,
    durationMs: Date.now() - entry.startedAtMs,
    command: {
      command: entry.commandLine,
      exitCode: result.code ?? null,
      signal: result.signal ?? null,
      startedAt: record.startedAt ?? finishedAt,
      finishedAt,
    },
  }
}

/** Record the final state of running gates after their groups have exited. */
function settleRunningForAbort(ctx, cause) {
  for (const entry of [...ctx.running.values()]) {
    const record = ctx.records.get(entry.gate.id)
    clearEntryTimers(entry)
    Object.assign(record, abortEntryFields(entry, record))
    const failed = cause.gateId === entry.gate.id
    discardCandidate(record)
    record.state = failed ? 'failed' : 'skipped'
    record.skipReason = failed ? cause.message : `abort: ${cause.message}`
    ctx.log(`${failed ? 'FAIL' : 'SKIP'} ${entry.gate.id} (${record.skipReason})`)
    ctx.running.delete(entry.gate.id)
  }
}

/** Install the runner's SIGHUP/SIGINT/SIGTERM handling for one run. */
export function installRunnerSignals(ctx) {
  let firstSignal = null
  let forceExitStarted = false
  const safeLog = (line) => {
    try { ctx.log(line) } catch { /* Exit fallback must not throw. */ }
  }
  const forceKill = () => {
    try {
      ctx.processTree?.forceKillRegistered(ctx.killProcess)
    } catch (error) {
      safeLog(`WARN force exit: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const forceExit = (signal) => {
    if (forceExitStarted) return
    forceExitStarted = true
    safeLog(`SIGNAL ${signal}: forcing exit`)
    forceKill()
    process.exit(128 + signalNumber(signal))
  }
  const onSignal = (signal) => {
    if (firstSignal !== null) {
      forceExit(signal)
      return
    }
    firstSignal = signal
    ctx.signalReceived = signal
    ctx.buildAbort.abort()
    ctx.stopReason = 'signal'
    ctx.log(`SIGNAL ${signal}: terminating running gates`)
    cancelLockAcquisition(ctx)
    interruptRunningGates(ctx)
  }
  const onExit = () => {
    if (forceExitStarted) return
    forceExitStarted = true
    forceKill()
  }
  const signals = ['SIGHUP', 'SIGINT', 'SIGTERM']
  // Register all handlers synchronously, adjacent, before any lock wait starts.
  for (const signal of signals) process.on(signal, onSignal)
  process.on('exit', onExit)
  return () => {
    for (const signal of signals) process.off(signal, onSignal)
    process.off('exit', onExit)
  }
}

/** Terminate every running gate group and mark its gate interrupted. */
function interruptRunningGates(ctx) {
  for (const entry of ctx.running.values()) interruptGate(ctx, entry)
}

/** Complete every running entry whose process already settled. */
async function collectCompleted(ctx) {
  for (const entry of [...ctx.running.values()]) {
    if (entry.result !== undefined) await completeGate(ctx, entry)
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
async function prepareReadyGates(ctx) {
  for (const gate of [...ctx.pending]) {
    if (gate.prepare == null || ctx.prepared.has(gate.id) || !needsSatisfied(ctx, gate) || !afterSettled(ctx, gate)) continue
    ctx.prepared.add(gate.id)
    try {
      const deadline = prepareDeadline(ctx, gate)
      const preparedLanes = await withBuildLock(ctx.cwd, () => deriveRecordLanes({
        cwd: ctx.cwd, runId: ctx.runId, commands: ctx.gateCommands, budgetReport: budgetReportPath(ctx.runId),
      }), { deadline, signal: ctx.buildAbort.signal })
      checkDeadline(deadline, ctx.buildAbort.signal)
      ctx.log(`PREPARED ${gate.id} (${gate.prepare}: ${String(preparedLanes.lanes.length)} lanes)`)
    } catch (error) {
      const failure = new Error(`prepare ${gate.prepare}: ${error.message}`)
      failure.gateId = gate.id
      throw failure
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
async function reuseReadyGates(ctx) {
  if (ctx.reuseContext === null) return
  for (const gate of [...ctx.pending]) {
    if (ctx.stopReason !== null) continue
    if (!needsSatisfied(ctx, gate) || !afterSettled(ctx, gate)) continue
    await tryReuseGate(ctx, gate)
  }
}

/** Start every startable gate up to the concurrency and resource caps. */
function startReadyGate(ctx, gate, endpoint) {
  const record = ctx.records.get(gate.id)
  record.startedAt ??= nowIso()
  startGate(ctx, gate, () => {
    if (ctx.reuseContext === null || gate.reuse !== 'inputs') return
    record.reuseKey = reuseKeyFor(ctx, gate)?.key ?? null
    record.artifactSha256 = ctx.reuseContext.artifactDependent.has(gate.id) ? ctx.reuseContext.artifactSha256 : null
  }, endpoint)
}

async function startReadyGates(ctx) {
  for (const gate of [...ctx.pending]) {
    if (ctx.running.size >= ctx.max) return
    const barrier = gateStartBarrier(ctx, gate)
    if (barrier === 'lock') {
      requestLock(ctx)
      continue
    }
    if (barrier !== null) continue
    if (isLiveEntry(gate) || consumesCoverage(gate.id)) await startWithEndpoint(ctx, gate)
    else startReadyGate(ctx, gate)
  }
}

function prepareDeadline(ctx, gate) {
  const deadline = ctx.reuseDeadlines.get(gate.id) ?? (gate.timeoutMs == null ? Infinity : performance.now() + gate.timeoutMs)
  ctx.reuseDeadlines.set(gate.id, deadline)
  return deadline
}

function prepareEndpoint(ctx, gate) {
  const deadline = prepareDeadline(ctx, gate)
  if (isLiveEntry(gate)) return prepareLiveEndpoint(ctx.buildAbort.signal, deadline)
  return prepareCoverageEndpoint(ctx, gate, deadline)
}

async function startWithEndpoint(ctx, gate) {
  let endpoint
  try {
    endpoint = await prepareEndpoint(ctx, gate)
    if (ctx.stopReason !== null || ctx.abortError !== null || gateStartBarrier(ctx, gate) !== null) {
      await endpoint.close()
      return
    }
    startReadyGate(ctx, gate, endpoint)
  } catch (error) {
    await endpoint?.close()
    if (ctx.stopReason !== null) return
    error.gateId = gate.id
    throw error
  }
}

function latestHostPending(ctx) {
  return ctx.pending.some(item => item.hostRole === 'latest')
    || [...ctx.running.values()].some(item => item.gate.hostRole === 'latest')
}

/** Why a ready gate cannot start yet, or null when it can start now. */
function gateStartBarrier(ctx, gate) {
  if (!needsSatisfied(ctx, gate) || !afterSettled(ctx, gate)) return 'not-ready'
  if (gate.hostRole === 'floor' && latestHostPending(ctx)) return 'not-ready'
  return resourceBarrier(ctx, gate)
}

function resourceBarrier(ctx, gate) {
  if (gate.exclusive && ctx.running.size > 0) return 'exclusive-waits'
  if (hasRunningExclusive(ctx)) return 'exclusive-running'
  if (!resourceFree(ctx, gate)) return 'resource-busy'
  if (needsMachineLock(gate) && !ctx.lock.held) return 'lock'
  return null
}

/** Wait for the first settled child or lock acquisition, if any is in flight. */
function nextSettle(ctx, abortWait) {
  const waits = [...ctx.running.values()].map((entry) => entry.settled)
  if (ctx.lock.acquiring !== null) waits.push(ctx.lock.acquiring)
  if (waits.length === 0) return Promise.resolve()
  waits.push(abortWait)
  return Promise.race(waits)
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
  discardCandidate(record)
  const reason = ctx.stopReason ?? 'fail-fast'
  record.state = 'skipped'
  record.skipReason = reason
  flushGateOutput(ctx, entry, `FAIL ${entry.gate.id} ${String(record.durationMs)}ms (interrupted)`, true)
  ctx.log(`SKIP ${entry.gate.id} (${reason})`)
}

function retryGate(ctx, entry, record) {
  discardCandidate(record)
  flushGateOutput(ctx, entry, `FAIL ${entry.gate.id} ${String(record.durationMs)}ms (${failureDetail(entry.result)}, retrying)`, true)
  Object.assign(record, { startedAt: null, finishedAt: null, durationMs: null, exitCode: null, signal: null })
  ctx.pending.push(entry.gate)
  ctx.log(`RETRY ${entry.gate.id} (attempt ${String(record.attempts)})`)
}

function discardCandidate(record) {
  delete record.coverageRef
  delete record.coverageLaneSha256
}

function failGate(ctx, entry, record, detail = failureDetail(entry.result), reason = entry.result.error) {
  discardCandidate(record)
  record.state = 'failed'
  if (reason !== undefined) record.skipReason = reason
  flushGateOutput(ctx, entry, `FAIL ${entry.gate.id} ${String(record.durationMs)}ms (${detail})`, true)
  if (!entry.gate.allowFailure && ctx.failFast) {
    ctx.stopReason = 'fail-fast'
    interruptRunningGates(ctx)
    if (!entry.terminationStarted) terminateGateGroup(ctx, entry)
  }
}

function settleTimedOutGate(ctx, entry, record) {
  const reason = `timeout after ${String(entry.gate.timeoutMs)}ms${entry.cleanupFailed ? '; cleanup failed' : ''}`
  const detail = entry.cleanupFailed ? `${timeoutDetail(entry)}; cleanup failed` : timeoutDetail(entry)
  failGate(ctx, entry, record, detail, reason)
}

function settleInterruptedGate(ctx, entry, record) {
  if (!entry.cleanupFailed) {
    skipInterruptedGate(ctx, entry, record)
    return
  }
  const trigger = ctx.stopReason ?? 'fail-fast'
  failGate(ctx, entry, record, 'cleanup failed', `${trigger}; cleanup failed`)
}

function markGatePassed(ctx, entry, record) {
  record.state = 'passed'
  flushGateOutput(ctx, entry, `PASS ${entry.gate.id} ${String(record.durationMs)}ms`, false)
}

function settleCompletedGate(ctx, entry, record) {
  if (entry.cleanupFailed) {
    failGate(ctx, entry, record, 'cleanup failed', 'cleanup failed')
    return
  }
  if (entry.result.code === 0) {
    markGatePassed(ctx, entry, record)
    return
  }
  if (record.attempts <= entry.gate.retries) {
    retryGate(ctx, entry, record)
    return
  }
  failGate(ctx, entry, record)
}

function successfulBuildGate(entry) {
  const { gate } = entry
  const success = entry.result.code === 0 && !entry.interrupted && !entry.timedOut && !entry.cleanupFailed
  return success && (['test-unit', 'test-browser', 'coverage-layered'].includes(gate.id) || gate.requiresBuild || gate.id === 'build' || gate.id === 'release-build')
}

async function completeGate(ctx, entry) {
  const gate = entry.gate
  if (!successfulBuildGate(entry)) {
    finishGate(ctx, entry)
    return
  }
  try {
    await withBuildLock(ctx.cwd, () => {
      acceptBuildResult(ctx, gate, entry.deadline)
      finishGate(ctx, entry)
    }, { deadline: entry.deadline, signal: ctx.buildAbort.signal })
  } catch (error) {
    if (!ctx.running.has(gate.id)) throw error
    entry.result = { ...entry.result, code: 1, error: error.message }
    finishGate(ctx, entry)
  }
}

function finishGate(ctx, entry) {
  if (entry.timeoutHandle !== undefined) clearTimeout(entry.timeoutHandle)
  if (entry.terminationFallbackHandle !== undefined) clearTimeout(entry.terminationFallbackHandle)
  ctx.running.delete(entry.gate.id)
  const record = ctx.records.get(entry.gate.id)
  recordGateCommand(ctx, entry, record)
  if (entry.timedOut) {
    settleTimedOutGate(ctx, entry, record)
    return
  }
  if (entry.interrupted) {
    settleInterruptedGate(ctx, entry, record)
    return
  }
  settleCompletedGate(ctx, entry, record)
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
