/**
 * Gate process management: the machine lock, process groups, spawning,
 * output capture, timeouts, and termination.
 *
 * Every gate runs in its own process group (`detached: true`), so one signal to
 * `-pid` reaches the npm process, the gate script, and every grandchild that
 * stayed in the group. Timeout, fail-fast, and job cancellation share one
 * SIGTERM -> grace -> SIGKILL sequence; only the runner acquires the
 * machine-wide heavy lock through `scripts/dev/heavy-lock.mjs`.
 */

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_LOCK_WAIT_SECONDS = 3600
/** Grace between SIGTERM and SIGKILL for a cancelled lock waiter. */
export const LOCK_CANCEL_GRACE_MS = 2_000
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
const LOCK_SCRIPT = fileURLToPath(new URL('../../scripts/dev/heavy-lock.mjs', import.meta.url))
/**
 * The idle child the heavy-lock wrapper holds for the run: it prints one line
 * when the lock is acquired and exits when the runner closes its stdin, which
 * releases the lock even if this process dies.
 */
const LOCK_HOLD_SCRIPT = "process.stdout.write('LOCKED\\n');process.stdin.resume();process.stdin.on('end', () => process.exit(0))"

const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
const STOP_POLL_MS = 50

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

/** Whether any process still belongs to the group led by `pid`. */
export function processGroupAlive(pid) {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return /** @type {{code?: string}} */ (error).code === 'EPERM'
  }
}

/**
 * Terminate one gate's process group with SIGTERM, grace, then SIGKILL.
 *
 * The liveness probe observes grandchildren even after the group leader exits;
 * an already-empty group returns immediately instead of holding the runner for
 * the full grace, and an empty group skips SIGKILL so a recycled pid is safe.
 *
 * @param {number|undefined} pid Process group leader pid.
 * @param {number} graceMs Time between SIGTERM and SIGKILL.
 * @returns {Promise<void>}
 */
export async function terminateProcessGroup(pid, graceMs) {
  const alive = () => Number.isSafeInteger(pid) && pid > 0 && processGroupAlive(pid)
  if (!alive()) return
  let failure
  try {
    killGroup(pid, 'SIGTERM')
  } catch (error) {
    failure = error
  }
  const deadline = Date.now() + graceMs
  while (Date.now() < deadline && alive()) {
    await delay(Math.min(STOP_POLL_MS, Math.max(1, deadline - Date.now())))
  }
  try {
    if (alive()) killGroup(pid, 'SIGKILL')
  } catch (error) {
    failure ??= error
  }
  if (failure !== undefined) throw failure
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

/**
 * Take the machine-wide heavy lock through `scripts/dev/heavy-lock.mjs` and keep
 * it until the returned release is called.
 *
 * @param {{cwd: string, env: object, waitSeconds: number, signal?: AbortSignal}} options Lock options.
 * @returns {Promise<{queueMs: number, release: () => Promise<void>}>} Held lock and its queue time.
 */
export function acquireMachineLock({ cwd, env, waitSeconds, signal }) {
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

/** Take the machine lock once, if it is needed and not already held. */
export function requestLock(ctx) {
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

/** Abort a lock waiter so its child exits and nextSettle wakes. */
export function cancelLockAcquisition(ctx) {
  if (ctx.lock.acquiring !== null && ctx.lock.abort !== null) ctx.lock.abort.abort()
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

/**
 * Start one gate process, record its queue time, and enqueue its settle promise.
 *
 * `beforeSpawn` runs after `startedAtMs` and `queueMs` are sampled and before
 * the child starts, so reuse-key hashing stays out of the queue-time field.
 */
export function startGate(ctx, gate, beforeSpawn = () => {}) {
  const record = ctx.records.get(gate.id)
  record.attempts += 1
  const startedAtMs = Date.now()
  const readyAtMs = ctx.readyAt.get(gate.id)
  record.queueMs = readyAtMs === undefined ? 0 : startedAtMs - readyAtMs
  const args = gate.args.map((arg) => arg.replaceAll('{base}', ctx.base).replaceAll('{runId}', ctx.runId))
  const commandLine = [...Object.entries(gate.env).map(([name, value]) => `${name}=${value}`), gate.command, ...args].join(' ')
  const childEnv = { ...ctx.env, ...gate.env, DSH_GATE_RUN: ctx.runId, DSH_SUMMARY_DIR: ctx.summaryDir }
  delete childEnv.GITHUB_STEP_SUMMARY
  if (ctx.lock.held) childEnv.DSH_HEAVY_LOCK_HELD = '1'
  beforeSpawn()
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

/** The grace used for one gate, preferring an explicit run-level override. */
function graceMsFor(ctx, gate) {
  return ctx.timeoutKillGraceMs ?? cleanupGraceMs(gate)
}

/** Start one shared SIGTERM -> grace -> SIGKILL termination for a gate group. */
function beginTermination(ctx, entry) {
  if (entry.terminationStarted) return
  entry.terminationStarted = true
  const termination = terminateProcessGroup(entry.child.pid, graceMsFor(ctx, entry.gate))
    .catch((error) => ctx.log(`WARN terminate ${entry.gate.id}: ${error.message}`))
    .finally(() => {
      entry.terminationEscalated = true
      armTerminationFallback(ctx, entry)
      entry.checkSettled?.()
    })
  trackTermination(ctx, termination)
}

/** Terminate the failed gate's leftover process group after it settled. */
export function terminateGateGroup(ctx, entry) {
  trackTermination(ctx, terminateProcessGroup(entry.child.pid, graceMsFor(ctx, entry.gate))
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
