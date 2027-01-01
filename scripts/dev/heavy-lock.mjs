#!/usr/bin/env node
/**
 * Serialize heavy commands through one machine-wide lock file.
 *
 * The default lock path is shared by local evidence runs and the self-hosted
 * heavy runner. The winner writes its pid, process start identity, and command,
 * runs the child with `DSH_HEAVY_LOCK_HELD=1`, forwards termination signals, and
 * removes the lock before exiting. A live holder makes the wrapper wait; a dead
 * holder or an unusable record is taken over through a per-record claim. A
 * process that already inherited `DSH_HEAVY_LOCK_HELD=1` runs directly, so
 * nested wrappers cannot deadlock.
 *
 * Usage:
 *   node scripts/dev/heavy-lock.mjs [--wait <seconds>] -- <command...>
 */

import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { runScript } from '../cli-entry.mjs'

/** The default lock path shared with the self-hosted runner. */
export const DEFAULT_HEAVY_LOCK = '/tmp/dsh-cowork-heavy.lock'
const DEFAULT_WAIT_SECONDS = 3600
/** Poll interval for lock waiters and the holder's target probes. */
export const LOCK_POLL_MS = 250
const LOCK_WRITE_GRACE_MS = 1_000
/** Maximum lock record size accepted; larger files are unusable records. */
export const LOCK_MAX_BYTES = 64 * 1024
/** Maximum bytes of a command kept in one record; JSON encoding stays far below LOCK_MAX_BYTES. */
const MAX_RECORD_COMMAND_BYTES = 8 * 1024
/** Prefix read from oversized legacy records to recover a leading live pid. */
const LEGACY_PREFIX_BYTES = 4 * 1024
const MAX_TAKEOVER_DEPTH = 16
const CLAIM_HASH_LENGTH = 32
const PROCESS_START_TIMEOUT_MS = 2_000
const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGABRT: 134, SIGTERM: 143 }
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0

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

/** Monotonic milliseconds for deadlines and malformed-record grace periods. */
function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1_000_000
}

/**
 * Start identity for one process, or null when the platform cannot report it.
 *
 * Linux combines the boot id with the process start tick; macOS uses a bounded
 * `ps -o lstart=` call. A missing start identity never proves the process dead.
 *
 * @param {number} pid Process id.
 * @returns {string|null} Stable start identity, or null when unavailable.
 */
export function readProcessStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    if (process.platform === 'linux') return readLinuxProcessStart(pid)
    if (process.platform === 'darwin') {
      const value = readPsProcessStart(pid)
      return value === null ? null : `darwin:${value}`
    }
    return null
  } catch {
    return null
  }
}

function readLinuxProcessStart(pid) {
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
  const closeParen = stat.lastIndexOf(')')
  if (closeParen < 0 || bootId === '') return null
  const fields = stat.slice(closeParen + 1).trim().split(/\s+/u)
  const starttime = fields[19]
  if (starttime === undefined || !/^\d+$/u.test(starttime)) return null
  return `linux:${bootId}:${starttime}`
}

/**
 * Read one process start identity through a bounded `ps` call.
 *
 * `ps -o lstart=` formats the timestamp using the caller's locale and time
 * zone. Writers and readers can run under different environments (launchd,
 * terminals, containers, DST changes), so the call fixes both to C and UTC to
 * make the recorded identity stable across processes.
 *
 * @param {number} pid Process id.
 * @returns {string|null} Stable start identity, or null when unavailable.
 */
export function readPsProcessStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  try {
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: PROCESS_START_TIMEOUT_MS,
      maxBuffer: 4096,
      env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    })
    if (result.error !== undefined && result.error !== null) return null
    const value = typeof result.stdout === 'string' ? result.stdout.trim().replace(/\s+/gu, ' ') : ''
    return result.status === 0 && value !== '' ? value : null
  } catch {
    return null
  }
}

/**
 * Return a usable pid from a parsed holder, or null.
 *
 * @param {unknown} holder Parsed lock holder.
 * @returns {number|null} Positive safe integer pid.
 */
function holderPid(holder) {
  if (holder === null || typeof holder !== 'object') return null
  const pid = /** @type {{pid?: unknown}} */ (holder).pid
  return Number.isSafeInteger(pid) && /** @type {number} */ (pid) > 0 ? /** @type {number} */ (pid) : null
}

/**
 * Probe one pid; EPERM still proves the process exists.
 *
 * @param {(pid: number, signal: 0) => boolean} probe Process probe.
 * @param {number} pid Target pid.
 * @returns {boolean} True when the process exists.
 */
function probeHolder(probe, pid) {
  try {
    probe(pid, 0)
    return true
  } catch (error) {
    return /** @type {{code?: string}} */ (error).code === 'EPERM'
  }
}

/**
 * Read the recorded start identity, or null when the record has none.
 *
 * @param {object} holder Parsed lock holder.
 * @returns {string|null} Recorded start identity.
 */
function recordedStart(holder) {
  const recorded = /** @type {{processStart?: unknown}} */ (holder).processStart
  if (typeof recorded !== 'string' || recorded === '') return null
  return recorded
}

/**
 * Decide whether a recorded start identity still matches the current process.
 *
 * @param {string} recorded Recorded start identity.
 * @param {string|null} current Current start identity.
 * @returns {boolean} True unless both identities exist and differ.
 */
function startStillMatches(recorded, current) {
  if (current === null) return true
  if (current === '') return true
  return current === recorded
}

/**
 * Whether a lock holder still has a live process.
 *
 * A missing pid is dead. When both the record and the current process expose a
 * start identity, a different identity means pid reuse and is dead too. Every
 * other case, including an unavailable start identity, counts as alive.
 *
 * @param {unknown} holder Parsed lock holder.
 * @param {(pid: number, signal: 0) => boolean} [probe] Process probe (tests inject this).
 * @param {(pid: number) => string|null} [readStart] Start-identity probe.
 * @returns {boolean} True when the holder is still alive.
 */
export function holderIsAlive(holder, probe = process.kill, readStart = readProcessStart) {
  const pid = holderPid(holder)
  if (pid === null) return false
  if (!probeHolder(probe, pid)) return false
  const recorded = recordedStart(/** @type {object} */ (holder))
  if (recorded === null) return true
  return startStillMatches(recorded, readStart(pid))
}

/**
 * Whether one registered holder target still exists. Groups treat EPERM as
 * empty because a zombie-only group has no signalable member left.
 *
 * @param {{kind: 'group'|'pid', id: number}} target Registered target.
 * @param {(pid: number, signal: 0) => boolean} [probe] Process probe.
 * @returns {boolean} True while the target is present.
 */
export function probeTargetAlive(target, probe = process.kill) {
  if (!Number.isSafeInteger(target.id) || target.id <= 0) return false
  const pid = target.kind === 'group' ? -target.id : target.id
  try {
    probe(pid, 0)
    return true
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error).code
    if (target.kind === 'group') return code !== 'ESRCH' && code !== 'EPERM'
    return code === 'EPERM'
  }
}

/** Wait without busy-spinning. */
function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

/** Reject a directory, symlink, or other non-regular lock path without following it. */
function rejectSpecialLockPath(path, stats) {
  if (stats.isSymbolicLink()) {
    throw new Error(`heavy lock path ${path} is a symbolic link; refusing to follow or remove it`)
  }
  if (stats.isDirectory()) {
    throw new Error(`heavy lock path ${path} is a directory; refusing to use or remove it`)
  }
  if (!stats.isFile()) {
    throw new Error(`heavy lock path ${path} is not a regular file; refusing to use or remove it`)
  }
}

function lstatOrNull(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return null
    throw error
  }
}

/**
 * Inspect a lock or claim file without following links or reading past the cap.
 *
 * @param {string} path Lock or claim path.
 * @returns {{path: string, identity: {dev: number, ino: number, size: number, mtimeMs: number}, raw: string|null, tooLarge: boolean}|null} Inspected file, or null when absent.
 */
function openInspectDescriptor(path) {
  try {
    return openSync(path, constants.O_RDONLY | NO_FOLLOW)
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error).code
    if (code === 'ENOENT') return null
    if (code === 'ELOOP') {
      throw new Error(`heavy lock path ${path} is a symbolic link; refusing to follow or remove it`)
    }
    throw error
  }
}

function inspectOpenedFile(path, descriptor) {
  const opened = fstatSync(descriptor)
  if (opened.isDirectory()) {
    throw new Error(`heavy lock path ${path} is a directory; refusing to use or remove it`)
  }
  if (!opened.isFile()) {
    throw new Error(`heavy lock path ${path} is not a regular file; refusing to use or remove it`)
  }
  const oversized = opened.size > LOCK_MAX_BYTES
  const max = oversized ? LEGACY_PREFIX_BYTES : LOCK_MAX_BYTES + 1
  const buffer = Buffer.allocUnsafe(max)
  let total = 0
  while (total < max) {
    const count = readSync(descriptor, buffer, total, max - total, total)
    if (count === 0) break
    total += count
  }
  const identity = { dev: opened.dev, ino: opened.ino, size: opened.size, mtimeMs: opened.mtimeMs }
  if (oversized || total > LOCK_MAX_BYTES) {
    const prefix = buffer.subarray(0, Math.min(total, LEGACY_PREFIX_BYTES)).toString('utf8')
    return { path, identity, raw: null, tooLarge: true, prefix }
  }
  return { path, identity, raw: buffer.subarray(0, total).toString('utf8'), tooLarge: false }
}

function inspectFile(path) {
  const stat = lstatOrNull(path)
  if (stat === null) return null
  rejectSpecialLockPath(path, stat)
  const descriptor = openInspectDescriptor(path)
  if (descriptor === null) return null
  try {
    return inspectOpenedFile(path, descriptor)
  } finally {
    closeSync(descriptor)
  }
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs
}

function sameInspected(left, right) {
  return left.tooLarge === right.tooLarge && left.raw === right.raw && sameIdentity(left.identity, right.identity)
}

/** Hash binding the target path, exact bytes, and file identity to one claim name. */
function claimHash(inspected) {
  const text = inspected.tooLarge ? `TOO_LARGE:${String(inspected.identity.size)}` : inspected.raw ?? ''
  const identity = inspected.identity
  return createHash('sha256')
    .update(inspected.path)
    .update('\0')
    .update(text)
    .update(`\0${String(identity.dev)}:${String(identity.ino)}:${String(identity.size)}:${String(identity.mtimeMs)}`)
    .digest('hex')
}

/** One fixed-length claim path per stale record, all rooted at the lock path. */
function claimPathFor(rootPath, inspected) {
  return `${rootPath}.takeover-${claimHash(inspected).slice(0, CLAIM_HASH_LENGTH)}`
}

function recordKey(inspected) {
  return `${claimHash(inspected)}:${inspected.tooLarge ? 'large' : 'text'}`
}

/**
 * Parse a record and reject JSON without a usable pid as a malformed record.
 *
 * @param {string|null} raw Raw record text.
 * @returns {object|null} Valid record, or null when malformed.
 */
function parseRecord(raw) {
  if (raw === null) return null
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const pid = /** @type {{pid?: unknown}} */ (parsed).pid
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  return /** @type {object} */ (parsed)
}

/**
 * Recover only a leading pid from an oversized legacy record's prefix.
 *
 * @param {string|undefined} prefix Limited leading bytes decoded as UTF-8.
 * @returns {{pid: number}|null} Pid-only holder, or null when no leading pid exists.
 */
function leadingPidHolder(prefix) {
  const match = /^\s*\{\s*"pid"\s*:\s*(\d+)/u.exec(prefix ?? '')
  if (match === null) return null
  const pid = Number(match[1])
  return Number.isSafeInteger(pid) && pid > 0 ? { pid } : null
}

/**
 * Classify one inspected record as live, dead, or unusable.
 *
 * @param {ReturnType<typeof inspectFile>} inspected Inspected record.
 * @returns {{kind: 'alive'|'dead'|'bad', holder: object|null}} Classification.
 */
function classifyRecord(inspected) {
  if (inspected === null) return { kind: 'bad', holder: null }
  if (inspected.tooLarge) {
    const holder = leadingPidHolder(inspected.prefix)
    if (holder !== null && holderIsAlive(holder)) return { kind: 'alive', holder }
    return { kind: 'bad', holder }
  }
  const holder = parseRecord(inspected.raw)
  if (holder === null) return { kind: 'bad', holder: null }
  return holderIsAlive(holder) ? { kind: 'alive', holder } : { kind: 'dead', holder }
}

/**
 * Monotonic deadline for an unusable record's write grace. The initial age is
 * clamped so clock rollback can add at most one grace period, never forever.
 */
function badRecordDeadline(inspected, state) {
  const key = recordKey(inspected)
  const known = state.badDeadlines.get(key)
  if (known !== undefined) return known
  const wallAge = Date.now() - inspected.identity.mtimeMs
  const remaining = Math.min(LOCK_WRITE_GRACE_MS, Math.max(0, LOCK_WRITE_GRACE_MS - Math.max(0, wallAge)))
  const deadline = monotonicMs() + remaining
  state.badDeadlines.set(key, deadline)
  return deadline
}

/**
 * Delay one lock poll, never past the absolute monotonic deadline.
 *
 * @param {number} deadline Absolute monotonic deadline.
 * @param {number} minimumMs Floor for the delay.
 * @param {(() => Promise<void>)|undefined} [onWaiting] Test observer after cancellation is installed.
 * @returns {Promise<void>} Resolves after the delay.
 */
function pollDelay(deadline, minimumMs, signal, onWaiting) {
  const ms = Math.min(LOCK_POLL_MS, Math.max(minimumMs, deadline - monotonicMs()))
  if (signal === undefined && onWaiting === undefined) return delay(ms)
  return new Promise((resolveDelay, rejectDelay) => {
    if (signal?.aborted) {
      resolveDelay()
      return
    }
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolveDelay()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
    // The observer must see the cancellable wait, even on the first poll.
    onWaiting?.().catch((error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      rejectDelay(error)
    })
  })
}

async function runCheckpoint(state, name, detail) {
  if (typeof state.checkpoint === 'function') await state.checkpoint(name, detail)
}

function timeoutError(path, waitSeconds, pid) {
  const holder = pid === undefined ? '' : ` held by pid ${String(pid)}`
  return new Error(`timed out after ${String(waitSeconds)}s waiting for ${path}${holder}`)
}

/**
 * Write one record through a same-directory temporary file and hard link.
 *
 * The lock or claim path never exposes a partially written record: the link
 * either publishes complete JSON or leaves the existing entry untouched. The
 * temporary file is removed on every return path.
 *
 * @param {string} path Destination lock or claim path.
 * @param {object} record Holder record.
 * @returns {boolean} True when this link created the path, false on EEXIST.
 */
function tryCreateRecord(path, record) {
  const tempPath = join(dirname(path), `.heavy-lock-${String(process.pid)}-${randomUUID().slice(0, 12)}.tmp`)
  const payload = Buffer.from(`${JSON.stringify(record)}\n`)
  let descriptor
  let linked = false
  try {
    descriptor = openSync(tempPath, 'wx', 0o600)
    let written = 0
    while (written < payload.length) {
      written += writeSync(descriptor, payload, written, payload.length - written)
    }
    closeSync(descriptor)
    descriptor = undefined
    try {
      linkSync(tempPath, path)
      linked = true
      return true
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'EEXIST') return false
      throw error
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
    try {
      unlinkSync(tempPath)
    } catch (error) {
      if (!linked && /** @type {{code?: string}} */ (error).code !== 'ENOENT') throw error
    }
  }
}

/**
 * Remove one claim file only while it still carries this acquisition's token.
 *
 * A failed cleanup leaves a stale claim that the next waiter can take over; it
 * must not mask the outcome of the target record operation.
 */
function releaseClaim(path, token) {
  try {
    const inspected = inspectFile(path)
    if (inspected === null || inspected.tooLarge) return
    const holder = parseRecord(inspected.raw)
    if (holder?.token === token) unlinkSync(path)
  } catch {
    // Leave an unreadable or replaced claim for the normal takeover path.
  }
}

/**
 * Take over one stale record by first owning one fixed-length claim file.
 *
 * Every layer's claim lives beside the root lock as
 * `<root>.takeover-<first 32 hash chars>`, where the hash covers the target
 * path, its exact bytes, and its file identity. The name length therefore does
 * not grow with takeover depth. Two contenders for the same record compute the
 * same claim path, so only the one whose link succeeds may delete it; a
 * concurrent replacement changes the identity and fails the recheck. A dead
 * claim holder is recovered by the same rule recursively, bounded by
 * MAX_TAKEOVER_DEPTH.
 *
 * @param {string} rootPath Root lock path used for every claim filename.
 * @param {string} targetPath Lock or claim path to remove.
 * @param {NonNullable<ReturnType<typeof inspectFile>>} expected Record observed as stale.
 * @param {number} deadline Monotonic wait deadline.
 * @param {{badDeadlines: Map<string, number>, waitSeconds: number, checkpoint?: (name: string, detail: object) => void|Promise<void>}} state Wait state.
 * @param {number} depth Recursion depth for nested claims.
 * @returns {Promise<boolean>} True when the stale target was removed.
 */
function takeoverRecord(targetPath, token) {
  return {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    token,
    command: ['takeover', targetPath],
    processStart: readProcessStart(process.pid),
  }
}

async function waitForBadGrace(inspected, deadline, state, path) {
  if (monotonicMs() >= badRecordDeadline(inspected, state)) return false
  if (monotonicMs() >= deadline) throw timeoutError(path, state.waitSeconds)
  await pollDelay(deadline, 1, state.signal)
  return true
}

async function acquireTakeoverClaim(rootPath, targetPath, claimPath, deadline, state, depth) {
  const token = randomUUID()
  const record = takeoverRecord(targetPath, token)
  await runCheckpoint(state, 'before-claim', { targetPath, depth })
  for (;;) {
    if (tryCreateRecord(claimPath, record)) {
      await runCheckpoint(state, 'claim-acquired', { targetPath, claimPath, depth })
      return token
    }
    const claim = inspectFile(claimPath)
    if (claim === null) continue
    const status = classifyRecord(claim)
    if (status.kind === 'alive') return null
    if (status.kind === 'bad' && await waitForBadGrace(claim, deadline, state, targetPath)) continue
    if (!await takeoverStale(rootPath, claimPath, claim, deadline, state, depth + 1)) return null
  }
}

function staleRemovalAllowed(inspected, expected, state) {
  if (inspected === null || !sameInspected(inspected, expected)) return false
  const status = classifyRecord(inspected)
  if (status.kind === 'alive') return false
  if (status.kind !== 'bad') return true
  return monotonicMs() >= badRecordDeadline(inspected, state)
}

async function removeVerifiedStale(targetPath, expected, state, depth) {
  const current = inspectFile(targetPath)
  if (!staleRemovalAllowed(current, expected, state)) return false
  await runCheckpoint(state, 'before-remove', { targetPath, depth })
  const beforeUnlink = inspectFile(targetPath)
  if (!staleRemovalAllowed(beforeUnlink, expected, state)) return false
  try {
    unlinkSync(targetPath)
    return true
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return false
    throw error
  }
}

async function takeoverStale(rootPath, targetPath, expected, deadline, state, depth) {
  if (depth > MAX_TAKEOVER_DEPTH) {
    throw new Error(`heavy lock takeover for ${rootPath} exceeded depth ${String(MAX_TAKEOVER_DEPTH)} at ${targetPath}; inspect and remove stale claim files matching ${rootPath}.takeover-*`)
  }
  const claimPath = claimPathFor(rootPath, expected)
  const token = await acquireTakeoverClaim(rootPath, targetPath, claimPath, deadline, state, depth)
  if (token === null) return false
  try {
    return await removeVerifiedStale(targetPath, expected, state, depth)
  } finally {
    releaseClaim(claimPath, token)
  }
}

/**
 * Wait for a live holder, or take over a stale record, then let the caller
 * retry the ordinary link competition.
 *
 * @param {string} path Lock path.
 * @param {number} deadline Absolute monotonic deadline.
 * @param {{badDeadlines: Map<string, number>, waitSeconds: number, checkpoint?: (name: string, detail: object) => void|Promise<void>}} state Wait state.
 * @returns {Promise<void>} Resolves when the caller should retry.
 */
async function waitAfterBusy(path, deadline, state, delayMs, holderPid) {
  if (state.signal?.aborted) throw new Error('heavy lock acquisition cancelled')
  if (monotonicMs() >= deadline) throw timeoutError(path, state.waitSeconds, holderPid)
  const observe = state.checkpoint === undefined ? undefined : () => runCheckpoint(state, 'busy', { holderPid })
  await pollDelay(deadline, delayMs, state.signal, observe)
}

async function awaitLockRelease(path, deadline, state) {
  const inspected = inspectFile(path)
  if (inspected === null) return
  const status = classifyRecord(inspected)
  if (status.kind === 'alive') {
    return waitAfterBusy(path, deadline, state, 0, /** @type {{pid: number}} */ (status.holder).pid)
  }
  if (status.kind === 'bad' && monotonicMs() < badRecordDeadline(inspected, state)) {
    return waitAfterBusy(path, deadline, state, 1)
  }
  const took = await takeoverStale(path, path, inspected, deadline, state, 0)
  if (!took) await waitAfterBusy(path, deadline, state, 1)
}

/**
 * Remove the lock only when it still belongs to this acquisition.
 *
 * @param {string} path Lock path.
 * @param {string} token Acquisition token.
 * @returns {Promise<void>}
 */
async function releaseLock(path, token) {
  try {
    const inspected = inspectFile(path)
    if (inspected === null || inspected.tooLarge) return
    const current = parseRecord(inspected.raw)
    if (current?.token === token) unlinkSync(path)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') throw error
  }
}

/**
 * Normalize a lock path to its real parent directory plus the final filename.
 *
 * The last component stays un-followed, so a symlink lock file is still
 * rejected by the normal inspection path. Callers use this canonical path for
 * reads, writes, claims, temp files, and error messages.
 *
 * @param {string} path Caller-provided lock path.
 * @returns {string} Canonical lock path.
 */
function canonicalLockPath(path) {
  const absolute = resolve(path)
  const parent = dirname(absolute)
  const name = basename(absolute)
  let realParent
  try {
    realParent = realpathSync(parent)
  } catch (error) {
    const code = /** @type {{code?: string}} */ (error).code
    if (code === 'ENOENT') throw new Error(`heavy lock directory ${parent} does not exist`)
    throw error
  }
  return join(realParent, name)
}

/**
 * Truncate a command for the diagnostic record without splitting UTF-16 units
 * or exceeding the record command budget.
 *
 * @param {string[]} command Original command.
 * @returns {{command: string[], truncated: boolean}} Bounded command and truncation flag.
 */
function truncateArgument(text, maxBytes) {
  let piece = ''
  let bytes = 0
  for (const character of text) {
    const size = Buffer.byteLength(character, 'utf8')
    if (bytes + size > maxBytes) break
    piece += character
    bytes += size
  }
  return piece
}

function boundCommand(command) {
  if (Buffer.byteLength(JSON.stringify(command), 'utf8') <= MAX_RECORD_COMMAND_BYTES) {
    return { command, truncated: false }
  }
  const kept = []
  let used = 0
  for (const arg of command) {
    const text = String(arg)
    const argBytes = Buffer.byteLength(text, 'utf8')
    if (used + argBytes + 4 <= MAX_RECORD_COMMAND_BYTES) {
      kept.push(text)
      used += argBytes + 4
      continue
    }
    const piece = truncateArgument(text, MAX_RECORD_COMMAND_BYTES - used - 4)
    if (piece !== '') kept.push(piece)
    break
  }
  if (kept.length === 0) kept.push('')
  return { command: kept, truncated: true }
}

/**
 * Acquire the lock atomically, taking over a stale holder when necessary.
 *
 * @param {string} path Lock path.
 * @param {string[]} command Command recorded in the lock and then run.
 * @param {{waitSeconds?: number, checkpoint?: (name: string, detail: object) => void|Promise<void>, signal?: AbortSignal}} [options] Wait bound and test checkpoint observer.
 * @returns {Promise<{token: string, release: () => Promise<void>}>} Held lock.
 */
export async function acquireLock(path, command, options = {}) {
  const lockPath = canonicalLockPath(path)
  const waitSeconds = options.waitSeconds ?? DEFAULT_WAIT_SECONDS
  const state = { badDeadlines: new Map(), waitSeconds, checkpoint: options.checkpoint, signal: options.signal }
  const deadline = monotonicMs() + waitSeconds * 1000
  const token = randomUUID()
  const processStart = readProcessStart(process.pid)
  const bounded = boundCommand(command)
  while (true) {
    if (options.signal?.aborted) throw new Error('heavy lock acquisition cancelled')
    const record = { pid: process.pid, startedAt: new Date().toISOString(), token, command: bounded.command, processStart }
    if (bounded.truncated) record.commandTruncated = true
    if (tryCreateRecord(lockPath, record)) return { token, release: () => releaseLock(lockPath, token) }
    await awaitLockRelease(lockPath, deadline, state)
    if (options.signal?.aborted) throw new Error('heavy lock acquisition cancelled')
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

runScript(import.meta.url, main, 'heavy-lock')
