/**
 * Read one session's context pressure and stage id from the host's
 * session-projection registry.
 *
 * The module is the single reader shared by the runtime-context line and the
 * tool guard, so both report the same number. It holds no cache and writes
 * nothing: a projection read is O(1) after the registry's eager fold, and the
 * guard must see the latest sample at the moment of the call.
 *
 * `sessionProjections` and its `contextPressure` unit belong to the host's
 * base composition. A deployment without them is not a startup failure: the
 * line reports the sample as unknown and the guard allows the call, because a
 * missing meter must not turn every push into a refusal.
 */
import { extractStageId } from '../domains/context/context-cap.js'

/** Structural mirror of the host's `sessionProjections.stateOf`. */
export interface SessionProjectionsPort {
  stateOf(session: unknown, key: string): unknown
}

/** The slice of a DSH session this module reads. */
export interface SessionContextSession {
  readonly id: string
}

/** One session's current context facts. */
export interface SessionContextReading {
  /** Prompt-side pressure of the newest request or its projection; absent until the host reports usage. */
  readonly usedTokens: number | undefined
  /** Stage id from the session title; absent when the title carries none or no title exists. */
  readonly stageId: string | undefined
}

/** Failures-only logger; a read must never break prompt assembly or a tool call. */
export interface SessionContextDeps {
  log?(message: string): void
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One projection read; a host failure is logged and reported as absent. */
function readProjection(
  projections: SessionProjectionsPort,
  session: SessionContextSession,
  key: string,
  deps: SessionContextDeps | undefined,
): unknown {
  try {
    return projections.stateOf(session, key)
  } catch (error) {
    deps?.log?.(`cowork: session projection '${key}' failed for session ${session.id}: ${describeError(error)}`)
    return undefined
  }
}

/** A finite non-negative token count, or undefined for anything else. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/**
 * The context pressure the host's token meter reports for one session.
 *
 * `projectedTokens` prices the next request (the last provider sample plus the
 * surface movement since), which is the number the handoff line should use;
 * `pressureTokens` is the raw last sample and is the fallback. Output tokens
 * are excluded by both, so a streaming response does not inflate the reading.
 */
export function readUsedTokens(
  projections: SessionProjectionsPort | undefined,
  session: SessionContextSession,
  deps?: SessionContextDeps,
): number | undefined {
  if (projections === undefined) return undefined
  const state = readProjection(projections, session, 'contextPressure', deps)
  if (state === null || typeof state !== 'object') return undefined
  const record = state as { projectedTokens?: unknown; pressureTokens?: unknown }
  return tokenCount(record.projectedTokens) ?? tokenCount(record.pressureTokens)
}

/**
 * The stage id the session title carries.
 *
 * The title is the host's folded `session/title` string; the dispatch
 * convention puts the stage id in it (for example `K5 …`). A title without a
 * stage-shaped token yields no id, and the line says so instead of guessing.
 */
export function readStageId(
  projections: SessionProjectionsPort | undefined,
  session: SessionContextSession,
  deps?: SessionContextDeps,
): string | undefined {
  if (projections === undefined) return undefined
  const title = readProjection(projections, session, 'title', deps)
  return typeof title === 'string' ? extractStageId(title) : undefined
}

/** Read both context facts for one session. */
export function readSessionContext(
  projections: SessionProjectionsPort | undefined,
  session: SessionContextSession,
  deps?: SessionContextDeps,
): SessionContextReading {
  return {
    usedTokens: readUsedTokens(projections, session, deps),
    stageId: readStageId(projections, session, deps),
  }
}
