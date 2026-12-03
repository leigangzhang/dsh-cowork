#!/usr/bin/env node
/**
 * Serialize heavy commands through one machine-wide lock file.
 *
 * The default lock path is shared by local evidence runs and the self-hosted
 * heavy runner. The winner writes its pid and command, runs the child with
 * `DSH_HEAVY_LOCK_HELD=1`, forwards termination signals, and removes the lock
 * before exiting. A live holder makes the wrapper wait; a dead or malformed
 * holder is reclaimed. A process that already inherited
 * `DSH_HEAVY_LOCK_HELD=1` runs directly, so nested wrappers cannot deadlock.
 *
 * Usage:
 *   node scripts/dev/heavy-lock.mjs [--wait <seconds>] -- <command...>
 */

import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The default lock path shared with the self-hosted runner. */
export const DEFAULT_HEAVY_LOCK = '/tmp/dsh-cowork-heavy.lock'
const DEFAULT_WAIT_SECONDS = 3600
const LOCK_POLL_MS = 250
const LOCK_WRITE_GRACE_MS = 1_000
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGABRT: 134, SIGTERM: 143 }

/**
 * Parse `[--wait <seconds>] -- <command...>`.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{waitSeconds: number, command: string[]}} Parsed invocation.
 */
export function parseLockArgs(argv) {
  let waitSeconds = DEFAULT_WAIT_SECONDS
  let index = 0
  if (argv[index] === '--wait') {
    const value = argv[index + 1]
    if (value === undefined) throw new Error('--wait needs a non-negative integer')
    waitSeconds = parseWait(value)
    index += 2
  } else if (argv[index]?.startsWith('--wait=')) {
    waitSeconds = parseWait(argv[index].slice('--wait='.length))
    index += 1
  }
  if (argv[index] !== '--') throw new Error('expected -- before the command')
  const command = argv.slice(index + 1)
  if (command.length === 0) throw new Error('missing command after --')
  return { waitSeconds, command }
}

/**
 * Parse one non-negative integer wait.
 *
 * @param {string} value CLI value.
 * @returns {number} Seconds.
 */
function parseWait(value) {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error('--wait needs a non-negative integer')
  return parsed
}

/**
 * Whether a lock holder still has a live process.
 *
 * @param {unknown} holder Parsed lock holder.
 * @param {(pid: number, signal: 0) => boolean} [probe] Process probe (tests inject this).
 * @returns {boolean} True when the holder pid exists.
 */
export function holderIsAlive(holder, probe = process.kill) {
  if (holder === null || typeof holder !== 'object') return false
  const pid = /** @type {{pid?: unknown}} */ (holder).pid
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    probe(pid, 0)
    return true
  } catch (error) {
    return /** @type {{code?: string}} */ (error).code === 'EPERM'
  }
}

/**
 * Read and parse a lock file. A malformed file is treated as a stale holder.
 *
 * @param {string} path Lock path.
 * @returns {object|null} Holder record, or null when absent/malformed.
 */
function readHolder(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/** Wait without busy-spinning. */
function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

/** Age of a lock file in milliseconds; a vanished file is infinitely old. */
function lockAgeMs(path) {
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return Number.POSITIVE_INFINITY
    throw error
  }
}

/**
 * Acquire the lock, reclaiming a stale holder when its pid is gone.
 *
 * @param {string} path Lock path.
 * @param {string[]} command Command recorded in the lock and then run.
 * @param {{waitSeconds?: number}} [options] Wait bound.
 * @returns {Promise<{token: string, release: () => Promise<void>}>} Held lock.
 */
export async function acquireLock(path, command, options = {}) {
  const waitSeconds = options.waitSeconds ?? DEFAULT_WAIT_SECONDS
  const deadline = Date.now() + waitSeconds * 1000
  const token = randomUUID()
  while (true) {
    let descriptor
    try {
      descriptor = openSync(path, 'wx', 0o600)
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'EEXIST') throw error
      let raw = null
      try {
        raw = readFileSync(path, 'utf8')
      } catch (readError) {
        if (/** @type {{code?: string}} */ (readError).code === 'ENOENT') continue
        throw readError
      }
      let holder = null
      let malformed = false
      try {
        holder = JSON.parse(raw)
      } catch {
        malformed = true
      }
      if (!holderIsAlive(holder)) {
        // Another process may have created the file a moment before writing
        // its holder JSON. Treat a recent malformed file as in-flight, not
        // stale, so two simultaneous starters cannot both acquire the lock.
        if (malformed && lockAgeMs(path) < LOCK_WRITE_GRACE_MS) {
          await delay(Math.min(LOCK_POLL_MS, Math.max(1, deadline - Date.now())))
          continue
        }
        try {
          if (readFileSync(path, 'utf8') === raw) unlinkSync(path)
        } catch {
          // Another waiter reclaimed it first; retry the exclusive create.
        }
        continue
      }
      if (Date.now() >= deadline) throw new Error(`timed out after ${String(waitSeconds)}s waiting for ${path}`)
      await delay(Math.min(LOCK_POLL_MS, Math.max(0, deadline - Date.now())))
      continue
    }

    try {
      writeSync(descriptor, `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), token, command })}\n`)
    } catch (error) {
      closeSync(descriptor)
      try {
        unlinkSync(path)
      } catch {
        // The lock is already gone; preserve the original write error.
      }
      throw error
    }
    closeSync(descriptor)
    return {
      token,
      release: async () => {
        try {
          const current = readHolder(path)
          if (current?.token === token) unlinkSync(path)
        } catch (error) {
          if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') throw error
        }
      },
    }
  }
}

/**
 * Run a child with inherited stdio and forward termination signals to it.
 *
 * @param {string[]} command Command and arguments.
 * @returns {Promise<number>} Child exit code.
 */
function runChild(command) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command[0], command.slice(1), {
      stdio: 'inherit',
      env: { ...process.env, DSH_HEAVY_LOCK_HELD: '1' },
    })
    const handlers = new Map()
    for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
      const handler = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill(signal)
        if (child.exitCode !== null || child.signalCode !== null) process.exitCode = exitCode
      }
      handlers.set(signal, handler)
      process.on(signal, handler)
    }
    const cleanup = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler)
    }
    child.once('error', (error) => {
      cleanup()
      rejectRun(error)
    })
    child.once('exit', (code, signal) => {
      cleanup()
      resolveRun(code ?? SIGNAL_EXIT_CODES[signal] ?? 1)
    })
  })
}

async function main() {
  const { waitSeconds, command } = parseLockArgs(process.argv.slice(2))
  if (process.env.DSH_HEAVY_LOCK_HELD === '1') {
    process.exitCode = await runChild(command)
    return
  }

  const lockPath = process.env.DSH_HEAVY_LOCK ?? DEFAULT_HEAVY_LOCK
  const lock = await acquireLock(lockPath, command, { waitSeconds })
  try {
    process.exitCode = await runChild(command)
  } finally {
    await lock.release()
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`FAIL heavy-lock: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
