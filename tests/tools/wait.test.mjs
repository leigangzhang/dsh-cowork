/**
 * Behavior tests for `cowork_wait`.
 *
 * Every external seam is injected: the `gh` result sequence, the session-event
 * subscriber, the clock, and the sleep. The tests therefore prove the real
 * state machine — reached, timeout, error, validation — without a network,
 * `gh`, or a wall-clock wait.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { registerWaitTools } = await import('../../src/tools/wait.ts')
const { createGitHubCommandPort } = await import('../../src/platform/github-command.ts')
const { sleepMs } = await import('../../src/platform/wait-ports.ts')

/** Bounds one test uses; small enough to drive with the fake clock. */
const SETTINGS = Object.freeze({
  defaultTimeoutMs: 5_000,
  maxTimeoutMs: 5_000,
  intervalMs: 1_000,
  commandTimeoutMs: 2_000,
})

/** A clock and delay pair that advances only on the loop's delay. */
function fakeTime() {
  let now = 0
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
  }
}

/** Wrap the fake millisecond clock in the plugin's Date clock contract. */
function dateClock(clock) {
  return () => new Date(clock.now())
}

/** Register the tool on a recording host. */
function toolOf(deps) {
  const tools = []
  const host = {
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
  }
  registerWaitTools(host, { wait: SETTINGS, ...deps })
  return tools[0]
}

/** A `gh` port returning one scripted result per call. */
function scriptedGh(results) {
  const calls = []
  return {
    calls,
    port: {
      run(args, timeoutMs) {
        calls.push({ args, timeoutMs })
        const next = results.shift()
        if (next === undefined) throw new Error('scripted gh ran out of results')
        return next
      },
    },
  }
}

/** One successful `gh` result. */
function ghOk(stdout) {
  return { ok: true, stdout, stderr: '', code: 0 }
}

/** Run one wait and return its JSON value. */
async function wait(tool, args) {
  return tool.execute(args, { agent: undefined })
}

test('a finished GitHub run returns its conclusion after polling', async () => {
  const clock = fakeTime()
  const gh = scriptedGh([
    ghOk('{"status":"in_progress","conclusion":""}'),
    ghOk('{"status":"completed","conclusion":"success"}'),
  ])
  const tool = toolOf({ github: gh.port, clock: dateClock(clock), sleep: clock.sleep })
  const result = await wait(tool, { target: 'github-run', runId: '123' })
  assert.equal(result.ok, true)
  assert.equal(result.target, 'github-run')
  assert.equal(result.state, 'reached')
  assert.equal(result.value, 'success')
  assert.equal(result.detail, 'run 123 completed: success')
  assert.equal(result.attempts, 2)
  assert.deepEqual(gh.calls[0].args, ['run', 'view', '123', '--json', 'status,conclusion'])
  assert.equal(gh.calls[0].timeoutMs, SETTINGS.commandTimeoutMs)
})

test('an unfinished GitHub run ends at the configured bound', async () => {
  const clock = fakeTime()
  const gh = scriptedGh(Array.from({ length: 20 }, () => ghOk('{"status":"queued","conclusion":""}')))
  const tool = toolOf({ github: gh.port, clock: dateClock(clock), sleep: clock.sleep })
  const result = await wait(tool, { target: 'github-run', runId: '55' })
  assert.equal(result.state, 'timeout')
  assert.equal(result.timeoutMs, SETTINGS.defaultTimeoutMs)
  assert.ok(result.attempts >= 2)
  assert.ok(result.elapsedMs <= SETTINGS.maxTimeoutMs)
})

test('PR checks wait through a pending exit code and report pass or fail', async () => {
  const passClock = fakeTime()
  const passing = scriptedGh([
    { ok: false, stdout: '[{"bucket":"pending"}]', stderr: 'pending', code: 8 },
    ghOk('[{"bucket":"pass"},{"bucket":"skipping"}]'),
  ])
  const passTool = toolOf({ github: passing.port, clock: dateClock(passClock), sleep: passClock.sleep })
  const pass = await wait(passTool, { target: 'pr-checks', pr: 7 })
  assert.equal(pass.state, 'reached')
  assert.equal(pass.value, 'passed (2 check(s))')
  assert.equal(pass.detail, 'PR 7 checks passed (2 check(s))')

  const failClock = fakeTime()
  const failing = scriptedGh([ghOk('[{"bucket":"fail"},{"bucket":"pass"}]')])
  const failTool = toolOf({ github: failing.port, clock: dateClock(failClock), sleep: failClock.sleep })
  const failed = await wait(failTool, { target: 'pr-checks', pr: 7 })
  assert.equal(failed.value, 'failed (1 check(s))')
})

test('a PR with many checks still parses the whole gh payload', async () => {
  const clock = fakeTime()
  const rows = Array.from({ length: 40 }, (_, index) => ({ bucket: 'pass', name: `check-${String(index)}`, state: 'SUCCESS' }))
  const port = createGitHubCommandPort(() => ({ status: 0, stdout: JSON.stringify(rows), stderr: '' }))
  const tool = toolOf({ github: port, clock: dateClock(clock), sleep: clock.sleep })
  const result = await wait(tool, { target: 'pr-checks', pr: 7 })
  assert.equal(result.state, 'reached')
  assert.equal(result.value, 'passed (40 check(s))')
})

test('a failing gh call ends as an error with the command context', async () => {
  const clock = fakeTime()
  const gh = scriptedGh(Array.from({ length: 10 }, () => ({ ok: false, stdout: '', stderr: 'boom', code: 1 })))
  const tool = toolOf({ github: gh.port, clock: dateClock(clock), sleep: clock.sleep })
  const result = await wait(tool, { target: 'github-run', runId: '9' })
  assert.equal(result.state, 'error')
  assert.match(String(result.error), /gh run view 9 failed/u)
  assert.match(String(result.error), /boom/u)
})

test('non-JSON gh output is an error, not a false timeout', async () => {
  const clock = fakeTime()
  const gh = scriptedGh(Array.from({ length: 10 }, () => ghOk('not json')))
  const tool = toolOf({ github: gh.port, clock: dateClock(clock), sleep: clock.sleep })
  const result = await wait(tool, { target: 'github-run', runId: '10' })
  assert.equal(result.state, 'error')
  assert.match(String(result.error), /non-JSON/u)
})

test('a session event that arrives during the wait returns it', async () => {
  const clock = fakeTime()
  let listener = null
  let unsubscribed = 0
  const sessionEvents = {
    subscribe(next) {
      listener = next
      return () => {
        unsubscribed += 1
      }
    },
  }
  const tool = toolOf({
    sessionEvents,
    clock: dateClock(clock),
    sleep: async (ms) => {
      clock.sleep(ms)
      listener?.({ sessionId: 'session-a', type: 'turn/end' })
    },
  })
  const result = await wait(tool, { target: 'session-event', sessionId: 'session-a', event: 'turn/end' })
  assert.equal(result.state, 'reached')
  assert.deepEqual(result.value, { sessionId: 'session-a', type: 'turn/end' })
  assert.match(result.detail, /session-a emitted turn\/end/u)
  assert.equal(unsubscribed, 1)
})

test('a session event that never arrives times out and still unsubscribes', async () => {
  const clock = fakeTime()
  let unsubscribed = 0
  const tool = toolOf({
    sessionEvents: {
      subscribe() {
        return () => {
          unsubscribed += 1
        }
      },
    },
    clock: dateClock(clock),
    sleep: clock.sleep,
  })
  const result = await wait(tool, { target: 'session-event', sessionId: 's', event: 'turn/end' })
  assert.equal(result.state, 'timeout')
  assert.equal(unsubscribed, 1)
})

test('a timeout is clamped into the configured window', async () => {
  const clock = fakeTime()
  const gh = scriptedGh(Array.from({ length: 100 }, () => ghOk('{"status":"queued"}')))
  const tool = toolOf({ github: gh.port, clock: dateClock(clock), sleep: clock.sleep })
  const below = await wait(tool, { target: 'github-run', runId: '1', timeoutMs: 1 })
  assert.equal(below.timeoutMs, 1_000)
  const above = await wait(tool, { target: 'github-run', runId: '1', timeoutMs: 10_000_000 })
  assert.equal(above.timeoutMs, SETTINGS.maxTimeoutMs)
})

test('a hard PR-check failure ends as an error with the exit code', async () => {
  const clock = fakeTime()
  const gh = scriptedGh(Array.from({ length: 10 }, () => ({ ok: false, stdout: '', stderr: 'auth', code: 4 })))
  const tool = toolOf({ github: gh.port, clock: dateClock(clock), sleep: clock.sleep })
  const result = await wait(tool, { target: 'pr-checks', pr: 7 })
  assert.equal(result.state, 'error')
  assert.match(String(result.error), /gh pr checks 7 failed/u)
  assert.match(String(result.error), /auth/u)
})

test('a broken clock or subscription is one corrective failure, not a throw', async () => {
  const throwingClock = toolOf({
    github: scriptedGh([ghOk('{"status":"completed","conclusion":"success"}')]).port,
    clock: () => {
      throw new Error('clock broke')
    },
    sleep: async () => {},
  })
  const clockResult = await wait(throwingClock, { target: 'github-run', runId: '1' })
  assert.equal(clockResult.ok, false)
  assert.equal(clockResult.error.code, 'wait/unavailable')
  assert.match(clockResult.error.message, /clock broke/u)

  const throwingSubscribe = toolOf({
    sessionEvents: {
      subscribe() {
        throw new Error('event bus broke')
      },
    },
    clock: dateClock(fakeTime()),
    sleep: async () => {},
  })
  const subscribeResult = await wait(throwingSubscribe, { target: 'session-event', sessionId: 's', event: 'turn/end' })
  assert.equal(subscribeResult.ok, false)
  assert.equal(subscribeResult.error.code, 'wait/unavailable')
  assert.match(subscribeResult.error.message, /event bus broke/u)
})

test('the default sleep primitive resolves without a clock dependency', async () => {
  await sleepMs(0)
})

test('a bad request returns one corrective failure', async () => {
  const tool = toolOf({})
  const cases = [
    [{ target: 'github-run' }, /numeric runId/u],
    [{ target: 'pr-checks', pr: 0 }, /positive integer pr/u],
    [{ target: 'session-event', sessionId: 's' }, /sessionId and event/u],
  ]
  for (const [args, pattern] of cases) {
    const result = await wait(tool, args)
    assert.equal(result.ok, false, JSON.stringify(args))
    assert.equal(result.error.code, 'wait/invalid')
    assert.match(result.error.message, pattern)
  }
})

test('a host without the seam reports the target as unavailable', async () => {
  const tool = toolOf({})
  for (const args of [
    { target: 'github-run', runId: '1' },
    { target: 'pr-checks', pr: 1 },
    { target: 'session-event', sessionId: 's', event: 'turn/end' },
  ]) {
    const result = await wait(tool, args)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'wait/unavailable')
  }
})

test('a plugin without wait settings refuses the call instead of guessing bounds', async () => {
  const tools = []
  const host = { tools: { register: (definition) => (tools.push(definition), () => {}) } }
  registerWaitTools(host, {})
  const result = await tools[0].execute({ target: 'github-run', runId: '1' }, {})
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'wait/unavailable')
  assert.match(result.error.message, /wait settings/u)
})
