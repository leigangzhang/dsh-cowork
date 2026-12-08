/**
 * Bounded, per-session memory of tool requests this plugin refused.
 *
 * The store backs the PC9 rule: an identical request (same tool, same
 * canonical arguments) after a refusal is refused immediately with the earlier
 * reason quoted, instead of running the same doomed call again. It is
 * deliberately in-memory and small: the fact only has to live as long as the
 * session that produced it, and losing it on host restart is safe — the request
 * is simply evaluated again instead of being called "repeated".
 */
import { requestFingerprint } from './execution-policy.js'

/** One recorded refusal. */
export interface DeniedRequest {
  /** Tool name as the model called it. */
  readonly toolName: string
  /** The model-facing reason the first call was refused. */
  readonly reason: string
}

/** How many refusals one session retains; the oldest is dropped first. */
export const DENIED_REQUESTS_PER_SESSION = 32

/** How many sessions retain refusals; the least recently inserted is dropped. */
export const DENIED_SESSIONS = 64

/**
 * The refusal memory shared by the guard and the pre-execute observer.
 *
 * Both writers record the reason the model actually saw, so a repeat quotes the
 * real refusal rather than a generic sentence. Reads never create storage.
 */
export class DeniedRequestStore {
  private readonly bySession = new Map<string, Map<string, DeniedRequest>>()
  private readonly perSession: number
  private readonly sessions: number

  constructor(perSession: number = DENIED_REQUESTS_PER_SESSION, sessions: number = DENIED_SESSIONS) {
    this.perSession = perSession
    this.sessions = sessions
  }

  /** Record one refusal; re-recording a fingerprint replaces its reason. */
  record(sessionId: string, toolName: string, args: unknown, reason: string): void {
    if (sessionId === '') return
    let entries = this.bySession.get(sessionId)
    if (entries === undefined) {
      entries = new Map()
      this.bySession.set(sessionId, entries)
      while (this.bySession.size > this.sessions) {
        const oldest = this.bySession.keys().next().value
        if (oldest === undefined) break
        this.bySession.delete(oldest)
      }
    }
    const fingerprint = requestFingerprint(toolName, args)
    entries.delete(fingerprint)
    entries.set(fingerprint, { toolName, reason })
    while (entries.size > this.perSession) {
      const oldest = entries.keys().next().value
      if (oldest === undefined) break
      entries.delete(oldest)
    }
  }

  /** The earlier refusal for one request, or `undefined`. */
  find(sessionId: string, toolName: string, args: unknown): DeniedRequest | undefined {
    return this.bySession.get(sessionId)?.get(requestFingerprint(toolName, args))
  }

  /** Number of sessions currently retaining refusals; for tests and diagnostics. */
  size(): number {
    return this.bySession.size
  }
}
