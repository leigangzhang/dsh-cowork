/**
 * Deterministic synchronization helpers for the cross-process merge-lock tests.
 *
 * They observe or coordinate real lock behavior without wall-clock assertions:
 * a host wrapper signals when a merge enters the lock wait, and a merge hook
 * barrier keeps two unlocked contenders in flight only when the lock is
 * bypassed.
 */
import './ts-hook.mjs'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const { DIR_MODE, readTextIfPresent } = await import('../../src/store/atomic-json.ts')

/** The pid record of the merge lock: `merge.lock` plus the primitive's `.lock`. */
export function mergeLockRecord(repo) {
  return join(repo, '.dsh-cowork', 'merge.lock.lock')
}

/** A merge-lock host that signals as a merge enters the lock wait, before the real acquisition blocks. */
export function signalingMergeLockHost() {
  let signalEntered = () => {}
  const entered = new Promise((resolve) => { signalEntered = resolve })
  return {
    entered,
    host: {
      withFileLock: async (file, operation, options) => {
        signalEntered()
        await withFileLock(file, operation, { waitMs: options.waitMs })
      },
      readTextIfPresent,
      directoryMode: DIR_MODE,
    },
  }
}

const SETTLE_OR_WAIT_TIMEOUT_MS = 30_000

/**
 * Resolve once the merge entered the lock wait, or "settled" when it skipped it.
 * A hung merge rejects after a generous bound carrying its state at that moment.
 */
export function settleOrWait(merge, entered, timeoutMs = SETTLE_OR_WAIT_TIMEOUT_MS) {
  return new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      rejectWait(new Error(`merge did not enter the lock wait or settle within ${String(timeoutMs)}ms (settled=${String(merge.settled)})`))
    }, timeoutMs)
    Promise.race([
      entered.then(() => 'waiting'),
      merge.promise.then(() => 'settled', () => 'settled'),
    ]).then(
      (value) => {
        clearTimeout(timer)
        resolveWait(value)
      },
      (error) => {
        clearTimeout(timer)
        rejectWait(error)
      },
    )
  })
}

/**
 * Pre-merge-commit hook barrier: a lock-holding merge owns `merge.lock.lock` and
 * exits at once; under the lock-bypass mutation no record exists, so both
 * contenders wait for each other and then collide deterministically.
 */
export function installMergeBarrier(repo) {
  const directory = join(repo, '.git', 'merge-barrier')
  const record = mergeLockRecord(repo)
  const hookPath = join(repo, '.git', 'hooks', 'pre-merge-commit')
  writeFileSync(hookPath, `#!/bin/sh
set -e
dir=${JSON.stringify(directory)}
lock=${JSON.stringify(record)}
mkdir -p "$dir"
if [ ! -e "$lock" ]; then
  : > "$dir/$$"
  n=0
  while [ "$(ls "$dir" | wc -l)" -lt 2 ] && [ "$n" -lt 250 ]; do
    sleep 0.02
    n=$((n + 1))
  done
  sleep 0.05
fi
`)
  chmodSync(hookPath, 0o755)
}
