#!/usr/bin/env node
/**
 * Own the machine lock and hold it until every registered target is gone.
 *
 * The holder acquires the lock itself, so the record's pid is this guardian's
 * pid and no intermediate wrapper can die while the lock is still guarded. The
 * runner registers one process group per start and any detached descendant on
 * stdin (`group <pgid>` or `pid <pid>`). This process only probes targets with
 * signal 0 every LOCK_POLL_MS and never sends a real signal. Stdin EOF, SIGTERM,
 * SIGINT, or SIGHUP while holding means the run finished asking for the lock:
 * the process deletes the lock only after no target remains. While waiting, a
 * signal, stdin EOF, or stdin error cancels acquisition immediately without
 * leaving the lock file or temporary files.
 */
import { runScript } from '../cli-entry.mjs'
import { DEFAULT_HEAVY_LOCK, LOCK_POLL_MS, acquireLock, probeTargetAlive } from './heavy-lock.mjs'

const DEFAULT_WAIT_SECONDS = 3600
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }

/**
 * Parse holder arguments `[--wait <seconds>]`.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {number} Wait seconds.
 */
function parseHolderWait(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    let value
    if (arg === '--wait') {
      value = argv[index + 1]
      index += 1
    } else if (arg.startsWith('--wait=')) {
      value = arg.slice('--wait='.length)
    } else {
      throw new Error(`unexpected holder argument ${arg}`)
    }
    const parsed = Number(value)
    if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('--wait needs a non-negative integer')
    return parsed
  }
  return DEFAULT_WAIT_SECONDS
}

/** Parse one target line; malformed lines are ignored. */
function parseTargetLine(line) {
  const match = /^(group|pid)\s+(\d+)\s*$/u.exec(line)
  if (match === null) return null
  const id = Number(match[2])
  if (!Number.isSafeInteger(id) || id <= 0) return null
  return { kind: /** @type {'group'|'pid'} */ (match[1]), id }
}

function writeStderrLine(line) {
  try {
    process.stderr.write(line)
  } catch {
    // stderr is already gone; there is nowhere left to report the failure.
  }
}

function ignoreStreamError() {}

/** Only IPC test children report state. A lost observer never closes the lock input. */
function report(event) {
  if (!process.connected || !process.send) return
  process.send({ ...event, pid: process.pid }, ignoreStreamError)
}

function announceLocked(closeInput) {
  try {
    process.stdout.write('LOCKED\n')
  } catch {
    closeInput('stdout')
  }
}

function observeWaiting() {
  if (!process.connected) return undefined
  let reported = false
  return (name, { holderPid }) => {
    if (name !== 'busy' || reported || !Number.isSafeInteger(holderPid)) return
    reported = true
    report({ type: 'waiting', holderPid })
  }
}

function listenForTargets(register) {
  let buffer = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const target = parseTargetLine(line)
      if (target === null) continue
      register(target)
      report({ type: 'registered', target })
    }
  })
}

async function main() {
  process.stderr.on('error', ignoreStreamError)
  const waitSeconds = parseHolderWait(process.argv.slice(2))
  const lockPath = process.env.DSH_HEAVY_LOCK ?? DEFAULT_HEAVY_LOCK
  const controller = new AbortController()
  const targets = new Map()
  const signalHandlers = new Map()
  let lock = null
  let stdinClosed = false
  let acquired = false
  let cancelCode = null
  let timer = null
  let finishing = false

  const clearTimer = () => {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }
  const cleanupSignals = () => {
    for (const [signal, handler] of signalHandlers) process.off(signal, handler)
    signalHandlers.clear()
  }
  const finish = async (exitCode = 0) => {
    if (finishing) return
    finishing = true
    clearTimer()
    cleanupSignals()
    const current = lock
    lock = null
    let code = exitCode
    try {
      if (current !== null) await current.release()
    } catch (error) {
      writeStderrLine(`FAIL heavy-lock-holder: ${error instanceof Error ? error.message : String(error)}\n`)
      code = 1
    }
    process.stdin.destroy()
    process.exitCode = code
  }
  const prune = () => {
    for (const [key, target] of targets) {
      if (!probeTargetAlive(target)) targets.delete(key)
    }
    if (targets.size === 0) {
      clearTimer()
      if (acquired && stdinClosed) void finish(0)
    }
  }
  const ensureTimer = () => {
    if (timer !== null) return
    timer = setInterval(prune, LOCK_POLL_MS)
  }
  const cancelBeforeAcquire = (code) => {
    if (cancelCode !== null) return
    cancelCode = code
    controller.abort()
    report({ type: 'cancelled', code })
  }
  const closeInput = (reason) => {
    stdinClosed = true
    if (!acquired) {
      cancelBeforeAcquire(0)
      return
    }
    prune()
    if (targets.size > 0) report({ type: 'retained', reason })
    if (reason === 'stdout') report({ type: 'stdout-error' })
  }
  const onSignal = (signal) => {
    if (finishing) return
    const code = SIGNAL_EXIT_CODES[signal] ?? 1
    if (!acquired) {
      cancelBeforeAcquire(code)
      return
    }
    closeInput(signal)
  }
  for (const signal of Object.keys(SIGNAL_EXIT_CODES)) {
    const handler = () => onSignal(signal)
    signalHandlers.set(signal, handler)
    process.on(signal, handler)
  }
  listenForTargets((target) => {
    targets.set(`${target.kind}:${String(target.id)}`, target)
    ensureTimer()
  })
  process.stdin.on('end', () => closeInput('eof'))
  process.stdin.on('error', () => closeInput('stdin'))
  process.stdout.on('error', () => closeInput('stdout'))
  process.stdin.resume()

  let held
  try {
    const checkpoint = observeWaiting()
    held = await acquireLock(lockPath, ['heavy-lock-holder'], { waitSeconds, signal: controller.signal, checkpoint })
  } catch (error) {
    clearTimer()
    cleanupSignals()
    process.stdin.destroy()
    if (cancelCode !== null) {
      process.exitCode = cancelCode
      return
    }
    throw error
  }
  lock = held
  acquired = true
  if (cancelCode !== null) {
    stdinClosed = true
    if (targets.size === 0) {
      await finish(cancelCode)
      return
    }
    ensureTimer()
    return
  }
  if (stdinClosed && targets.size === 0) {
    await finish(0)
    return
  }
  announceLocked(closeInput)
}

runScript(import.meta.url, main, 'heavy-lock-holder')
