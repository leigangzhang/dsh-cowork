/**
 * Behavior tests for the bounded wait loop.
 *
 * The loop is driven by an injected clock and delay, so the deadline, the
 * retry cadence, and the attempt cap are deterministic: no test sleeps, no test
 * touches a network, and the elapsed time is the injected clock's arithmetic.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { waitFor } = await import('../../../src/domains/context/wait.ts')

/** A clock and delay pair that advances only when the loop delays. */
function fakeTime(start = 0) {
  let now = start
  const delays = []
  return {
    delays,
    now: () => now,
    delay: async (ms) => {
      delays.push(ms)
      now += ms
    },
  }
}

test('a probe that is already settled returns immediately', async () => {
  const clock = fakeTime()
  const outcome = await waitFor({
    probe: () => 'ready',
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 10_000,
    intervalMs: 1_000,
  })
  assert.deepEqual(outcome, { state: 'reached', value: 'ready', attempts: 1, elapsedMs: 0 })
  assert.deepEqual(clock.delays, [])
})

test('a target that settles on the third probe returns its value', async () => {
  const clock = fakeTime()
  const values = [null, null, 'done']
  const outcome = await waitFor({
    probe: () => values.shift() ?? null,
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 10_000,
    intervalMs: 1_000,
  })
  assert.deepEqual(outcome, { state: 'reached', value: 'done', attempts: 3, elapsedMs: 2_000 })
  assert.deepEqual(clock.delays, [1_000, 1_000])
})

test('a target that never settles ends at the deadline, never past it', async () => {
  const clock = fakeTime()
  const outcome = await waitFor({
    probe: () => null,
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 2_500,
    intervalMs: 1_000,
  })
  assert.equal(outcome.state, 'timeout')
  assert.equal(outcome.attempts, 4)
  assert.equal(outcome.elapsedMs, 2_500)
  assert.deepEqual(clock.delays, [1_000, 1_000, 500])
})

test('a zero budget still probes once before reporting the timeout', async () => {
  const clock = fakeTime()
  const outcome = await waitFor({
    probe: () => null,
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 0,
    intervalMs: 1_000,
  })
  assert.equal(outcome.state, 'timeout')
  assert.equal(outcome.attempts, 1)
  assert.deepEqual(clock.delays, [])
})

test('a probe error is retried and its last message reported at the deadline', async () => {
  const clock = fakeTime()
  let calls = 0
  const outcome = await waitFor({
    probe: () => {
      calls += 1
      throw new Error(`probe failed ${String(calls)}`)
    },
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 2_000,
    intervalMs: 1_000,
  })
  assert.equal(outcome.state, 'error')
  assert.match(String(outcome.error), /probe failed 3/u)
  assert.equal(outcome.attempts, 3)
  assert.equal(outcome.elapsedMs, 2_000)
})

test('a probe that recovers after one error still reaches the target', async () => {
  const clock = fakeTime()
  let calls = 0
  const outcome = await waitFor({
    probe: () => {
      calls += 1
      if (calls === 1) throw new Error('transient')
      return 'ok'
    },
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 5_000,
    intervalMs: 1_000,
  })
  assert.deepEqual(outcome, { state: 'reached', value: 'ok', attempts: 2, elapsedMs: 1_000 })
})

test('a clock that never advances hits the attempt cap instead of spinning forever', async () => {
  const outcome = await waitFor({
    probe: () => null,
    now: () => 0,
    delay: async () => {},
    timeoutMs: 10_000,
    intervalMs: 1_000,
  })
  assert.equal(outcome.state, 'error')
  assert.equal(outcome.attempts, 10_000)
  assert.match(String(outcome.error), /attempt cap/u)
})

test('a non-finite timeout is treated as an immediate deadline', async () => {
  const clock = fakeTime()
  const outcome = await waitFor({
    probe: () => null,
    now: clock.now,
    delay: clock.delay,
    timeoutMs: Number.NaN,
    intervalMs: 1_000,
  })
  assert.equal(outcome.state, 'timeout')
  assert.equal(outcome.attempts, 1)
})

test('a timeout outcome carries no error field and keeps the exact attempt count', async () => {
  const clock = fakeTime()
  const outcome = await waitFor({
    probe: () => null,
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 0,
    intervalMs: 1_000,
  })
  assert.deepEqual(outcome, { state: 'timeout', attempts: 1, elapsedMs: 0 })
})

test('a probe error keeps its exact message, and a thrown non-Error keeps its text', async () => {
  const errorClock = fakeTime()
  const fromError = await waitFor({
    probe: async () => { throw new Error('boom') },
    now: errorClock.now,
    delay: errorClock.delay,
    timeoutMs: 0,
    intervalMs: 1_000,
  })
  assert.equal(fromError.error, 'boom')

  const stringClock = fakeTime()
  const fromString = await waitFor({
    probe: async () => { throw 'port offline' },
    now: stringClock.now,
    delay: stringClock.delay,
    timeoutMs: 0,
    intervalMs: 1_000,
  })
  assert.equal(fromString.error, 'port offline')
})

test('a non-finite interval falls back to a 1 ms wait', async () => {
  const clock = fakeTime()
  const outcome = await waitFor({
    probe: () => null,
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 2,
    intervalMs: Number.NaN,
  })
  assert.equal(outcome.state, 'timeout')
  assert.equal(outcome.attempts, 3)
  assert.deepEqual(clock.delays, [1, 1])
})

test('elapsed time is the distance from the starting clock, not the sum of both ends', async () => {
  const reachedClock = fakeTime(5_000)
  const values = [null, 'done']
  const reached = await waitFor({
    probe: () => values.shift() ?? null,
    now: reachedClock.now,
    delay: reachedClock.delay,
    timeoutMs: 10_000,
    intervalMs: 1_000,
  })
  assert.equal(reached.elapsedMs, 1_000)

  const timeoutClock = fakeTime(5_000)
  const timedOut = await waitFor({
    probe: () => null,
    now: timeoutClock.now,
    delay: timeoutClock.delay,
    timeoutMs: 2_500,
    intervalMs: 1_000,
  })
  assert.equal(timedOut.elapsedMs, 2_500)

  const frozen = await waitFor({
    probe: () => null,
    now: () => 5_000,
    delay: async () => {},
    timeoutMs: 10_000,
    intervalMs: 1_000,
  })
  assert.equal(frozen.state, 'error')
  assert.equal(frozen.elapsedMs, 0)
})

test('a failed probe followed by a silent one keeps the first error', async () => {
  const clock = fakeTime()
  let calls = 0
  const outcome = await waitFor({
    probe: () => {
      calls += 1
      if (calls === 1) throw new Error('first probe failed')
      return null
    },
    now: clock.now,
    delay: clock.delay,
    timeoutMs: 1_000,
    intervalMs: 1_000,
  })
  assert.equal(outcome.state, 'error')
  assert.equal(outcome.error, 'first probe failed')
})
