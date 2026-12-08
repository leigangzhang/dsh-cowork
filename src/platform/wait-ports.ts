/**
 * Host seams for `cowork_wait` and for the dispatcher/executor approval tools.
 *
 * The tool bodies stay in `src/tools/`; these structural ports are what
 * `src/app/apply.ts` wires to the real host and what the unit tests replace.
 * They live in `platform/` so neither the tool layer nor the dependency bag has
 * to import the other.
 */

/** One finished `gh` invocation; a non-zero exit is still a value. */
export interface GitHubCommandResult {
  readonly ok: boolean
  readonly stdout: string
  readonly stderr: string
  readonly code: number | null
}

/** The `gh` seam; tests inject a scripted result sequence. */
export interface GitHubCommandPort {
  run(args: readonly string[], timeoutMs: number): GitHubCommandResult
}

/** One host session event, reduced to the fields a wait matches on. */
export interface WaitSessionEvent {
  readonly sessionId: string
  readonly type: string
}

/** The host session-event seam (the plugin's own `ctx.on('session/event')`). */
export interface SessionEventPort {
  subscribe(listener: (event: WaitSessionEvent) => void): () => void
}

/** Bounds and cadence of one wait; all values come from plugin config. */
export interface WaitSettings {
  readonly defaultTimeoutMs: number
  readonly maxTimeoutMs: number
  readonly intervalMs: number
  readonly commandTimeoutMs: number
}

/** The three targets `cowork_wait` exposes to the model. */
export const WAIT_TARGETS = ['github-run', 'pr-checks', 'session-event'] as const

/** One wait target. */
export type WaitTarget = (typeof WAIT_TARGETS)[number]

/** The real wall-clock sleep behind the wait loop's injected seam. */
export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms)
  })
}

/**
 * Clamp one untrusted timeout into the configured window.
 *
 * The lower bound keeps every wait from becoming a busy spin, and the upper
 * bound keeps one tool call from holding a turn indefinitely. The model's value
 * is never trusted as-is, and an omitted value takes the configured default.
 */
export function boundedWaitTimeout(value: unknown, settings: WaitSettings): number {
  const requested = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : settings.defaultTimeoutMs
  return Math.min(Math.max(requested, 1_000), settings.maxTimeoutMs)
}
