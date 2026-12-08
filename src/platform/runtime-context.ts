/**
 * Per-session runtime-context line: the session id, the stage id, the used
 * context, and the handoff/stop limits, re-evaluated at every prompt assembly.
 * The title also selects the caps: the larger pair for a dispatcher-mode
 * execution session, the default pair otherwise.
 *
 * DSH models a runtime context as a dynamic contribution materialized as a
 * durable user-role snapshot, not a static prompt section. That is the right
 * home for a value that changes each step: the host re-projects the snapshot
 * only when its text differs, and a deployment can suppress optional runtime
 * context without disabling the enforcement in the tool pipeline. The line is
 * registered as `required` because it carries the cap the guard enforces.
 *
 * The module depends only on structural ports, so it is unit-testable without
 * a running host; the plugin wires the real services in src/app/apply.ts.
 */
import { runtimeContextLine, selectContextLimits } from '../domains/context/context-cap.js'
import type { ContextLimits } from '../domains/context/context-cap.js'
import { readSessionContext } from './session-context.js'
import type { SessionContextSession, SessionProjectionsPort } from './session-context.js'

/** Registration name; one runtime-context contribution per host process. */
export const COWORK_RUNTIME_CONTEXT_NAME = 'cowork:runtime-context'

/**
 * Sorted after the host's own runtime contexts (HARNESS_SOURCE 200, WEB_SURFACE
 * 210), so the session facts read last and never interleave with host policy.
 */
export const COWORK_RUNTIME_CONTEXT_ORDER = 220

/** Structural mirror of one host runtime-context contribution. */
export interface RuntimeContextContribution {
  name: string
  order: number
  required?: boolean
  interpolate?: boolean
  text: string | ((context: { agent?: RuntimeContextAgent }) => string)
}

/** The slice of a DSH agent the line reads. */
export interface RuntimeContextAgent {
  readonly id: string
  readonly session: SessionContextSession
}

/** The host service slice this module registers into. */
export interface RuntimeContextPromptHost {
  context(contribution: RuntimeContextContribution): () => void
}

/** Injected limits and the shared session reader. */
export interface RuntimeContextDeps {
  /** Default caps: every session without the dispatcher-execution marker. */
  readonly limits: ContextLimits
  /** Caps the `【执行】` title marker selects. */
  readonly dispatcherExecutionLimits: ContextLimits
  readonly projections?: SessionProjectionsPort
  log?(message: string): void
}

/** Handle returned by {@link registerRuntimeContext}. */
export interface RuntimeContextRegistration {
  /** Release the contribution; idempotent. */
  dispose(): void
  /** Whether the host accepted the contribution. */
  registered(): boolean
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Register the runtime-context contribution in the calling context's scope.
 *
 * A host refusal (for example a second plugin instance holding the same name)
 * is logged and reported through `registered()`, never thrown: plugin startup
 * and the tool guard must keep working without the line.
 */
export function registerRuntimeContext(
  host: RuntimeContextPromptHost,
  deps: RuntimeContextDeps,
): RuntimeContextRegistration {
  let release: (() => void) | null = null
  let disposed = false

  const text = (context: { agent?: RuntimeContextAgent }): string => {
    if (disposed) return ''
    const agent = context?.agent
    const session = agent?.session
    if (agent === undefined || session === undefined) return ''
    const reading = readSessionContext(deps.projections, session, deps)
    return runtimeContextLine({
      sessionId: session.id === '' ? agent.id : session.id,
      stageId: reading.stageId,
      usedTokens: reading.usedTokens,
      limits: selectContextLimits(reading.dispatcherExecution, deps.limits, deps.dispatcherExecutionLimits),
    })
  }

  try {
    const accepted = host.context({
      name: COWORK_RUNTIME_CONTEXT_NAME,
      order: COWORK_RUNTIME_CONTEXT_ORDER,
      required: true,
      interpolate: false,
      text,
    })
    if (typeof accepted !== 'function') {
      throw new Error(`${COWORK_RUNTIME_CONTEXT_NAME}: context() returned no disposer`)
    }
    release = accepted
  } catch (error) {
    deps.log?.(`cowork: runtime context registration failed: ${describeError(error)}`)
  }

  return {
    dispose: () => {
      disposed = true
      const accepted = release
      release = null
      if (accepted === null) return
      try {
        accepted()
      } catch (error) {
        deps.log?.(`cowork: runtime context disposer failed: ${describeError(error)}`)
      }
    },
    registered: () => release !== null,
  }
}
