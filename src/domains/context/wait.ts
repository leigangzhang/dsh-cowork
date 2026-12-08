/**
 * The bounded wait loop behind `cowork_wait`.
 *
 * A wait is one probe repeated with a fixed interval until the probe settles or
 * the deadline passes. The loop is pure: the caller injects the clock, the
 * delay, and the probe, so a test proves the deadline and retry behavior
 * without a wall clock, a network, or a real subprocess.
 *
 * The loop never runs forever:
 * - a probe that throws is retried until the deadline, and the last error is
 *   returned in the outcome;
 * - the interval is shortened to the remaining time so the loop cannot sleep
 *   past the deadline;
 * - a hard attempt cap backstops a clock that does not advance.
 */

/** How one wait ended. */
export type WaitState = 'reached' | 'timeout' | 'error'

/** The outcome of one bounded wait. */
export interface WaitOutcome<T> {
  readonly state: WaitState
  readonly value?: T
  /** Number of probe calls, including the one that settled. */
  readonly attempts: number
  /** Milliseconds of injected clock time the wait consumed. */
  readonly elapsedMs: number
  /** Last probe error; present for `error` and for a timeout that saw failures. */
  readonly error?: string
}

/** Everything the loop reads from its caller. */
export interface WaitLoopInput<T> {
  /** One probe: a settled value, or `null` while the target is still running. */
  probe(): Promise<T | null> | T | null
  /** Injected clock in milliseconds. */
  now(): number
  /** Injected sleep; the real implementation uses `setTimeout`. */
  delay(ms: number): Promise<void>
  /** Total budget in milliseconds. */
  timeoutMs: number
  /** Delay between probes; the last delay is shortened to the remaining budget. */
  intervalMs: number
}

/** Safety cap for a clock that does not advance; unreachable with real time. */
const MAX_ATTEMPTS = 10_000

/** Whether `value` is a settled result rather than "not yet". */
function settled<T>(value: T | null): value is T {
  return value !== null
}

/** Describe one thrown probe value. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** The outcome of one probe: settled with a value, or not yet with an optional failure. */
interface ProbeResult<T> {
  readonly settled: boolean
  readonly value?: T
  readonly error?: string
}

/** Run one probe, containing its failure as a value. */
async function probeOnce<T>(probe: () => Promise<T | null> | T | null): Promise<ProbeResult<T>> {
  try {
    const value = await probe()
    return settled(value) ? { settled: true, value } : { settled: false }
  } catch (error) {
    return { settled: false, error: describeError(error) }
  }
}

/** The closing outcome when the deadline has passed. */
function deadlineOutcome<T>(attempts: number, elapsedMs: number, error: string | undefined): WaitOutcome<T> {
  return {
    state: error === undefined ? 'timeout' : 'error',
    attempts,
    elapsedMs,
    ...(error === undefined ? {} : { error }),
  }
}

/**
 * Run one bounded wait.
 *
 * The first probe runs immediately, so a target already in its final state
 * returns without sleeping. The deadline is exclusive at the end: when the
 * remaining budget reaches zero after a probe, the loop stops before another
 * probe.
 */
export async function waitFor<T>(input: WaitLoopInput<T>): Promise<WaitOutcome<T>> {
  const startedAt = input.now()
  const timeoutMs = Number.isFinite(input.timeoutMs) ? Math.max(0, Math.trunc(input.timeoutMs)) : 0
  const intervalMs = Number.isFinite(input.intervalMs) ? Math.max(1, Math.trunc(input.intervalMs)) : 1
  let attempts = 0
  let lastError: string | undefined

  for (;;) {
    if (attempts >= MAX_ATTEMPTS) {
      return { state: 'error', attempts, elapsedMs: input.now() - startedAt, error: 'wait exceeded its attempt cap' }
    }
    attempts += 1
    const result = await probeOnce(input.probe)
    if (result.settled) {
      return { state: 'reached', value: result.value as T, attempts, elapsedMs: input.now() - startedAt }
    }
    lastError = result.error ?? lastError
    const remaining = startedAt + timeoutMs - input.now()
    if (remaining <= 0) return deadlineOutcome(attempts, input.now() - startedAt, lastError)
    await input.delay(Math.min(intervalMs, remaining))
  }
}
