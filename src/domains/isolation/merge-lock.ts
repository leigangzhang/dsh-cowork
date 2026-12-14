/**
 * The repository merge lock as a holdable lease (PLAN-V0.7 L7, probe P6).
 *
 * One cross-process file lock (`<repo>/.dsh-cowork/merge.lock` plus the
 * primitive's `.lock` sibling) serializes every merge of one repository. The
 * original tool held it for one whole merge through `withFileLock`; the plan
 * layer's `MergeHost` needs the same exclusion across `acquire` → `merge` →
 * `release`, so this module exposes the primitive in two shapes:
 *
 * - {@link createMergeLease}: a non-blocking lease. A different holder gets
 *   `false` at once, the same holder re-enters and gets `true`, and `release`
 *   by a non-holder is a no-op. The lock itself is still the atomic-write
 *   file lock, so a holder whose process exited is taken over exactly as the
 *   tool always took it over.
 * - {@link withMergeLock}: the original blocking one-shot form (wait up to
 *   `waitMs`, then report the holder pid) built on the same lease, kept so
 *   `cowork_checkout_merge` keeps its behaviour.
 *
 * A lease keeps `withFileLock` pending until release: the callback returns a
 * promise that only settles then, so the `.lock` file exists for the whole
 * hold and is removed by the primitive on both release and failure. The host
 * lock primitive, its reader helper and the state directory mode are injected
 * ({@link MergeLockHost}); this domain module stays free of host packages and
 * store imports, and `src/platform/plan-merge-lock.ts` supplies them.
 */
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** File handed to `withFileLock` for the merge lock, relative to the repository root. */
const MERGE_LOCK_RELATIVE_PATH = join('.dsh-cowork', 'merge.lock')

/** Message prefix of the lock primitive's acquisition timeout (it carries no code). */
const LOCK_TIMEOUT_PREFIX = 'atomic-write: timed out waiting for the writer lock'

/** What one failed acquisition learned about the lock holder. */
export interface MergeLockBusy {
  readonly holderPid: number | null
  readonly lockPath: string
}

/** A held merge lease, or why the lease could not be acquired. */
export type MergeLeaseAcquire =
  | { readonly ok: true }
  | ({ readonly ok: false } & MergeLockBusy)

/** One repository's merge lock, held across calls. */
export interface MergeLease {
  /**
   * Acquire the lock for `holderId`. With `waitMs` at its zero default the
   * call returns immediately; a positive bound waits up to it. Re-entering as
   * the same holder succeeds without touching the lock.
   */
  acquire(holderId: string, options?: { readonly waitMs?: number }): Promise<MergeLeaseAcquire>
  /** Release a lock held by `holderId`; another holder's id does nothing. */
  release(holderId: string): Promise<void>
  /** The current holder id, or null. */
  holder(): string | null
}

/** The host filesystem-lock ingredients one repository lease needs. */
export interface MergeLockHost {
  withFileLock(
    file: string,
    operation: () => Promise<void>,
    options: { readonly waitMs: number },
  ): Promise<void>
  readTextIfPresent(path: string): Promise<string | undefined>
  readonly directoryMode: number
}

/** Resolve one repository's lock file path. */
function mergeLockFile(repoPath: string): string {
  return join(repoPath, MERGE_LOCK_RELATIVE_PATH)
}

/** The holder pid a lock record names, or null when the record is absent or incomplete. */
async function readMergeLockHolder(recordPath: string, host: MergeLockHost): Promise<number | null> {
  const record = await host.readTextIfPresent(recordPath)
  const match = record === undefined ? null : /^(\d+)\n$/.exec(record)
  return match === null ? null : Number(match[1])
}

/** Whether an acquisition failure is the primitive's wait timeout. */
function isLockTimeout(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith(LOCK_TIMEOUT_PREFIX)
}

/** Ensure the lock file's directory exists. */
async function ensureLockDir(lockFile: string, host: MergeLockHost): Promise<void> {
  await mkdir(dirname(lockFile), { recursive: true, mode: host.directoryMode })
}

/**
 * Hold the lock until the returned release resolves.
 *
 * The race decides acquisition from the primitive's callback running (success)
 * versus its promise settling first (timeout or another failure). A literal
 * `withFileLock` resolves only after release, so it cannot win that race while
 * the lock is still held.
 */
async function holdLock(
  lockFile: string,
  waitMs: number,
  host: MergeLockHost,
): Promise<{ readonly release: () => Promise<void> } | MergeLockBusy> {
  await ensureLockDir(lockFile, host)
  let releaseGate: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve
  })
  let markAcquired: () => void = () => {}
  const acquiredSignal = new Promise<void>((resolve) => {
    markAcquired = resolve
  })
  const held = host.withFileLock(lockFile, async () => {
    markAcquired()
    await gate
  }, { waitMs })
  // The primitive resolves only after release, so a normal settlement before
  // acquisition would be a contract break; model it as the same error channel
  // so every non-acquisition outcome is handled once.
  const failure = held.then(
    () => ({ kind: 'error' as const, error: new Error('merge lock settled before it was acquired') }),
    (error: unknown) => ({ kind: 'error' as const, error }),
  )
  const first = await Promise.race([acquiredSignal.then(() => ({ kind: 'acquired' as const })), failure])
  if (first.kind === 'acquired') {
    return {
      release: async () => {
        releaseGate()
        await held
      },
    }
  }
  if (isLockTimeout(first.error)) {
    const lockPath = `${lockFile}.lock`
    return { holderPid: await readMergeLockHolder(lockPath, host), lockPath }
  }
  throw first.error
}

/** Create one repository's holdable merge lease over the supplied host lock. */
export function createMergeLease(repoPath: string, host: MergeLockHost): MergeLease {
  const lockFile = mergeLockFile(repoPath)
  let current: { readonly holderId: string; readonly release: () => Promise<void> } | null = null

  return {
    async acquire(holderId, options) {
      if (current !== null) {
        return current.holderId === holderId ? { ok: true } : { ok: false, holderPid: null, lockPath: `${lockFile}.lock` }
      }
      const held = await holdLock(lockFile, options?.waitMs ?? 0, host)
      if (!('release' in held)) return { ok: false, ...held }
      current = { holderId, release: held.release }
      return { ok: true }
    },

    async release(holderId) {
      if (current === null || current.holderId !== holderId) return
      const held = current
      current = null
      await held.release()
    },

    holder() {
      return current?.holderId ?? null
    },
  }
}

/** Result of one blocking merge-lock operation. */
export type MergeLockOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | ({ readonly ok: false } & MergeLockBusy & { readonly waitMs: number })

/**
 * Run one whole merge while holding the repository's cross-process merge lock,
 * waiting up to `waitMs` for a live holder. This is the original
 * `cowork_checkout_merge` exclusion, now expressed with the lease primitive.
 */
export async function withMergeLock<T>(
  repoPath: string,
  waitMs: number,
  operation: () => Promise<T>,
  host: MergeLockHost,
): Promise<MergeLockOutcome<T>> {
  const lockFile = mergeLockFile(repoPath)
  const held = await holdLock(lockFile, waitMs, host)
  if (!('release' in held)) return { ok: false, ...held, waitMs }
  try {
    return { ok: true, value: await operation() }
  } finally {
    await held.release()
  }
}
