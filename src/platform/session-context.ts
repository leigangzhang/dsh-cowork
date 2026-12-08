/**
 * Read one session's context pressure, stage id, and dispatcher-execution
 * marker from the host's session-projection snapshot.
 *
 * The module is the single reader shared by the runtime-context line and the
 * tool guard, so both report the same number. It holds no cache and writes
 * nothing: the snapshot materializes the registry's eagerly folded cells, and
 * the guard must see the latest sample at the moment of the call.
 *
 * The read uses the snapshot face rather than the raw unit state: the
 * `contextPressure` state carries the last provider sample, while the
 * `projectedTokens` view field is what the client's context meter shows and the
 * number that reacts when compaction changes the surface. A deployment without
 * the registry or its units is not a startup failure: the line reports the
 * sample as unknown and the guard allows the call, because a missing meter must
 * not turn every push into a refusal.
 */
import { extractStageId, isDispatcherExecutionTitle } from '../domains/context/context-cap.js'

/** The projection keys this module reads; one snapshot serves both facts. */
const CONTEXT_KEYS = ['contextPressure', 'title'] as const

/** Structural mirror of the host's `sessionProjections.snapshot`. */
export interface SessionProjectionsPort {
  snapshot(session: unknown, keys?: readonly string[]): SessionProjectionsSnapshot | undefined
}

/** The provider-validated values of one projection snapshot. */
export interface SessionProjectionsSnapshot {
  readonly values?: Readonly<Record<string, unknown>>
}

/** The slice of a DSH session this module reads. */
export interface SessionContextSession {
  readonly id: string
}

/** One session's current context facts. */
export interface SessionContextReading {
  /** Prompt-side pressure of the next request, or its last sample; absent until the host reports usage. */
  readonly usedTokens: number | undefined
  /** Stage id from the session title; absent when the title carries none or no title exists. */
  readonly stageId: string | undefined
  /** Whether the title marks a dispatcher-mode execution session. */
  readonly dispatcherExecution: boolean
}

/** Failures-only logger; a read must never break prompt assembly or a tool call. */
export interface SessionContextDeps {
  log?(message: string): void
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** One snapshot read; a host failure is logged and reported as absent. */
function readValues(
  projections: SessionProjectionsPort | undefined,
  session: SessionContextSession,
  deps: SessionContextDeps | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (projections === undefined) return undefined
  try {
    const snapshot = projections.snapshot(session, CONTEXT_KEYS)
    const values = snapshot?.values
    return values !== null && typeof values === 'object' ? values : undefined
  } catch (error) {
    deps?.log?.(`cowork: session projection snapshot failed for session ${session.id}: ${describeError(error)}`)
    return undefined
  }
}

/** A finite non-negative token count, or undefined for anything else. */
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined
}

/**
 * The context pressure one snapshot reports.
 *
 * `projectedTokens` prices the next request (the last provider sample plus the
 * surface movement since), which is the number the handoff line should use;
 * `pressureTokens` is the raw last sample and the fallback for a host whose
 * token meter publishes only that field. Output tokens are excluded by both, so
 * a streaming response does not inflate the reading.
 */
function usedTokensOf(values: Readonly<Record<string, unknown>> | undefined): number | undefined {
  const state = values?.contextPressure
  if (state === null || typeof state !== 'object') return undefined
  const record = state as { projectedTokens?: unknown; pressureTokens?: unknown }
  return tokenCount(record.projectedTokens) ?? tokenCount(record.pressureTokens)
}

/**
 * The stage id one snapshot's title carries.
 *
 * The title is the host's folded `session/title` string; the dispatch
 * convention puts the stage id in it (for example `K5 …`). A title without a
 * stage-shaped token yields no id, and the line says so instead of guessing.
 */
function stageIdOf(values: Readonly<Record<string, unknown>> | undefined): string | undefined {
  const title = values?.title
  return typeof title === 'string' ? extractStageId(title) : undefined
}

/** Whether one snapshot's title marks a dispatcher-mode execution session. */
function dispatcherExecutionOf(values: Readonly<Record<string, unknown>> | undefined): boolean {
  const title = values?.title
  return isDispatcherExecutionTitle(typeof title === 'string' ? title : undefined)
}

/** The context pressure the host's token meter reports for one session. */
export function readUsedTokens(
  projections: SessionProjectionsPort | undefined,
  session: SessionContextSession,
  deps?: SessionContextDeps,
): number | undefined {
  return usedTokensOf(readValues(projections, session, deps))
}

/** Read the pressure, the stage id, and the dispatcher-execution marker from one snapshot. */
export function readSessionContext(
  projections: SessionProjectionsPort | undefined,
  session: SessionContextSession,
  deps?: SessionContextDeps,
): SessionContextReading {
  const values = readValues(projections, session, deps)
  return {
    usedTokens: usedTokensOf(values),
    stageId: stageIdOf(values),
    dispatcherExecution: dispatcherExecutionOf(values),
  }
}
