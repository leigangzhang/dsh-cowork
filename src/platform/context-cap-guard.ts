/**
 * Tool guard for the context stop line.
 *
 * Registered through the host's monotonic `ctx.tools.guard`, which runs after
 * the extensible pre-execute listeners and before the tool body: returning a
 * string denies the call with that model-facing reason, and no later listener
 * can turn the denial back into permission. The guard protects the three
 * actions that cost a turn or leave a record behind — `git push`, `gh pr
 * create`, and dispatching an independent reviewer — once the session's
 * provider-reported context reaches its stop limit: the larger pair for a
 * dispatcher-mode execution session, the default pair otherwise.
 *
 * The guard fails open on purpose: a host without the token meter, or a
 * projection read that throws, reports no sample, and a missing meter must not
 * brick every push. The runtime-context line says "unknown" in that case.
 */
import { contextCapDenial, contextLevel, protectedActionOf, selectContextLimits } from '../domains/context/context-cap.js'
import type { ContextLimits } from '../domains/context/context-cap.js'
import { readSessionContext } from './session-context.js'
import type { SessionContextSession, SessionProjectionsPort } from './session-context.js'

/** The slice of one pending tool call the guard reads. */
export interface ContextCapGuardExecution {
  readonly name: string
  readonly arguments: unknown
  readonly agent?: { readonly session?: SessionContextSession }
}

/** Injected limits and the shared session reader. */
export interface ContextCapGuardDeps {
  /** Default caps: every session without the dispatcher-execution marker. */
  readonly limits: ContextLimits
  /** Caps the `【执行】` title marker selects. */
  readonly dispatcherExecutionLimits: ContextLimits
  readonly projections?: SessionProjectionsPort
  log?(message: string): void
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the `tools.guard` adapter.
 *
 * A call is denied only when the tool is one of the three protected actions,
 * the caller has a session, and that session's sample is at or past the stop
 * limit. Everything else — other tools, other commands, an unknown sample —
 * passes through unchanged.
 */
export function createContextCapGuard(
  deps: ContextCapGuardDeps,
): (execution: ContextCapGuardExecution) => string | undefined {
  return (execution) => {
    try {
      const action = protectedActionOf(execution.name, execution.arguments)
      if (action === null) return undefined
      const session = execution.agent?.session
      if (session === undefined) return undefined
      const reading = readSessionContext(deps.projections, session, deps)
      if (reading.usedTokens === undefined) return undefined
      const limits = selectContextLimits(reading.dispatcherExecution, deps.limits, deps.dispatcherExecutionLimits)
      if (contextLevel(reading.usedTokens, limits) !== 'stop') return undefined
      return contextCapDenial(action, { usedTokens: reading.usedTokens, limits })
    } catch (error) {
      // The pipeline turns a throwing guard into a failed tool call; a broken
      // reading must not make every protected action impossible.
      deps.log?.(`cowork: context cap guard failed: ${describeError(error)}`)
      return undefined
    }
  }
}
