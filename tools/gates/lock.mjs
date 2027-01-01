/**
 * Machine-wide heavy lock acquisition for the gate runner.
 *
 * Only the runner takes the lock, by spawning the independent holder script
 * directly; the holder itself acquires, guards, and deletes the lock record. The
 * lock module keeps target registration, cancellation, and release plumbing.
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { probeTargetAlive } from '../../scripts/dev/heavy-lock.mjs'
import { TIMEOUT_EXIT_FALLBACK_MS } from './process.mjs'

export const DEFAULT_LOCK_WAIT_SECONDS = 3600
/** Grace between SIGTERM and SIGKILL for a cancelled lock waiter. */
export const LOCK_CANCEL_GRACE_MS = 2_000
/**
 * The holder child runs in its own file: it acquires the lock itself, prints
 * `LOCKED` once acquired, accepts `group <pgid>` and `pid <pid>` target
 * registrations on stdin, and deletes the lock only after stdin closes or a
 * termination signal arrives and every registered target is gone.
 */
const LOCK_HOLDER_SCRIPT = fileURLToPath(new URL('../../scripts/dev/heavy-lock-holder.mjs', import.meta.url))
/** Maximum residual targets named in one retention warning. */
const MAX_WARN_TARGETS = 20

const lockObserver = Symbol('test lock observer')

/** Explicit opt-in for the lock tests. Ordinary onReady callbacks keep three pipes. */
export function withLockObserver(onReady, onEvent) {
  return Object.assign(() => onReady(), { [lockObserver]: onEvent })
}

function observeHolder(child, onEvent, onError) {
  if (!onEvent) return () => {}
  let closed = false
  const publish = (event) => {
    try {
      onEvent(event, () => child.disconnect())
    } catch (error) {
      onError(error)
    }
  }
  const onMessage = (event) => {
    if (event?.pid !== child.pid || typeof event.type !== 'string') {
      onError(new Error('invalid lock observer event'))
      return
    }
    publish(event)
  }
  const onDisconnect = () => {
    if (!closed && child.exitCode === null && child.signalCode === null) {
      onError(new Error('lock observation disconnected before exit'))
    }
  }
  child.channel?.unref()
  child.on('message', onMessage)
  child.once('disconnect', onDisconnect)
  child.once('spawn', () => publish({ type: 'spawn', pid: child.pid }))
  child.once('exit', (code, signal) => publish({ type: 'exit', pid: child.pid, code, signal }))
  return () => {
    if (closed) return
    closed = true
    child.off('message', onMessage)
    child.off('disconnect', onDisconnect)
    child.channel?.unref()
    if (child.connected) child.disconnect()
  }
}

/**
 * Take the machine-wide heavy lock by spawning the independent holder script and
 * keep it until the returned release is called.
 *
 * @param {{cwd: string, env: object, waitSeconds: number, signal?: AbortSignal, onSpawn?: () => void, onLost?: (error: Error) => void, onEvent?: (event: object, disconnect: () => void) => void, onObserverError?: (error: Error) => void, timeoutExitFallbackMs?: number}} options Lock options.
 * @returns {Promise<{queueMs: number, registerTarget: (target: {kind: 'group'|'pid', id: number}) => void, release: () => Promise<{retained: boolean, targets: Array<{kind: string, id: number}>}>}>} Held lock and its queue time.
 */
export function acquireMachineLock({ cwd, env, waitSeconds, signal, onSpawn, onLost, onEvent, onObserverError, timeoutExitFallbackMs = TIMEOUT_EXIT_FALLBACK_MS }) {
  const lockEnv = { ...env }
  delete lockEnv.DSH_HEAVY_LOCK_HELD
  return new Promise((resolveLock, rejectLock) => {
    const queuedAt = Date.now()
    const child = spawn(process.execPath, [LOCK_HOLDER_SCRIPT, '--wait', String(waitSeconds)], {
      cwd,
      env: lockEnv,
      stdio: onEvent ? ['pipe', 'pipe', 'pipe', 'ipc'] : ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    if (onSpawn !== undefined) child.once('spawn', () => onSpawn())
    const closeObserver = observeHolder(child, onEvent, (error) => {
      if (cancelled || releasing) return
      if (onObserverError) onObserverError(error)
      else onAbort()
    })
    let output = ''
    let stderr = ''
    let settled = false
    let released = false
    let acquired = false
    let releasing = false
    let lostReported = false
    let killTimer
    const targets = new Map()
    const reportLost = (error) => {
      if (!acquired || releasing || lostReported) return
      lostReported = true
      onLost?.(error)
    }
    const unrefChild = () => {
      closeObserver()
      child.unref?.()
      child.stdin?.unref?.()
      child.stdout?.unref?.()
      child.stderr?.unref?.()
    }
    const targetList = () => [...targets.values()].map((target) => ({ ...target }))
    const cleanupListeners = () => {
      if (killTimer !== undefined) clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
    }
    const failLock = (error) => {
      if (settled) return
      settled = true
      cleanupListeners()
      closeObserver()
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
    let cancelled = false
    const registerTarget = (target) => {
      if (releasing || child.stdin.destroyed || !child.stdin.writable) return
      writeTargetRegistration(child.stdin, targets, target)
    }
    child.stdin.on('error', (error) => {
      reportLost(new Error(`machine lock target channel failed: ${error.message}`))
    })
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
      acquired = true
      cleanupListeners()
      const release = async () => {
        releasing = true
        if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end()
        if (child.exitCode !== null || child.signalCode !== null) {
          unrefChild()
          return { retained: false, targets: targetList() }
        }
        const exited = await new Promise((resolveExit) => {
          let done = false
          let timer
          const finish = (didExit) => {
            if (done) return
            done = true
            if (timer !== undefined) clearTimeout(timer)
            child.off('exit', onExit)
            if (!didExit) unrefChild()
            resolveExit(didExit)
          }
          const onExit = () => finish(true)
          timer = setTimeout(() => finish(false), timeoutExitFallbackMs)
          child.once('exit', onExit)
        })
        closeObserver()
        return { retained: !exited, targets: targetList() }
      }
      resolveLock({
        queueMs: Date.now() - queuedAt,
        registerTarget,
        release: async () => {
          if (released) return { retained: false, targets: targetList() }
          released = true
          return await release()
        },
      })
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => failLock(error))
    child.once('exit', (code, signal) => {
      closeObserver()
      if (!settled) {
        if (cancelled) failLock(new Error('machine lock acquisition cancelled'))
        else failLock(new Error(stderr.trim() || `heavy-lock exited with ${String(code)}`))
        return
      }
      if (acquired && !releasing) {
        const detail = signal !== null ? `signal ${signal}` : `exit ${String(code)}`
        reportLost(new Error(`machine lock holder exited unexpectedly (${detail})`))
      }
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
  let resolveWaiterSpawn
  ctx.lock.waiterSpawn = new Promise((resolveSpawn) => { resolveWaiterSpawn = resolveSpawn })
  // Settle the readiness handshake on both spawn and acquisition failure so a
  // spawn error or early exit cannot leave the scheduler waiting forever.
  const settleWaiterSpawn = () => resolveWaiterSpawn()
  ctx.lock.acquiring = acquireMachineLock({
    cwd: ctx.cwd,
    env: ctx.env,
    waitSeconds: ctx.lockWaitSeconds,
    signal: controller.signal,
    timeoutExitFallbackMs: ctx.timeoutExitFallbackMs,
    onSpawn: settleWaiterSpawn,
    onEvent: ctx.onReady?.[lockObserver],
    onObserverError: ctx.reportRunError,
    onLost: (error) => {
      if (typeof ctx.reportRunError === 'function') ctx.reportRunError(error)
    },
  }).then(
    (held) => {
      ctx.lock.held = true
      ctx.lock.release = held.release
      ctx.lock.registerTarget = held.registerTarget
      registerRunningTargets(ctx)
      ctx.lock.queueMs += held.queueMs
      ctx.lock.acquiring = null
      ctx.lock.abort = null
      settleWaiterSpawn()
      ctx.log(`LOCK acquired after ${String(held.queueMs)}ms`)
    },
    (error) => {
      ctx.lock.error = error.message
      ctx.lock.acquiring = null
      ctx.lock.abort = null
      settleWaiterSpawn()
    },
  ).then(() => undefined)
}

/** Abort a lock waiter so its child exits and nextSettle wakes. */
export function cancelLockAcquisition(ctx) {
  if (ctx.lock.acquiring !== null && ctx.lock.abort !== null) ctx.lock.abort.abort()
}

/** Cancel a lock acquisition in flight and wait for its child to exit. */
export async function cancelAndJoinLockAcquisition(ctx) {
  const acquiring = ctx.lock.acquiring
  if (acquiring === null) return
  cancelLockAcquisition(ctx)
  await acquiring.catch(() => {})
}

/**
 * Write one holder target registration line.
 *
 * Group registrations are written on every gate start: the holder prunes dead
 * targets, and a recycled PGID must be registered again even if the same number
 * was sent earlier. Detached descendants are also written on each call because
 * duplicates are harmless; the process tree reports only identity changes so
 * periodic samples do not rewrite unchanged lines.
 *
 * @param {{write: (chunk: string) => unknown}} stdin Holder stdin.
 * @param {Map<string, {kind: 'group'|'pid', id: number}>} targets Recorded targets.
 * @param {{kind: 'group'|'pid', id: number}} target Target to register.
 */
export function writeTargetRegistration(stdin, targets, target) {
  if (target.kind !== 'group' && target.kind !== 'pid') throw new Error(`unknown lock target kind "${String(target.kind)}"`)
  if (!Number.isSafeInteger(target.id) || target.id <= 0) throw new Error(`lock target id must be a positive integer, got ${String(target.id)}`)
  targets.set(`${target.kind}:${String(target.id)}`, { kind: target.kind, id: target.id })
  stdin.write(`${target.kind} ${String(target.id)}\n`)
}

/** Register gate groups that started before the machine lock was acquired. */
function registerRunningTargets(ctx) {
  const register = ctx.lock.registerTarget
  if (typeof register !== 'function') return
  for (const entry of ctx.running.values()) {
    if (!entry.groupActive) continue
    const pid = entry.child.pid
    if (!Number.isSafeInteger(pid) || pid <= 1) continue
    register({ kind: 'group', id: pid })
  }
  for (const target of ctx.processTree?.detachedTargets?.() ?? []) register(target)
}

/**
 * Format only targets that still exist for the retention warning.
 *
 * @param {Array<{kind: 'group'|'pid', id: number}>} targets Registered targets.
 * @param {(target: {kind: 'group'|'pid', id: number}) => boolean} [probe] Liveness probe.
 * @returns {string} Live targets, capped at 20 entries plus the total.
 */
export function formatResidualTargets(targets, probe = probeTargetAlive) {
  const alive = targets.filter((target) => probe(target))
  if (alive.length === 0) return 'no live targets'
  const listed = alive.slice(0, MAX_WARN_TARGETS).map((target) => `${target.kind} ${String(target.id)}`).join(', ')
  return alive.length > MAX_WARN_TARGETS
    ? `${listed} (+${String(alive.length - MAX_WARN_TARGETS)} more, total ${String(alive.length)})`
    : listed
}

/** Release the machine lock this runner owns, if any. */
export async function releaseMachineLock(ctx) {
  const release = ctx.lock.release
  if (release === null) return
  ctx.lock.release = null
  ctx.lock.registerTarget = null
  try {
    const outcome = await release()
    if (outcome?.retained) {
      ctx.log(`WARN machine lock retained: residual processes did not exit within ${String(ctx.timeoutExitFallbackMs)}ms; targets: ${formatResidualTargets(outcome.targets)}`)
    }
  } finally {
    ctx.lock.held = false
  }
}
