/**
 * Each gate owns a detached process group. Timeout, fail-fast and signals
 * share cleanup for the group and descendants tracked by process-tree.mjs.
 */

import { UNIT, BROWSER, LAYER, prepareCoverageEndpoint, COVERAGE_CONTROL as CONTROL, coverageIpc, sendCoverageMessage, captureBrowserLaunch, browserProcesses, trackMembers, resourceAlive, sameResource as sameIdentity, verifiedUnitTargets, recordMembers, liveRow, registerResource, closeResourceRegistration, verifiedParent } from './coverage-bundle.mjs'
import { createProcessTree } from './process-tree.mjs'
import { DEFAULT_GATE_CLEANUP_BUDGET_MS } from './graph.mjs'
import { setTimeout as sleep } from 'node:timers/promises'

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { isLiveEntry, setLiveEnvironment } from '../../scripts/lib/live-runner.mjs'
import { checkDeadline, deadlineValue } from '../../scripts/lib/build-record.mjs'

/**
 * Leave time for browser close and event-loop work after the host cleanup budget.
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
  delete childEnv.DSH_COVERAGE_CLAIM
  delete childEnv.DSH_COVERAGE_PARTICIPANTS
  delete childEnv.DSH_COVERAGE_SOURCES
  delete childEnv.DSH_COVERAGE_ATTEMPT
  delete childEnv.DSH_COVERAGE_RUN
  delete childEnv.DSH_COVERAGE_NESTED
  if ([UNIT, BROWSER, LAYER].includes(gate.id)) {
    childEnv.DSH_COVERAGE_ATTEMPT = ctx.records.get(gate.id).coverageAttempt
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
  if (endpoint?.activate) child.once('spawn', () => endpoint.activate(entry))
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

function settleLiveEndpoint(ctx, entry) {
  if (entry.endpointClosing || !(entry.errorResult ?? entry.closeInfo)) return
  entry.endpointClosing = true
  entry.endpoint.waitForEnd().then(() => entry.endpoint.close()).then(() => {
    if (!entry.endpoint.completed) entry.cleanupFailed = true
  }, () => {
    entry.cleanupFailed = true
  }).finally(() => {
    if (isLiveEntry(entry.gate) && performance.now() >= entry.deadline) timeoutGate(ctx, entry)
    entry.endpoint = undefined
    maybeSettleEntry(ctx, entry)
  })
}

/** Resolve the settlement promise once both status and cleanup requirements hold. */
function maybeSettleEntry(ctx, entry) {
  if (entry.result !== undefined) return
  if (entry.endpoint) return settleLiveEndpoint(ctx, entry)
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

function clearGateDeadline(entry) {
  if (entry.timeoutHandle !== undefined) clearTimeout(entry.timeoutHandle)
  entry.timeoutHandle = undefined
}

function checkExitDeadline(ctx, entry) {
  if (performance.now() >= entry.deadline) timeoutGate(ctx, entry)
  // Live confirmation still needs EOF after the leader exits.
  if (!isLiveEntry(entry.gate) || entry.endpoint?.completed) clearGateDeadline(entry)
}

function noteChildExit(ctx, entry, code, signal) {
  entry.endpoint?.revoke?.()
  entry.exitInfo = { code, signal }
  checkExitDeadline(ctx, entry)
  const groupAlive = entry.groupActive && processGroupAlive(entry.child.pid)
  ctx.processTree?.markLeaderExited(entry.gate.id, groupAlive)
  if (entry.groupActive && !groupAlive) markGroupEmpty(ctx, entry)
  if (isTerminatingEntry(entry)) {
    if (entry.terminationEscalated) armTerminationFallback(ctx, entry)
    maybeSettleEntry(ctx, entry)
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
  maybeSettleEntry(ctx, entry)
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
    maybeSettleEntry(ctx, entry)
  } finally {
    entry.exitCheckPending = false
    maybeSettleEntry(ctx, entry)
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
  entry.endpoint?.revoke?.()
  if (entry.closeInfo !== undefined) return
  if (!isLiveEntry(entry.gate) || entry.endpoint?.completed) clearPipeFallback(entry)
  entry.closeInfo = { code, signal }
  maybeSettleEntry(ctx, entry)
}

/** Record a spawn error as a failed gate result. */
function noteChildError(ctx, entry, error) {
  entry.endpoint?.revoke?.()
  if (entry.result !== undefined) return
  clearGateDeadline(entry)
  entry.errorResult = { code: 1, signal: null, error: error.message }
  entry.cleanupComplete = true
  entry.groupActive = false
  ctx.processTree?.removeGate(entry.gate.id)
  maybeSettleEntry(ctx, entry)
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

/** Treat a missing live EOF as a cleanup failure unless the gate deadline won. */
function expireLiveConfirmation(ctx, entry) {
  if (!isLiveEntry(entry.gate) || !entry.endpoint || entry.endpoint.completed) return
  if (performance.now() >= entry.deadline) timeoutGate(ctx, entry)
  else entry.cleanupFailed = true
  beginTermination(ctx, entry)
}

/** Bound the wait for pipes held by descendants after the leader exits. */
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
    expireLiveConfirmation(ctx, entry)
    maybeSettleEntry(ctx, entry)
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
      maybeSettleEntry(ctx, entry)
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

function timeoutGate(ctx, entry) {
  if (entry.result !== undefined || entry.terminationStarted || isTerminatingEntry(entry)) return
  clearGateDeadline(entry)
  entry.timedOut = true
  ctx.log(`TIMEOUT ${entry.gate.id} after ${String(entry.gate.timeoutMs)}ms`)
  beginTermination(ctx, entry)
}

/** Start one gate's timeout clock, sharing the fail-fast termination path. */
function armGateTimeout(ctx, entry) {
  const timeoutMs = entry.gate.timeoutMs
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) return
  entry.timeoutHandle = setTimeout(() => timeoutGate(ctx, entry), Math.max(0, Math.ceil(entry.deadline - performance.now())))
}

/** Signal number for a termination signal name. */
export function signalNumber(signal) {
  return SIGNAL_NUMBERS[signal] ?? 15
}

// A nested lane owns its child, independently of the gate scheduler.
const COVERAGE_GRACE = cleanupGraceMs({ cleanupBudgetMs: DEFAULT_GATE_CLEANUP_BUDGET_MS })
const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP']

function localDeadline(value) {
  if (value === undefined) return Infinity
  return performance.now() + Number(BigInt(value) - process.hrtime.bigint()) / 1e6
}

function remainingMs(deadline) {
  return Math.max(0, deadline - performance.now())
}

function coverageControl({ timeout, deadlineNs, nested, parent, ref }) {
  const deadline = Math.min(performance.now() + (timeout ?? Infinity), localDeadline(deadlineNs), parent?.deadline ?? Infinity)
  const controller = new AbortController()
  const control = { signal: controller.signal, deadline, stopAt: Infinity }
  const ipc = nested && ref ? coverageIpc(ref, control, COVERAGE_GRACE, TIMEOUT_EXIT_FALLBACK_MS) : null
  control.relay = ipc?.relay ?? parent?.relay
  const stop = (error, start = performance.now()) => {
    control.stopAt = Math.min(start, control.stopAt, deadline)
    controller.abort(error)
  }
  control.cancel = stop
  return { control, stop, ipc }
}

function watchCoverageControl({ control, stop }, { parent, nested }) {
  const cancel = () => stop(new Error('coverage child cancelled'))
  const forward = () => stop(parent.signal.reason, parent.stopAt)
  if (parent?.signal.aborted) forward()
  parent?.signal.addEventListener('abort', forward, { once: true })
  const receive = message => {
    if (message?.channel !== CONTROL) return
    if (control.terminalAck) {
      process.exitCode = 1
      stop(new Error('unexpected coverage IPC after terminal acknowledgement'))
    } else if (message.type === 'cancel') {
      stop(new Error('coverage child cancelled'), localDeadline(message.started))
    }
  }
  const timer = Number.isFinite(control.deadline) ? setTimeout(() => {
    stop(new Error('coverage child timed out'), control.deadline)
  }, remainingMs(control.deadline)) : null
  for (const signal of STOP_SIGNALS) process.on(signal, cancel)
  const lost = () => {
    process.exitCode = 1
    stop(new Error('coverage IPC disconnected'))
  }
  const onError = error => {
    process.exitCode = 1
    stop(error)
  }
  if (nested) {
    process.on('message', receive)
    process.on('disconnect', lost)
    process.on('error', onError)
    if (!process.connected) lost()
  }
  return finished => {
    clearTimeout(timer)
    parent?.signal.removeEventListener('abort', forward)
    for (const signal of STOP_SIGNALS) process.off(signal, cancel)
    const release = () => {
      process.off('message', receive)
      process.off('disconnect', lost)
      process.off('error', onError)
    }
    if (finished) process.once('exit', release)
    else release()
  }
}

export async function withCoverageControl(options, operation) {
  const scope = coverageControl(options)
  const unwatch = watchCoverageControl(scope, options)
  let finished = false
  try {
    checkDeadline(scope.control.deadline, scope.control.signal)
    const result = await operation(scope.control)
    if (scope.ipc && !process.exitCode) {
      await scope.ipc.finish()
      finished = true
    }
    return result
  } finally {
    unwatch(finished)
  }
}

function onlyOwnedMembers(rows, root) {
  return rows.every(row => row.stat.startsWith('Z') || row.pgid !== root.pgid || sameIdentity(row, root))
}

function registerChild(child, rows) {
  const root = liveRow(rows, child.pid)
  if (!root || root.ppid !== process.pid || root.pgid !== child.pid || child.exitCode !== null || child.signalCode !== null) {
    throw new Error('coverage child identity unavailable')
  }
  return root
}

function confirmChild(child, root, rows) {
  return child.exitCode === null && child.signalCode === null && sameIdentity(liveRow(rows, child.pid), root)
}

function captureChildOutput(child, maxBuffer, stop) {
  const streams = { stdout: [], stderr: [] }
  if (!maxBuffer) return streams
  for (const [name, chunks] of Object.entries(streams)) {
    let size = 0
    child[name].on('data', chunk => {
      size += chunk.length
      if (size > maxBuffer) stop(new Error('coverage child output limit exceeded'))
      else chunks.push(chunk)
    })
  }
  return streams
}

function waitUntil(task, deadline) {
  const controller = new AbortController()
  const timer = sleep(remainingMs(deadline), undefined, { signal: controller.signal })
  return Promise.race([task, timer]).finally(() => controller.abort())
}

function deadlineRace(task, deadline, reason) {
  const controller = new AbortController()
  const timer = sleep(remainingMs(deadline), undefined, { signal: controller.signal }).then(() => {
    throw new Error(reason)
  })
  return Promise.race([task, timer]).finally(() => controller.abort())
}

function ownedHost(child, root, rows) {
  if (!confirmChild(child, root, rows)) throw new Error('coverage host ownership lost')
  return root
}

async function terminateHost(child, root, tree, exit, graceMs, deadline) {
  if (child.exitCode !== null || child.signalCode !== null) return
  ownedHost(child, root, await tree.refresh())
  child.kill('SIGTERM')
  const escalate = Math.min(deadline - TIMEOUT_EXIT_FALLBACK_MS, performance.now() + graceMs)
  await waitUntil(exit, escalate)
  if (child.exitCode === null && child.signalCode === null) {
    const rows = await deadlineRace(tree.refresh(), deadline - TIMEOUT_EXIT_FALLBACK_MS, 'coverage host verification timed out')
    if (child.exitCode !== null || child.signalCode !== null) return
    ownedHost(child, root, rows)
    if (!onlyOwnedMembers(rows, root)) throw new Error('coverage host group unconfirmed')
    child.kill('SIGKILL')
    await deadlineRace(exit, deadline, 'coverage host exit unconfirmed')
  }
}

function hostOwner(slot, register, control) {
  const tree = createProcessTree()
  let root
  let child
  let exit
  return {
    reserve: () => register(slot, 'reserve'),
    async start(handle) {
      child = handle
      exit = new Promise(resolve => child.once('exit', resolve))
      root = registerChild(child, await tree.refresh())
      await register(slot, 'started', child.pid)
    },
    async stop(graceMs, forceDeadline) {
      if (!root || !child) throw new Error('coverage host launch unconfirmed')
      const deadline = Math.min(forceDeadline ?? Infinity, control.stopAt + graceMs * 2, performance.now() + graceMs * 2)
      await terminateHost(child, root, tree, exit, graceMs, deadline)
      const rows = await deadlineRace(tree.refresh(), deadline, 'coverage host confirmation timed out')
      if (rows.some(row => !row.stat.startsWith('Z') && row.pgid === root.pgid)) throw new Error('coverage host group still active')
      await register(slot, 'closed')
    },
  }
}

function chromiumOwner(register) {
  let resource
  let child
  let duplicate = false
  let exited = false
  let closed = false
  const tree = createProcessTree({
    onSample: rows => { if (resource) trackMembers(resource, rows) },
    log: () => { if (resource) resource.unknown = true },
  })
  function capture(handle) {
    if (child) {
      duplicate = true
      return
    }
    child = handle
    child.once('exit', () => { exited = true })
    child.once('close', () => { closed = true })
  }
  async function verify(browser) {
    if (!child || duplicate) throw new Error('Chromium launch unconfirmed')
    const { pid, pids } = await browserProcesses(browser)
    const rows = await tree.refresh()
    const owner = registerChild(child, rows)
    if (owner.pid !== pid || resource && !sameIdentity(owner, resource.owner)) throw new Error('Chromium identity mismatch')
    resource ??= { owner, members: new Map() }
    trackMembers(resource, rows)
    if (pids.some(id => id !== pid && !resource.members.has(id))) throw new Error('Chromium member unconfirmed')
  }
  return {
    reserve: () => register('chromium', 'reserve'),
    launch: run => captureBrowserLaunch(run, capture),
    async start(browser) {
      await verify(browser)
      await register('chromium', 'started', child.pid)
      tree.start()
    },
    async beforeClose(browser) {
      try {
        await verify(browser)
      } catch (error) {
        if (resource) resource.unknown = true
        throw error
      }
    },
    async closed() {
      tree.stop()
      const rows = await tree.refresh()
      if (!resource || !exited || !closed || resourceAlive(resource, rows)) throw new Error('Chromium exit unconfirmed')
      await register('chromium', 'closed')
    },
    dispose: () => tree.stop(),
  }
}

export function coverageResources(attempt, control) {
  const register = control.relay
  return { host: slot => hostOwner(slot, register, control), browser: chromiumOwner(register) }
}

function childRegistration(state, message, rows) {
  const { child, resources, root } = state
  if (!confirmChild(child, root, rows) || !state.endpoint.completed) throw new Error('unverified coverage owner')
  const { slot, phase, pid } = message
  if (phase === 'reserve') {
    if (resources.has(slot)) throw new Error('duplicate coverage resource')
    resources.set(slot, { phase })
    return
  }
  if (phase === 'started') {
    const parent = verifiedParent(root, resources, message.parentSlot, rows)
    return registerResource(resources, slot, pid, parent, rows)
  }
  if (phase === 'closed') return closeResourceRegistration(resources, slot, rows)
  throw new Error('invalid coverage resource phase')
}

function confirmTerminal(state, rows) {
  if (state.failure || !state.endpoint.completed || state.resources.size || !confirmChild(state.child, state.root, rows)) {
    throw new Error('coverage IPC terminal unconfirmed')
  }
  state.terminal = true
}

function observeChildResources(state, options, stop) {
  const { child } = state
  let sequence = 0
  child.on('message', message => {
    if (message?.channel !== CONTROL) return
    if (message.runId !== options.runId || message.attemptId !== options.attemptId || message.sequence !== ++sequence) {
      stop(new Error('wrong coverage resource registration'))
      return
    }
    const accept = async () => {
      const rows = await state.refresh()
      if (state.unobserved) throw new Error('coverage child enumeration unconfirmed')
      if (state.terminal) throw new Error('unexpected coverage IPC after terminal')
      if (message.type === 'terminal') {
        confirmTerminal(state, rows)
      } else {
        if (message.type !== 'resource') throw new Error('invalid coverage IPC message')
        childRegistration(state, message, rows)
        if (state.relay) await state.relay(message.slot, message.phase, message.pid, 'browser-child')
      }
      if (state.unobserved) throw new Error('coverage child enumeration unconfirmed')
      await sendCoverageMessage(child, { channel: CONTROL, type: 'ack', sequence: message.sequence })
    }
    state.registrations = state.registrations.then(accept).catch(stop)
  })
}

function childLifecycle(child, endpoint, control, options) {
  const resources = new Map()
  const failObservation = cause => {
    state.unobserved = true
    const error = new Error('coverage child enumeration failed', { cause })
    state.cancel(error)
    return error
  }
  const tree = createProcessTree({
    log: () => failObservation(),
    onSample: rows => {
      try { recordMembers(resources, rows) }
      catch (cause) { failObservation(cause) }
    },
  })
  const state = { child, endpoint, tree, resources, registrations: Promise.resolve(), relay: control.relay }
  state.refresh = async () => {
    try {
      return await tree.refresh()
    } catch (cause) {
      throw failObservation(cause)
    }
  }
  const stop = error => {
    if (state.failure) return
    state.failure = error
    state.started = Math.min(control.stopAt, state.disconnected ?? Infinity, performance.now(), control.deadline)
    endpoint.revoke()
    state.closing = endpoint.close().catch(cause => { state.closeError = cause })
    state.stop.resolve()
  }
  state.cancel = stop
  state.stop = Promise.withResolvers()
  state.exited = Promise.withResolvers()
  state.closed = Promise.withResolvers()
  child.on('error', error => {
    stop(error)
    if (!child.pid) state.exited.resolve()
  })
  child.once('disconnect', () => {
    if (state.exit || state.failure) return
    const error = new Error('coverage IPC disconnected before exit')
    if (!state.terminal) return stop(error)
    state.disconnected = performance.now()
    state.disconnectTimer = setTimeout(() => stop(error), TIMEOUT_EXIT_FALLBACK_MS)
  })
  child.once('exit', (code, signal) => {
    clearTimeout(state.disconnectTimer)
    state.exit = { code, signal }
    endpoint.revoke()
    state.exited.resolve()
  })
  child.once('close', () => state.closed.resolve())
  state.output = captureChildOutput(child, options.maxBuffer, stop)
  const cancel = () => stop(control.signal.reason)
  control.signal.addEventListener('abort', cancel, { once: true })
  state.dispose = () => {
    control.signal.removeEventListener('abort', cancel)
    clearTimeout(state.disconnectTimer)
    tree.stop()
  }
  endpoint.attach(() => stop(new Error('coverage child authorization expired')))
  observeChildResources(state, options, stop)
  return state
}

async function signalOwnedChild(state, signal, deadline) {
  if (state.exit || !state.root) return
  const rows = await deadlineRace(state.refresh?.() ?? state.tree.refresh(), deadline, 'coverage child identity check timed out')
  if (state.exit) return
  if (!confirmChild(state.child, state.root, rows)) throw new Error('coverage child ownership lost')
  // A TERM handler can spawn a new worker after the first sample.
  if (state.resource && signal === 'SIGKILL') signalVerifiedMembers(state.resource, rows, signal)
  state.child.kill(signal)
}

async function stopCoverageChild(state) {
  const end = state.started + COVERAGE_GRACE
  const escalate = end - TIMEOUT_EXIT_FALLBACK_MS
  if (!state.exit && state.root) {
    if (state.child.connected) {
      sendCoverageMessage(state.child, { channel: CONTROL, type: 'cancel', started: deadlineValue(state.started) })
        .catch(error => { state.closeError ??= error })
    }
    await signalOwnedChild(state, 'SIGTERM', escalate)
  }
  if (!state.exit) {
    const sampleAt = state.resource
      ? state.started + DEFAULT_GATE_CLEANUP_BUDGET_MS
      : escalate - TIMEOUT_EXIT_FALLBACK_MS
    await waitUntil(state.exited.promise, sampleAt)
    if (!state.exit) await signalOwnedChild(state, 'SIGKILL', escalate)
  }
  await deadlineRace(state.exited.promise, end, 'coverage child exit unconfirmed')
}

async function signalUnitMembers(state, signal, deadline) {
  const rows = await deadlineRace(state.tree.refresh(), deadline, 'coverage unit ownership unconfirmed')
  if (state.exit || !confirmChild(state.child, state.root, rows)) return false
  return signalVerifiedMembers(state.resource, rows, signal)
}

function signalVerifiedMembers(resource, rows, signal) {
  const members = verifiedUnitTargets(resource, rows)
  for (const pid of members) {
    try { process.kill(pid, signal) }
    catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  return members.length > 0
}

async function stopUnit(state, control) {
  const end = control.stopAt + COVERAGE_GRACE
  const escalate = end - TIMEOUT_EXIT_FALLBACK_MS
  if (!state.root || !await signalUnitMembers(state, 'SIGTERM', escalate)) {
    state.started = control.stopAt
    return stopCoverageChild(state)
  }
  await waitUntil(state.exited.promise, control.stopAt + DEFAULT_GATE_CLEANUP_BUDGET_MS)
  if (!state.exit) {
    await signalUnitMembers(state, 'SIGKILL', escalate)
    await signalOwnedChild(state, 'SIGTERM', escalate)
    await waitUntil(state.exited.promise, escalate - TIMEOUT_EXIT_FALLBACK_MS)
  }
  if (!state.exit) await signalOwnedChild(state, 'SIGKILL', escalate)
  await deadlineRace(state.exited.promise, end, 'coverage unit exit unconfirmed')
}

async function settleUnit(state, control) {
  if (!state.exit && control.signal.aborted) await stopUnit(state, control)
  const end = Math.min(control.stopAt, control.deadline, performance.now()) + COVERAGE_GRACE
  await closeCoveragePipes(state, end)
  const rows = await deadlineRace(state.tree.refresh(), end, 'coverage unit exit unconfirmed')
  if (!state.root || resourceAlive(state.resource, rows)) throw new Error('coverage unit resources unconfirmed')
}

async function registerUnit(state, control, slot) {
  const { child } = state
  const rows = await state.tree.refresh()
  const root = liveRow(rows, child.pid)
  if (!root || root.ppid !== process.pid || root.pgid !== liveRow(rows, process.pid)?.pgid) {
    throw new Error('coverage unit identity unavailable')
  }
  state.root = root
  state.resource = { owner: root, members: new Map() }
  trackMembers(state.resource, rows)
  state.tree.start()
  await control.relay?.(slot, 'started', child.pid)
}

export async function superviseUnit(control, child, slot) {
  const state = { child, exited: Promise.withResolvers(), closed: Promise.withResolvers() }
  const stopped = Promise.withResolvers()
  const cancel = () => stopped.resolve()
  state.tree = createProcessTree({
    onSample: rows => { if (state.resource) trackMembers(state.resource, rows) },
    log: () => control.cancel(new Error('coverage unit enumeration failed')),
  })
  child.once('exit', () => {
    state.exit = true
    state.exited.resolve()
  })
  child.once('close', () => state.closed.resolve())
  child.once('error', control.cancel)
  control.signal.addEventListener('abort', cancel, { once: true })
  try {
    await registerUnit(state, control, slot).catch(control.cancel)
    if (!control.signal.aborted) await Promise.race([state.exited.promise, stopped.promise])
    await settleUnit(state, control)
    await control.relay?.(slot, 'closed')
    control.signal.throwIfAborted()
  } catch (error) {
    control.cancel(error)
    destroyGateStreams(state)
    if (!state.exit) child.unref()
    throw error
  } finally {
    state.tree.stop()
    control.signal.removeEventListener('abort', cancel)
  }
}

async function closeCoveragePipes(state, end) {
  try {
    await deadlineRace(state.closed.promise, Math.min(end, performance.now() + TIMEOUT_EXIT_FALLBACK_MS), 'coverage child pipes remained open')
  } catch (error) {
    destroyGateStreams(state)
    throw error
  }
}

async function confirmCoverageExit(state, end) {
  state.tree.stop()
  await deadlineRace(state.registrations, end, 'coverage resource registration incomplete')
  const rows = await deadlineRace(state.refresh(), end, 'coverage exit confirmation timed out')
  if (state.unobserved || state.resources.size || rows.some(row => !row.stat.startsWith('Z') && row.pgid === state.child.pid)) {
    throw new Error('coverage child resources remain unconfirmed')
  }
  if (state.closeError) throw state.closeError
}

async function settleCoverageChild(state, end) {
  if (state.failure && !state.exit && state.child.pid) {
    await stopCoverageChild(state).catch(error => { state.closeError ??= error })
    await deadlineRace(state.exited.promise, end, 'coverage child exit unconfirmed')
  }
  const closed = state.closing ?? state.endpoint.close()
  await deadlineRace(Promise.all([closed, closeCoveragePipes(state, end)]), end, 'coverage child cleanup timed out')
  await confirmCoverageExit(state, end)
}

async function finishCoverageChild(state, control) {
  await Promise.race([state.exited.promise, state.stop.promise])
  const end = Math.min(state.started ?? performance.now(), control.stopAt, control.deadline) + COVERAGE_GRACE
  try {
    await settleCoverageChild(state, end)
  } catch (error) {
    destroyGateStreams(state)
    if (!state.failure) throw error
    throw new Error(state.failure.message + '; ' + error.message, { cause: error })
  }
  if (state.failure) throw state.failure
  checkDeadline(control.deadline, control.signal)
  if (state.exit.code === 0 && !state.terminal) throw new Error('coverage IPC terminal missing')
  if (state.terminal && state.exit.code !== 0) throw new Error('coverage IPC disconnected before successful exit')
  return { status: state.exit.code, signal: state.exit.signal,
    stdout: Buffer.concat(state.output.stdout).toString(), stderr: Buffer.concat(state.output.stderr).toString() }
}

async function confirmCoverageStartup(state, control) {
  const { child } = state
  state.root = registerChild(child, await state.refresh())
  await control.relay?.('browser-child', 'started', child.pid)
  state.tree.start()
  checkDeadline(control.deadline, control.signal)
  if (state.failure || state.exit || !child.connected) throw new Error('coverage child startup interrupted')
  state.endpoint.release()
}

async function launchCoverageChild(options, control, endpoint, entry) {
  const { cwd, args, env, maxBuffer } = options
  await control.relay?.('browser-child', 'reserve')
  checkDeadline(control.deadline, control.signal)
  // Accept early requests, but wait for verified ownership before issuing a grant.
  endpoint.checkStartup()
  endpoint.activate(entry)
  const child = spawn(process.execPath, args, {
    cwd, env: { ...env, ...endpoint.environment }, detached: true,
    stdio: maxBuffer ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const state = childLifecycle(child, endpoint, control, options)
  try {
    await confirmCoverageStartup(state, control).catch(state.cancel)
    const outcome = await finishCoverageChild(state, control)
    await control.relay?.('browser-child', 'closed')
    return outcome
  } finally {
    state.dispose()
    if (child.connected) child.disconnect()
    if (!state.exit) child.unref()
  }
}

export async function runCoverageChild(options) {
  const { cwd, runId, gateId, attemptId, nested, timeout, control } = options
  const deadline = Math.min(control?.deadline ?? Infinity, performance.now() + timeout)
  const gate = { id: gateId }
  const entry = { gate }
  const ctx = {
    cwd, runId, mode: 'nested', nested, onClaim: options.onClaim, coverageAttempt: attemptId, records: new Map(),
    running: new Map([[gateId, entry]]), buildAbort: new AbortController(),
  }
  const invoke = async owner => {
    const endpoint = await prepareCoverageEndpoint(ctx, gate, deadline)
    try {
      endpoint.checkStartup()
      checkDeadline(deadline, owner.signal)
      return await launchCoverageChild(options, owner, endpoint, entry)
    } finally {
      await endpoint.close()
    }
  }
  return withCoverageControl({ timeout, parent: control }, invoke)
}
