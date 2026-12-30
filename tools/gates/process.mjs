/**
 * Gate process management: process groups, spawning, output capture, timeouts,
 * and termination.
 *
 * Every gate runs in its own process group (`detached: true`), and the runner
 * also registers its descendants through `process-tree.mjs`. Timeout, fail-fast,
 * job cancellation, and runner signals use one cleanup sequence: pre-signal
 * enumeration, SIGTERM to live targets, the declared grace, then SIGKILL,
 * followed by bounded confirmation that the group and every known descendant
 * are gone. The machine lock lives in `lock.mjs`.
 */

import { randomUUID } from 'node:crypto'
import { gateSources, UNIT, BROWSER, LAYER } from './coverage-bundle.mjs'

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { setLiveEnvironment } from '../../scripts/lib/live-runner.mjs'
import { checkDeadline, deadlineValue } from '../../scripts/lib/build-record.mjs'

/**
 * Margin added on top of a gate's declared cleanup budget before the group
 * SIGKILL. The budget covers the detached host's shutdown and hard-exit chain;
 * the margin leaves room for browser close and event-loop work so the runner
 * does not SIGKILL a script before it finishes cleanup.
 */
export const CLEANUP_GRACE_MARGIN_MS = 5_000

/**
 * The SIGTERM-to-SIGKILL grace for one gate: its declared cleanup budget plus
 * the shared margin.
 *
 * @param {object} gate Gate declaration with a positive `cleanupBudgetMs`.
 * @returns {number} Grace in milliseconds.
 */
export function cleanupGraceMs(gate) {
  const budget = gate?.cleanupBudgetMs
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error(`gate ${String(gate?.id)} cleanupBudgetMs must be a positive integer`)
  }
  return budget + CLEANUP_GRACE_MARGIN_MS
}
/** Bound for a terminating gate's still-open output pipes after escalation. */
export const TIMEOUT_EXIT_FALLBACK_MS = 2_000
/** Per-gate memory cap before child output spills to a log file. */
export const DEFAULT_GATE_OUTPUT_LIMIT_BYTES = 1024 * 1024
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
const STOP_POLL_MS = 50
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }

/**
 * Send one signal to a whole process group, forgiving an already-empty group.
 *
 * @param {number|undefined} pid Process group leader pid.
 * @param {string} signal Signal name.
 * @returns {void}
 */
export function killGroup(pid, signal) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'ESRCH') throw error
  }
}

/**
 * Whether any process still belongs to the group led by `pid`.
 *
 * A same-user live member answers `kill(-pgid, 0)` with success; macOS answers
 * EPERM when a pty probe or a group containing only zombies remains, and such
 * a group has no signalable member left. Treating EPERM as empty keeps both the
 * grace loop and confirmation from waiting on an unkillable zombie group.
 */
export function processGroupAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error).code
    if (code === 'ESRCH' || code === 'EPERM') return false
    throw error
  }
}

/**
 * Whether a gate must hold the machine-wide heavy lock.
 *
 * The `host` and `live` resources and every `exclusive` gate take it. The
 * runner is the only lock holder, so no gate command wraps `heavy-lock.mjs`.
 *
 * @param {object} gate Gate declaration.
 * @returns {boolean} True when the runner takes the lock for this gate.
 */
export function needsMachineLock(gate) {
  return gate.resource === 'host' || gate.resource === 'live' || gate.exclusive
}

/** Track one background termination promise until it settles before lock release. */
function trackTermination(ctx, promise) {
  const tracked = promise.catch(() => {}).finally(() => ctx.terminations.delete(tracked))
  ctx.terminations.add(tracked)
}

/** Immediately stop one gate's process group for fail-fast or a runner signal. */
export function interruptGate(ctx, entry) {
  if (entry.result !== undefined || entry.timedOut || entry.interrupted) return
  entry.interrupted = true
  beginTermination(ctx, entry)
}

/**
 * Buffer one gate attempt's stdout/stderr, spilling to a log file past the cap.
 * The first limit bytes stay in memory for the printed block; every byte also
 * lands in the log file once the cap is crossed.
 */
function createGateCapture(limitBytes, logPath, onError) {
  const chunks = []
  let previewBytes = 0
  let totalBytes = 0
  let initialized = false
  let failed = false
  const append = (chunk) => {
    if (failed) return
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    try {
      if (!initialized) {
        mkdirSync(dirname(logPath), { recursive: true })
        initialized = true
      }
      totalBytes += buffer.length
      appendFileSync(logPath, buffer)
    } catch (error) {
      failed = true
      onError(error)
      return
    }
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
export function flushGateOutput(ctx, entry, footer, failed) {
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

function gateDeadline(ctx, gate) {
  const deadline = ctx.reuseDeadlines.get(gate.id) ?? (gate.timeoutMs == null ? Infinity : performance.now() + gate.timeoutMs)
  ctx.reuseDeadlines.delete(gate.id)
  return deadline
}

function gateEnvironment(ctx, gate, deadline) {
  const childEnv = { ...ctx.env, ...gate.env, DSH_GATE_RUN: ctx.runId, DSH_SUMMARY_DIR: ctx.summaryDir }
  if (gate.id === 'evidence-compose') childEnv.DSH_PREVIOUS_EVIDENCE = ctx.previousEvidence ?? 'absent'
  childEnv.DSH_GATE_MODE = ctx.mode
  childEnv.DSH_GATE_ID = gate.id
  delete childEnv.DSH_COVERAGE_SOURCES
  delete childEnv.DSH_COVERAGE_ATTEMPT
  delete childEnv.DSH_COVERAGE_RUN
  if ([UNIT, BROWSER, LAYER].includes(gate.id)) {
    childEnv.DSH_COVERAGE_ATTEMPT = randomUUID()
    ctx.records.get(gate.id).coverageAttempt = childEnv.DSH_COVERAGE_ATTEMPT
  }
  if ([LAYER, 'check-code-health', 'coverage-gaps'].includes(gate.id)) {
    childEnv.DSH_COVERAGE_SOURCES = JSON.stringify(gateSources(ctx, gate.id))
    childEnv.DSH_COVERAGE_PARTICIPANTS = [UNIT, BROWSER, LAYER].some(id => ctx.records.has(id) && ctx.records.get(id).state !== 'not-selected') ? '1' : '0'
  }
  delete childEnv.GITHUB_STEP_SUMMARY
  delete childEnv.DSH_BUILD_DEADLINE_NS
  if (ctx.lock.held) childEnv.DSH_HEAVY_LOCK_HELD = '1'
  setBuildDeadline(childEnv, gate, deadline)
  return childEnv
}

function setBuildDeadline(childEnv, gate, deadline) {
  if (Number.isFinite(deadline) && (gate.id === 'build' || gate.id === 'release-build')) {
    childEnv.DSH_BUILD_DEADLINE_NS = deadlineValue(deadline)
  }
}

/**
 * Start one gate process, record its queue time, and enqueue its settle promise.
 *
 * `beforeSpawn` runs after `startedAtMs` and `queueMs` are sampled and before
 * the child starts, so reuse-key hashing stays out of the queue-time field.
 */
export function startGate(ctx, gate, beforeSpawn = () => {}, endpoint) {
  const record = ctx.records.get(gate.id)
  const deadline = gateDeadline(ctx, gate)
  record.attempts += 1
  const startedAtMs = Date.now()
  const readyAtMs = ctx.readyAt.get(gate.id)
  record.queueMs = readyAtMs === undefined ? 0 : startedAtMs - readyAtMs
  const args = gate.args.map((arg) => arg.replaceAll('{base}', ctx.base).replaceAll('{runId}', ctx.runId))
  const commandLine = [...Object.entries(gate.env).map(([name, value]) => `${name}=${value}`), gate.command, ...args].join(' ')
  const childEnv = gateEnvironment(ctx, gate, deadline)
  setLiveEnvironment(childEnv, endpoint)
  beforeSpawn()
  const logPath = join(ctx.ledgerDir, ctx.runId, `${gate.id}.log`)
  const capture = createGateCapture(ctx.gateOutputLimitBytes, logPath, (error) => {
    const failure = new Error(`gate "${gate.id}" cannot write log "${displayLogPath(ctx, logPath)}": ${error.message}`)
    failure.gateId = gate.id
    if (typeof ctx.reportRunError === 'function') ctx.reportRunError(failure)
    else throw failure
  })
  checkDeadline(deadline, ctx.buildAbort.signal)
  endpoint?.checkStartup()
  const child = spawn(gate.command, args, {
    cwd: ctx.cwd,
    env: childEnv,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', capture.append)
  child.stderr.on('data', capture.append)
  const entry = {
    endpoint, gate, child, startedAtMs, commandLine, interrupted: false, timedOut: false,
    deadline,
    terminationStarted: false, terminationEscalated: false, cleanupStarted: false,
    cleanupComplete: false, cleanupFailed: false, groupActive: true, exitCheckPending: false,
    enumerationFailed: false, enumerationWarned: false, residualCount: 0, closeInfo: undefined,
    errorResult: undefined, timeoutHandle: undefined, terminationFallbackHandle: undefined,
    exitInfo: undefined, result: undefined, capture, logPath,
  }
  entry.settled = new Promise((resolveExit) => { entry.resolveSettled = resolveExit })
  if (Number.isSafeInteger(child.pid) && child.pid > 0) {
    // The tiny spawn-to-registration window is accepted: the holder only knows
    // this group once the registration line arrives in the same tick.
    ctx.lock.registerTarget?.({ kind: 'group', id: child.pid })
    ctx.processTree?.registerGate(gate.id, child.pid)
  }
  child.once('exit', (code, signal) => noteChildExit(ctx, entry, code, signal))
  child.once('close', (code, signal) => noteChildClose(ctx, entry, code, signal))
  child.once('error', (error) => noteChildError(ctx, entry, error))
  ctx.running.set(gate.id, entry)
  ctx.pending.splice(ctx.pending.indexOf(gate), 1)
  armGateTimeout(ctx, entry)
  endpoint?.attach(() => {
    if (entry.result !== undefined || entry.interrupted || entry.timedOut) return
    entry.cleanupFailed = true
    beginTermination(ctx, entry)
  })
}

/** Whether a timeout or fail-fast termination owns this gate's settlement. */
function isTerminatingEntry(entry) {
  return entry.timedOut || entry.interrupted
}

function settleLiveEndpoint(entry) {
  if (entry.endpointClosing || !(entry.errorResult ?? entry.closeInfo)) return
  entry.endpointClosing = true
  entry.endpoint.waitForEnd().then(() => entry.endpoint.close()).then(() => {
    if (!entry.endpoint.completed) entry.cleanupFailed = true
  }, () => {
    entry.cleanupFailed = true
  }).finally(() => {
    entry.endpoint = undefined
    maybeSettleEntry(entry)
  })
}

/** Resolve the settlement promise once both status and cleanup requirements hold. */
function maybeSettleEntry(entry) {
  if (entry.result !== undefined) return
  if (entry.endpoint) return settleLiveEndpoint(entry)
  settleClosedEntry(entry)
}

function settleClosedEntry(entry) {
  if (entry.errorResult !== undefined) {
    entry.result = entry.errorResult
    entry.cleanupComplete = true
    entry.resolveSettled?.()
    return
  }
  if (entry.closeInfo === undefined) return
  if (entry.exitCheckPending) return
  if (entry.cleanupStarted && !entry.cleanupComplete) return
  entry.result = entry.closeInfo
  entry.resolveSettled?.()
}

/** Record the gate process exit without waiting for its stdio pipes to close. */
function noteChildExit(ctx, entry, code, signal) {
  entry.exitInfo = { code, signal }
  if (entry.timeoutHandle !== undefined) {
    clearTimeout(entry.timeoutHandle)
    entry.timeoutHandle = undefined
  }
  const groupAlive = entry.groupActive && processGroupAlive(entry.child.pid)
  ctx.processTree?.markLeaderExited(entry.gate.id, groupAlive)
  if (entry.groupActive && !groupAlive) markGroupEmpty(ctx, entry)
  if (isTerminatingEntry(entry)) {
    if (entry.terminationEscalated) armTerminationFallback(ctx, entry)
    maybeSettleEntry(entry)
    return
  }
  armTerminationFallback(ctx, entry)
  const residues = liveDescendantRows(ctx, entry)
  if (entry.groupActive || residues.length > 0) {
    entry.exitCheckPending = true
    trackTermination(ctx, checkNormalExit(ctx, entry))
  } else {
    entry.cleanupComplete = true
    entry.groupActive = false
    ctx.processTree?.removeGate(entry.gate.id)
  }
  maybeSettleEntry(entry)
}

/** Recheck a normal exit after a short drain window, then clean only live residuals. */
function entryClosedOrCleaned(entry) {
  return entry.result !== undefined || entry.cleanupStarted || !entry.exitCheckPending
}

function finishNormalExit(ctx, entry) {
  entry.cleanupComplete = true
  entry.groupActive = false
  ctx.processTree?.removeGate(entry.gate.id)
}

async function checkNormalExit(ctx, entry) {
  try {
    await delay(STOP_POLL_MS)
    if (entryClosedOrCleaned(entry)) return
    const state = await liveAfterNormalExit(ctx, entry)
    if (entryClosedOrCleaned(entry)) return
    entry.exitCheckPending = false
    if (state.group || state.descendants > 0) {
      entry.residualCount = Math.max(state.descendants, state.group ? 1 : 0)
      startCleanup(ctx, entry, true)
    } else {
      finishNormalExit(ctx, entry)
    }
    maybeSettleEntry(entry)
  } finally {
    entry.exitCheckPending = false
    maybeSettleEntry(entry)
  }
}

/**
 * Fresh enumeration is authoritative for normal-exit group liveness: a group
 * holding only zombies is empty. Without enumeration, use the group probe and
 * cached descendants as before.
 */
async function liveAfterNormalExit(ctx, entry) {
  const pid = entry.child.pid
  if (ctx.processTree === undefined) {
    return { group: processGroupAlive(pid), descendants: liveDescendantRows(ctx, entry).length }
  }
  try {
    await ctx.processTree.refresh()
    const group = ctx.processTree.hasGroup(entry.gate.id)
    return { group, descendants: liveDescendantRows(ctx, entry).length }
  } catch (error) {
    warnEnumeration(ctx, entry, `process tree enumeration failed after exit: ${error instanceof Error ? error.message : String(error)}`)
    return { group: processGroupAlive(pid), descendants: liveDescendantRows(ctx, entry).length }
  }
}

/** Record the child close event and settle when cleanup permits. */
function noteChildClose(ctx, entry, code, signal) {
  if (entry.closeInfo !== undefined) return
  clearPipeFallback(entry)
  entry.closeInfo = { code, signal }
  maybeSettleEntry(entry)
}

/** Record a spawn error as a failed gate result. */
function noteChildError(ctx, entry, error) {
  if (entry.result !== undefined) return
  clearEntryTimers(entry)
  entry.errorResult = { code: 1, signal: null, error: error.message }
  entry.cleanupComplete = true
  entry.groupActive = false
  ctx.processTree?.removeGate(entry.gate.id)
  maybeSettleEntry(entry)
}

/** Clear the timeout and pipe-fallback handles for one entry. */
function clearEntryTimers(entry) {
  if (entry.timeoutHandle !== undefined) clearTimeout(entry.timeoutHandle)
  entry.timeoutHandle = undefined
}

function clearPipeFallback(entry) {
  if (entry.terminationFallbackHandle === undefined) return
  clearTimeout(entry.terminationFallbackHandle)
  entry.terminationFallbackHandle = undefined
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
 * Bound how long a gate may keep its output pipes open. Exit status (or an
 * empty process group) supplies the result; the fallback timer destroys the
 * pipes and settles the gate.
 */
function armTerminationFallback(ctx, entry) {
  if (entry.terminationFallbackHandle !== undefined) return
  entry.terminationFallbackHandle = setTimeout(() => {
    entry.terminationFallbackHandle = undefined
    if (entry.exitCheckPending) {
      entry.exitCheckPending = false
      if (entry.result === undefined && !entry.cleanupStarted) {
        const count = liveDescendantRows(ctx, entry).length
        entry.residualCount = Math.max(count, entry.groupActive ? 1 : 0)
        startCleanup(ctx, entry, true)
      }
    }
    if (entry.closeInfo === undefined) {
      if (entry.exitInfo === undefined && !processGroupAlive(entry.child.pid)) {
        entry.exitInfo = { code: entry.child.exitCode, signal: entry.child.signalCode }
      }
      entry.closeInfo = terminationFallbackResult(entry)
      destroyGateStreams(entry)
    }
    maybeSettleEntry(entry)
  }, ctx.timeoutExitFallbackMs)
}

/** The grace used for one gate, preferring an explicit run-level override. */
function graceMsFor(ctx, gate) {
  return ctx.timeoutKillGraceMs ?? cleanupGraceMs(gate)
}

function markGroupEmpty(ctx, entry) {
  if (!entry.groupActive) return
  entry.groupActive = false
  ctx.processTree?.markGroupGone(entry.gate.id)
}

function liveDescendantRows(ctx, entry) {
  return ctx.processTree?.liveDescendantRows(entry.gate.id) ?? []
}

function warnCleanup(ctx, entry, message) {
  ctx.log(`WARN ${entry.gate.id}: ${message}`)
}

function warnEnumeration(ctx, entry, message) {
  if (entry.enumerationWarned) return
  entry.enumerationWarned = true
  warnCleanup(ctx, entry, message)
}

/** Refresh the process tree before a terminating signal; failures keep cached rows. */
async function refreshProcessTree(ctx, entry, phase) {
  if (ctx.processTree === undefined) return false
  try {
    await ctx.processTree.refresh()
    return true
  } catch (error) {
    warnEnumeration(ctx, entry, `process tree enumeration failed ${phase}: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
}

/** Send a signal to verified descendants through a fresh enumeration. */
async function signalDescendants(ctx, entry, signal) {
  if (ctx.processTree === undefined) return 0
  try {
    return await ctx.processTree.signalVerifiedDescendants(entry.gate.id, signal, ctx.killProcess)
  } catch (error) {
    warnEnumeration(ctx, entry, `process tree enumeration failed before ${signal}: ${error instanceof Error ? error.message : String(error)}`)
    return 0
  }
}

/** Signal an owned group through the identity-checked process-tree path. */
function signalGroup(ctx, entry, signal, fresh) {
  if (!entry.groupActive) return false
  if (ctx.processTree === undefined) {
    if (!processGroupAlive(entry.child.pid)) {
      markGroupEmpty(ctx, entry)
      return false
    }
    killGroup(entry.child.pid, signal)
    return true
  }
  if (!ctx.processTree.hasGroup(entry.gate.id)) {
    markGroupEmpty(ctx, entry)
    return false
  }
  const signaled = ctx.processTree.signalGateGroup(entry.gate.id, signal, { fresh, kill: ctx.killProcess })
  if (!ctx.processTree.hasGroup(entry.gate.id)) markGroupEmpty(ctx, entry)
  return signaled
}

/** Wait for the group grace, running the tick before each liveness recheck. */
async function waitForGroupGrace(pid, deadline, onTick) {
  const alive = () => Number.isSafeInteger(pid) && pid > 0 && processGroupAlive(pid)
  while (Date.now() < deadline && alive()) {
    await delay(Math.min(STOP_POLL_MS, Math.max(1, deadline - Date.now())))
    await onTick()
  }
}

function warnSignalFailure(ctx, entry, error) {
  warnCleanup(ctx, entry, `signal failed: ${error instanceof Error ? error.message : String(error)}`)
}

/** Give live descendants their SIGTERM once, then wait out the same grace. */
async function terminateDescendantsInGrace(ctx, entry, deadline, termSent) {
  if (!termSent && liveDescendantRows(ctx, entry).length > 0) {
    await signalDescendants(ctx, entry, 'SIGTERM')
  }
  while (Date.now() < deadline && liveDescendantRows(ctx, entry).length > 0) {
    await delay(Math.min(STOP_POLL_MS, Math.max(1, deadline - Date.now())))
  }
}

/** Confirm the group and every known descendant are gone within the bound. */
async function confirmGone(ctx, entry) {
  const pid = entry.child.pid
  const confirmDeadline = Date.now() + ctx.timeoutExitFallbackMs
  for (;;) {
    if (entry.groupActive && !processGroupAlive(pid)) markGroupEmpty(ctx, entry)
    ctx.processTree?.pruneDead(entry.gate.id)
    const alive = liveDescendantRows(ctx, entry).length
    if (!entry.groupActive && alive === 0 && !entry.enumerationFailed) return true
    if (Date.now() >= confirmDeadline) return false
    await delay(Math.min(STOP_POLL_MS, Math.max(1, confirmDeadline - Date.now())))
  }
}

function markGroupEmptyIfGone(ctx, entry, pid) {
  if (!entry.groupActive) return
  if (ctx.processTree !== undefined) {
    if (!ctx.processTree.hasGroup(entry.gate.id)) markGroupEmpty(ctx, entry)
    return
  }
  if (!processGroupAlive(pid)) markGroupEmpty(ctx, entry)
}

function trySignalGroup(ctx, entry, signal, fresh) {
  if (!entry.groupActive) return
  try {
    signalGroup(ctx, entry, signal, fresh)
  } catch (error) {
    warnSignalFailure(ctx, entry, error)
  }
}

function residualProcessCount(entry, initialLive) {
  return Math.max(initialLive, entry.groupActive ? 1 : 0)
}

/** Refresh the tree, mark the group empty or signal it, and TERM escaped descendants. */
async function startCleanupSignals(ctx, entry, pid) {
  const enumerated = await refreshProcessTree(ctx, entry, 'before cleanup')
  entry.enumerationFailed = !enumerated
  markGroupEmptyIfGone(ctx, entry, pid)
  const initialLive = liveDescendantRows(ctx, entry).length
  entry.residualCount = residualProcessCount(entry, initialLive)
  trySignalGroup(ctx, entry, 'SIGTERM', enumerated)
  if (entry.groupActive || initialLive === 0) return false
  await signalDescendants(ctx, entry, 'SIGTERM')
  return true
}

/** Wait out the group grace and TERM escapers when the group empties mid-grace. */
async function waitGroupGraceForCleanup(ctx, entry, pid, deadline, state) {
  if (!entry.groupActive) return
  try {
    await waitForGroupGrace(pid, deadline, async () => {
      if (!entry.groupActive || processGroupAlive(pid)) return
      markGroupEmpty(ctx, entry)
      if (state.descendantsTermSent || liveDescendantRows(ctx, entry).length === 0) return
      state.descendantsTermSent = true
      await signalDescendants(ctx, entry, 'SIGTERM')
    })
  } catch (error) {
    warnSignalFailure(ctx, entry, error)
  }
}

async function signalGroupAtEscalation(ctx, entry) {
  if (!entry.groupActive) return
  const enumerated = await refreshProcessTree(ctx, entry, 'before SIGKILL')
  if (!entry.groupActive) return
  try {
    signalGroup(ctx, entry, 'SIGKILL', enumerated)
  } catch (error) {
    warnSignalFailure(ctx, entry, error)
  }
}

/**
 * One cleanup path shared by timeout, fail-fast, abort, and normal exit with
 * residual descendants: pre-signal enumeration, SIGTERM, grace, SIGKILL, then
 * bounded confirmation of the group and every known descendant.
 */
async function runCleanup(ctx, entry) {
  const gateId = entry.gate.id
  const pid = entry.child.pid
  const deadline = Date.now() + graceMsFor(ctx, entry.gate)
  const state = {
    descendantsTermSent: await startCleanupSignals(ctx, entry, pid),
  }
  await waitGroupGraceForCleanup(ctx, entry, pid, deadline, state)
  await terminateDescendantsInGrace(ctx, entry, deadline, state.descendantsTermSent)
  entry.terminationEscalated = true
  armTerminationFallback(ctx, entry)
  await signalGroupAtEscalation(ctx, entry)
  await signalDescendants(ctx, entry, 'SIGKILL')
  const confirmed = await confirmGone(ctx, entry)
  if (confirmed) {
    entry.groupActive = false
    ctx.processTree?.removeGate(gateId)
  }
  return { confirmed }
}

/** Start one cleanup task and record its outcome before settlement. */
function startCleanup(ctx, entry, normal) {
  if (entry.cleanupStarted) return
  entry.cleanupStarted = true
  entry.exitCheckPending = false
  const task = (async () => {
    try {
      const { confirmed } = await runCleanup(ctx, entry)
      entry.cleanupComplete = true
      if (!confirmed) {
        entry.cleanupFailed = true
        entry.child.unref?.()
        warnCleanup(ctx, entry, `residual processes did not exit within ${String(ctx.timeoutExitFallbackMs)}ms`)
        return
      }
      if (normal) {
        const count = Math.max(entry.residualCount, 1)
        warnCleanup(ctx, entry, `cleaned ${String(count)} residual process group or descendant(s) after exit`)
      }
    } catch (error) {
      entry.cleanupComplete = true
      entry.cleanupFailed = true
      entry.child.unref?.()
      warnCleanup(ctx, entry, `cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      maybeSettleEntry(entry)
    }
  })()
  trackTermination(ctx, task)
}

/** Start one shared termination sequence for a gate group. */
function beginTermination(ctx, entry) {
  if (entry.terminationStarted) return
  entry.terminationStarted = true
  entry.endpoint?.close().catch(() => { entry.cleanupFailed = true })
  startCleanup(ctx, entry, false)
}

/** Remove any leftover registered work after a gate already settled normally. */
export function terminateGateGroup(ctx, entry) {
  if (entry.cleanupStarted || entry.cleanupComplete) return
  startCleanup(ctx, entry, false)
}

/** Start one gate's timeout clock, sharing the fail-fast termination path. */
function armGateTimeout(ctx, entry) {
  const timeoutMs = entry.gate.timeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return
  entry.timeoutHandle = setTimeout(() => {
    if (entry.result !== undefined || entry.interrupted || entry.timedOut) return
    entry.timeoutHandle = undefined
    entry.timedOut = true
    ctx.log(`TIMEOUT ${entry.gate.id} after ${String(timeoutMs)}ms`)
    beginTermination(ctx, entry)
  }, Math.max(0, Math.floor(entry.deadline - performance.now())))
}

/** Signal number for a termination signal name. */
export function signalNumber(signal) {
  return SIGNAL_NUMBERS[signal] ?? 15
}
