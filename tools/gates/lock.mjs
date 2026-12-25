/**
 * Machine-wide heavy lock acquisition for the gate runner.
 *
 * Only the runner takes the lock, through `scripts/dev/heavy-lock.mjs`; the
 * lock module keeps the waiting child, cancellation, and release plumbing.
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const DEFAULT_LOCK_WAIT_SECONDS = 3600
/** Grace between SIGTERM and SIGKILL for a cancelled lock waiter. */
export const LOCK_CANCEL_GRACE_MS = 2_000
const LOCK_SCRIPT = fileURLToPath(new URL('../../scripts/dev/heavy-lock.mjs', import.meta.url))
/**
 * The idle child the heavy-lock wrapper holds for the run: it prints one line
 * when the lock is acquired and exits when the runner closes its stdin, which
 * releases the lock even if this process dies.
 */
const LOCK_HOLD_SCRIPT = "process.stdout.write('LOCKED\\n');process.stdin.resume();process.stdin.on('end', () => process.exit(0))"

/**
 * Take the machine-wide heavy lock through `scripts/dev/heavy-lock.mjs` and keep
 * it until the returned release is called.
 *
 * @param {{cwd: string, env: object, waitSeconds: number, signal?: AbortSignal, onSpawn?: () => void}} options Lock options.
 * @returns {Promise<{queueMs: number, release: () => Promise<void>}>} Held lock and its queue time.
 */
export function acquireMachineLock({ cwd, env, waitSeconds, signal, onSpawn }) {
  const lockEnv = { ...env }
  delete lockEnv.DSH_HEAVY_LOCK_HELD
  return new Promise((resolveLock, rejectLock) => {
    const queuedAt = Date.now()
    const child = spawn(process.execPath, [LOCK_SCRIPT, '--wait', String(waitSeconds), '--', process.execPath, '-e', LOCK_HOLD_SCRIPT], {
      cwd,
      env: lockEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    if (onSpawn !== undefined) child.once('spawn', () => onSpawn())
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
    onSpawn: settleWaiterSpawn,
  }).then(
    (held) => {
      ctx.lock.held = true
      ctx.lock.release = held.release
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

/** Release the machine lock this runner owns, if any. */
export async function releaseMachineLock(ctx) {
  const release = ctx.lock.release
  if (release === null) return
  ctx.lock.release = null
  try {
    await release()
  } finally {
    ctx.lock.held = false
  }
}
