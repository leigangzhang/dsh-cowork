/**
 * Assembly of the V0.5 K6 execution-point surface.
 *
 * The plugin's entry file owns the business composition; this module owns the
 * one non-business wiring the interception step adds: the synchronous execution
 * guard, the prepended pre-execute observer that records downstream refusals,
 * and the two host seams `cowork_wait` needs (a bounded `gh` spawn and the
 * session-event stream).
 *
 * Every registration is owned by a `ctx.effect` in the caller's fiber. A host
 * without `tools.guard`, or without `tools.schemas`, keeps loading: the guard is
 * simply absent, and the read-only member signal reports "unknown" (fail open).
 */
import { createDeniedRecorder, createExecutionGuard } from './execution-guard.js'
import type { ExecutionGuardAgent } from './execution-guard.js'
import { DeniedRequestStore } from '../domains/context/denied-requests.js'
import { createGitHubCommandPort } from './github-command.js'
import type { SessionProjectionsPort } from './session-context.js'
import type { GitHubCommandPort, SessionEventPort, WaitSessionEvent, WaitSettings } from './wait-ports.js'

/** The execution switches the wiring reads, structurally (no composition-root import). */
export interface ExecutionPointSettings {
  readonly guard: boolean
  readonly duplicateDenials: boolean
  readonly readOnlyMembers: boolean
  readonly wait: WaitSettings
  /** The host session projection snapshot; absent means "cannot read a title". */
  readonly sessionProjections?: SessionProjectionsPort
}

/** The tool-registry slice the wiring reads. */
interface ExecutionToolsService {
  guard?: (guard: (execution: never) => string | undefined) => () => void
  schemas?: (scope?: unknown) => readonly { name: string }[]
}

/** The Cordis context slice the wiring reads. */
interface ExecutionHostContext {
  effect(callback: () => () => void, label: string): () => void
  on(name: string, handler: (...args: never[]) => unknown, options?: { prepend?: boolean }): () => void
  tools?: ExecutionToolsService
}

/** The seams and limits the tools read after installation. */
export interface ExecutionPointDeps {
  readonly denied: DeniedRequestStore
  readonly github: GitHubCommandPort
  readonly sessionEvents: SessionEventPort
  readonly wait: WaitSettings
}

/**
 * The host session-event stream as the wait tool reads it.
 *
 * `session/event` carries `(session, event)` and the event type is the public
 * field a wait matches on; nothing else about the payload is retained.
 */
function createSessionEventPort(ctx: ExecutionHostContext): SessionEventPort {
  return {
    subscribe(listener: (event: WaitSessionEvent) => void): () => void {
      return ctx.on('session/event', (session: { id: string }, event: { type: string }) => {
        listener({ sessionId: session.id, type: event.type })
      })
    },
  }
}

/**
 * Register the interception surface and return the tool-visible seams.
 *
 * The denied-request store is created even when the host lacks `tools.guard`:
 * the tools that use the seam do not depend on the guard, and a later guard
 * installation by the host (an HMR reload) would otherwise start with no memory.
 */
export function installExecutionPoint(
  ctx: unknown,
  settings: ExecutionPointSettings,
  log: (message: string) => void,
): ExecutionPointDeps {
  const host = ctx as ExecutionHostContext
  const tools = host.tools
  const denied = new DeniedRequestStore()

  if (tools !== undefined && typeof tools.guard === 'function') {
    // The member signal is the host's public `tools.schemas(scope)`: a delegated
    // session whose visible surface has no write/edit is read-only.
    const schemas = typeof tools.schemas === 'function'
      ? (agent: ExecutionGuardAgent) => tools.schemas!(agent)
      : undefined
    host.effect(
      () => tools.guard!(createExecutionGuard({
        denied,
        ...(schemas === undefined ? {} : { schemas }),
        duplicateDenials: settings.duplicateDenials,
        waitGuard: settings.guard,
        rerunGuard: settings.guard,
        readOnlyMembers: settings.readOnlyMembers,
        supervisedSessions: settings.guard,
        ...(settings.sessionProjections === undefined ? {} : { projections: settings.sessionProjections }),
        log,
      })),
      'dsh-cowork: execution guard',
    )
  }

  // Record every pre-execute denial for the repeat rule. Registration is
  // optional and fail-open: a host that rejects the listener keeps the rest of
  // the plugin, and the guard still records the refusals it produces itself.
  if (settings.duplicateDenials) {
    host.effect(() => {
      try {
        const recorder = createDeniedRecorder({ denied, log })
        return host.on('tools/pre-execute', recorder as never, { prepend: true })
      } catch (error) {
        log(`denied-call recorder disabled: ${error instanceof Error ? error.message : String(error)}`)
        return () => {}
      }
    }, 'dsh-cowork: denied-call recorder')
  }

  return {
    denied,
    github: createGitHubCommandPort(),
    sessionEvents: createSessionEventPort(host),
    wait: settings.wait,
  }
}
