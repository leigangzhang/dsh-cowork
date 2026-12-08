/**
 * `cowork_wait`: wait inside one tool call for a GitHub run, a pull request's
 * checks, or a session event.
 *
 * The wait runs in this process, not in the model loop: the tool probes on an
 * interval and returns the settled result or a bounded timeout. That is the
 * mechanism that replaces `sleep 60; gh run view …` polling — a dispatcher or
 * stage session spends one tool call, not one model turn per poll (PC6, A6).
 *
 * Every outside dependency is injected: the `gh` seam, the session-event
 * subscription, the clock, and the sleep. The unit tests drive the whole state
 * machine with those seams; the real host wires the plugin's own `ctx.on`
 * subscription and a bounded `sync` spawn.
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { waitFor } from '../domains/context/wait.js'
import type { WaitOutcome } from '../domains/context/wait.js'
import { failure, success } from '../platform/tool-model.js'
import { WAIT_TARGETS, boundedWaitTimeout, sleepMs } from '../platform/wait-ports.js'
import type {
  GitHubCommandResult,
  GitHubCommandPort,
  SessionEventPort,
  WaitSessionEvent,
  WaitSettings,
  WaitTarget,
} from '../platform/wait-ports.js'
import type { CoworkToolDeps } from '../platform/tool-runtime.js'
import { renderJson, toJson } from '../platform/tool-runtime.js'

/** Longest run id / PR number / event name echoed in the result. */
const TEXT_MAX = 200

/** Cut one value to a bounded single line. */
function bounded(value: string, max = TEXT_MAX): string {
  const flat = value.replace(/\s+/gu, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** Parse one `gh --json` payload. */
function parseJsonOutput(result: GitHubCommandResult, command: string): unknown {
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`${command} returned non-JSON output (exit ${String(result.code)}): ${bounded(result.stderr || result.stdout, 300)}`)
  }
}

/** Build the probe and describe-note for one target. */
interface WaitPlan<T> {
  probe(): Promise<T | null> | T | null
  describe(value: T): string
  cleanup?(): void
}

/** The `gh run view` plan. */
function githubRunPlan(runId: string, gh: GitHubCommandPort, settings: WaitSettings): WaitPlan<string> {
  return {
    probe: () => {
      const result = gh.run(['run', 'view', runId, '--json', 'status,conclusion'], settings.commandTimeoutMs)
      if (!result.ok) {
        throw new Error(`gh run view ${runId} failed (exit ${String(result.code)}): ${bounded(result.stderr, 300)}`)
      }
      const payload = parseJsonOutput(result, 'gh run view')
      const record = payload !== null && typeof payload === 'object' ? payload as { status?: unknown; conclusion?: unknown } : {}
      if (record.status !== 'completed') return null
      const conclusion = typeof record.conclusion === 'string' && record.conclusion !== '' ? record.conclusion : 'completed'
      return conclusion
    },
    describe: (conclusion) => `run ${runId} completed: ${conclusion}`,
  }
}

/** The `gh pr checks` plan. */
function prChecksPlan(pr: number, gh: GitHubCommandPort, settings: WaitSettings): WaitPlan<string> {
  return {
    probe: () => {
      const result = gh.run(['pr', 'checks', String(pr), '--json', 'bucket,name,state'], settings.commandTimeoutMs)
      // `gh pr checks` exits 8 while checks are pending; only an unparseable
      // payload or a hard failure is an error.
      if (!result.ok && result.code !== 8) {
        throw new Error(`gh pr checks ${String(pr)} failed (exit ${String(result.code)}): ${bounded(result.stderr, 300)}`)
      }
      const payload = parseJsonOutput(result, 'gh pr checks')
      if (!Array.isArray(payload)) throw new Error(`gh pr checks ${String(pr)} returned no array`)
      const rows = payload as Array<{ bucket?: unknown; name?: unknown; state?: unknown }>
      const pending = rows.filter((row) => row.bucket === 'pending')
      if (pending.length > 0) return null
      const failed = rows.filter((row) => row.bucket === 'fail' || row.bucket === 'cancel')
      if (failed.length > 0) return `failed (${String(failed.length)} check(s))`
      return `passed (${String(rows.length)} check(s))`
    },
    describe: (verdict) => `PR ${String(pr)} checks ${verdict}`,
  }
}

/** The session-event plan: subscribe once, then probe the bounded buffer. */
function sessionEventPlan(
  sessionId: string,
  event: string,
  port: SessionEventPort,
): WaitPlan<WaitSessionEvent> {
  let seen: WaitSessionEvent | null = null
  const unsubscribe = port.subscribe((received) => {
    if (seen === null && received.sessionId === sessionId && received.type === event) seen = received
  })
  return {
    probe: () => seen,
    describe: (matched) => `session ${matched.sessionId} emitted ${matched.type}`,
    cleanup: unsubscribe,
  }
}

/** One validated wait request. */
interface WaitRequest {
  readonly target: WaitTarget
  readonly timeoutMs: number
  readonly plan: WaitPlan<unknown>
}

/** Read one argument as a positive integer, or `null`. */
function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

/**
 * Validate the target-specific arguments and build its wait plan.
 *
 * The tool's parameter schema fixes `target` to the three values, so this
 * function reads it as {@link WaitTarget}; the per-target builders are the one
 * place the arguments differ. A malformed request returns a failure envelope
 * instead of throwing: a model that names the wrong target gets one corrective
 * result, not a stack.
 */
function planFor(args: Record<string, unknown>, deps: CoworkToolDeps): WaitRequest | ReturnType<typeof failure> {
  const settings = deps.wait
  if (settings === undefined) return failure('wait/unavailable', 'the plugin has no wait settings')
  const timeoutMs = boundedWaitTimeout(args.timeoutMs, settings)
  const target = args.target as WaitTarget
  const builders: Record<WaitTarget, () => WaitRequest | ReturnType<typeof failure>> = {
    'github-run': () => {
      const runId = typeof args.runId === 'string' && /^\d+$/u.test(args.runId.trim()) ? args.runId.trim() : null
      if (runId === null) return failure('wait/invalid', 'github-run needs a numeric runId')
      if (deps.github === undefined) return failure('wait/unavailable', 'no gh command port is wired in this host')
      return { target, timeoutMs, plan: githubRunPlan(runId, deps.github, settings) as WaitPlan<unknown> }
    },
    'pr-checks': () => {
      const pr = positiveInteger(args.pr)
      if (pr === null) return failure('wait/invalid', 'pr-checks needs a positive integer pr number')
      if (deps.github === undefined) return failure('wait/unavailable', 'no gh command port is wired in this host')
      return { target, timeoutMs, plan: prChecksPlan(pr, deps.github, settings) as WaitPlan<unknown> }
    },
    'session-event': () => {
      const sessionId = typeof args.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId.trim() : null
      const event = typeof args.event === 'string' && args.event.trim() !== '' ? args.event.trim() : null
      if (sessionId === null || event === null) {
        return failure('wait/invalid', 'session-event needs sessionId and event (for example "turn/end")')
      }
      if (deps.sessionEvents === undefined) return failure('wait/unavailable', 'no session-event subscription is wired in this host')
      return {
        target,
        timeoutMs,
        plan: sessionEventPlan(sessionId, event, deps.sessionEvents) as WaitPlan<unknown>,
      }
    },
  }
  return builders[target]()
}

/** The JSON value one outcome renders. */
function outcomeValue(
  target: WaitTarget,
  timeoutMs: number,
  outcome: WaitOutcome<unknown>,
  describe: (value: unknown) => string,
): Record<string, unknown> {
  return {
    ok: true,
    target,
    state: outcome.state,
    timeoutMs,
    attempts: outcome.attempts,
    elapsedMs: outcome.elapsedMs,
    ...(outcome.state === 'reached' && outcome.value !== undefined ? { value: outcome.value, detail: describe(outcome.value) } : {}),
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
  }
}

/** Register `cowork_wait`. */
export function registerWaitTools(ctx: unknown, deps: CoworkToolDeps): Array<() => void> {
  const host = ctx as { tools: { register(definition: ToolDefinition): () => void } }
  return [host.tools.register(defineTool({
    name: 'cowork_wait',
    description:
      'Wait inside one call for a GitHub run, a PR\'s checks, or a session event; returns the settled result or a bounded timeout. Use it instead of sleep or repeated polling. A timeout is a normal result (`state: "timeout"`), not an error.',
    parameters: {
      target: {
        type: 'string',
        required: true,
        enum: [...WAIT_TARGETS],
        description: 'What to wait for: github-run, pr-checks, or session-event.',
      },
      runId: { type: 'string', description: 'GitHub run id; required for github-run.' },
      pr: { type: 'integer', description: 'Pull request number; required for pr-checks.' },
      sessionId: { type: 'string', description: 'Session id; required for session-event.' },
      event: { type: 'string', description: 'Exact session event type, e.g. turn/end; required for session-event.' },
      timeoutMs: { type: 'integer', description: 'Budget in milliseconds; clamped to the configured bounds.' },
    },
    output: { schema: { type: 'json' }, render: renderJson },
    execute: async (args, exec) => {
      void exec
      const settings = deps.wait
      if (settings === undefined) return toJson(failure('wait/unavailable', 'the plugin has no wait settings'))
      const clock = deps.clock ?? (() => new Date())
      const delay = deps.sleep ?? sleepMs
      let request: WaitRequest | undefined
      try {
        const planned = planFor(args as Record<string, unknown>, deps)
        if ('ok' in planned && planned.ok === false) return toJson(planned)
        request = planned as WaitRequest
        const outcome = await waitFor({
          probe: () => request!.plan.probe(),
          timeoutMs: request!.timeoutMs,
          intervalMs: Math.min(settings.intervalMs, request!.timeoutMs),
          now: () => clock().getTime(),
          delay,
        })
        return toJson(success(outcomeValue(request!.target, request!.timeoutMs, outcome, request!.plan.describe)))
      } catch (error) {
        // A subscription or probe that cannot even start is a tool failure with
        // an actionable message, not a refused wait.
        return toJson(failure('wait/unavailable', error instanceof Error ? error.message : String(error)))
      } finally {
        request?.plan.cleanup?.()
      }
    },
  }))]
}
