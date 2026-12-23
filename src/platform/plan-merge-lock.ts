/**
 * Host adapter for the plan merge lock (PLAN-V0.7 L7).
 *
 * The isolated domain module owns the lease state and the lock-file protocol;
 * it takes the host file-lock primitive as a port so it stays pure. This
 * adapter supplies the installed `withFileLock`, the shared text reader, and
 * the state directory mode, and is the one import the tool and merge host use.
 * Its exports carry the `Host` prefix so the audit can tell the adapter apart
 * from the domain functions it wraps.
 */
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { DIR_MODE, readTextIfPresent } from '../store/atomic-json.js'
import {
  createMergeLease as createDomainMergeLease,
  withMergeLock as withDomainMergeLock,
  type MergeLease,
  type MergeLockHost,
  type MergeLockOutcome,
} from '../domains/isolation/merge-lock.js'

/** The installed host's file-lock primitive, projected onto the domain port. */
const HOST_LOCK: MergeLockHost = {
  withFileLock: async (file, operation, options) => {
    await withFileLock(file, operation, { waitMs: options.waitMs })
  },
  readTextIfPresent,
  directoryMode: DIR_MODE,
}

/** Create one repository's holdable merge lease over the installed host lock. */
export function createHostMergeLease(repoPath: string): MergeLease {
  return createDomainMergeLease(repoPath, HOST_LOCK)
}

/** Run one whole merge under the installed host merge lock. */
export function withHostMergeLock<T>(
  repoPath: string,
  waitMs: number,
  operation: () => Promise<T>,
  host: MergeLockHost = HOST_LOCK,
): Promise<MergeLockOutcome<T>> {
  return withDomainMergeLock(repoPath, waitMs, operation, host)
}
