import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

/** Parse the PGID query result; any failed or malformed query yields undefined. */
export function parseTestPgid(result) {
  const text = result?.status === 0 && typeof result.stdout === 'string' ? result.stdout.trim() : ''
  const match = /^(\d+)$/u.exec(text)
  const pgid = match ? Number(match[1]) : Number.NaN
  return Number.isSafeInteger(pgid) && pgid > 1 ? pgid : undefined
}

export const TEST_PGID = parseTestPgid(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }))

/** Reject any pid that could target the test process, its parent, or its group. */
export function assertSafePid(pid, label = 'fixture PID', testPgid = TEST_PGID) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1, `${label} ${String(pid)} must be a positive integer greater than 1`)
  assert.ok(pid !== process.pid, `${label} ${String(pid)} must not be the test process pid`)
  assert.ok(pid !== process.ppid, `${label} ${String(pid)} must not be the test parent pid`)
  if (testPgid !== undefined) {
    assert.ok(pid !== testPgid, `${label} ${String(pid)} must not be the test process group id`)
  }
  return pid
}

function defaultKill(target, signal) {
  return process.kill(target, signal)
}

/** Whether a fixture pid still exists or has a signallable process group. */
export function pidForCleanupAlive(pid, kill = defaultKill) {
  try {
    kill(pid, 0)
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    if (error?.code === 'EPERM') return true
    throw error
  }
  // A zombie leader's group probe returns EPERM on macOS; it cannot be signalled.
  try {
    kill(-pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'EPERM'
  }
}

/**
 * Kill a fixture process and its own group only after verifying its PGID when
 * the pid is still live. A failed query is a test failure, never a fallback
 * to the test process pid; an already-exited fixture returns immediately.
 */
export async function killIfAlive(pid, options = {}) {
  const testPgid = Object.hasOwn(options, 'testPgid') ? options.testPgid : TEST_PGID
  const kill = options.kill ?? defaultKill
  const safePid = assertSafePid(pid, 'fixture PID', testPgid)
  if (!pidForCleanupAlive(safePid, kill)) return
  if (testPgid === undefined) {
    assert.fail(`cannot verify the process group for live fixture PID ${String(safePid)}: ps query failed`)
  }
  for (const target of [-safePid, safePid]) {
    try {
      kill(target, 'SIGKILL')
    } catch {
      /* already exited */
    }
  }
}
