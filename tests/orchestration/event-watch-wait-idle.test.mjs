import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { EXIT, OrchestrationError } from '../../.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs'
import {
  CONTEXT_STOP,
  CONTEXT_WARN,
  DEFAULT_WAIT_IDLE_TIMEOUT_MINUTES,
  HELP,
  WATCH_EXIT,
  buildInspectSessionsExpression,
  evaluateWaitIdleSnapshot,
  isTargetSessionNotFoundMessage,
  parseOptions,
  runWaitIdle,
} from '../../.agents/skills/dispatcher-sessions/scripts/event-watch.mjs'

const NOW = 1_800_000_000_000

/* ------------------------------------------------------------------ */
/* --wait-idle                                                          */
/* ------------------------------------------------------------------ */

/** One wait-idle snapshot shaped like `inspectSessions(..., {allowMissing:true})`. */
function waitSnapshot(overrides = {}) {
  return {
    sessionId: 'session-a',
    exists: true,
    running: false,
    last: null,
    lastTurnEnd: null,
    pendingApprovals: [],
    queued: [],
    ...overrides,
  }
}

/** Parsed options for `runWaitIdle` with fast deterministic defaults. */
function waitIdleOptions(overrides = {}) {
  return {
    mode: 'wait-idle',
    sessionId: 'session-a',
    wsUrl: undefined,
    guiPort: 3080,
    repoRoot: '/repo',
    pollMs: 1,
    maxPollMs: 1,
    timeoutMs: 60_000,
    maxFailures: 3,
    retryMs: 1,
    afterSeq: null,
    ...overrides,
  }
}


/** Run a host expression in an isolated context with a fake sessionController. */
async function runHostExpression(expression, sc) {
  const context = vm.createContext({ sc, AbortController })
  return await new vm.Script(`(async () => {
    const signal = new AbortController().signal
    ${expression}
  })()`).runInContext(context)
}

test('inspect expression derives queued items and turn state from raw events in an isolated context', async () => {
  const events = [
    { type: 'turn/start', seq: 13, time: NOW, data: { turn: 2 } },
    {
      type: 'agent/inbox/spliced',
      seq: 14,
      time: NOW,
      data: {
        target: 'next-turn',
        start: 0,
        removedCount: 0,
        inserted: [{ id: 'q1', source: { kind: 'user', rpcId: 'r1' } }],
      },
    },
  ]
  const sc = {
    async list() { return { items: [{ sessionId: 'session-a', running: false }] } },
    async inspect() { return { meta: { id: 'session-a' }, events } },
  }
  const snapshots = JSON.parse(JSON.stringify(await runHostExpression(buildInspectSessionsExpression(['session-a'], { allowMissing: true, includeQueue: true }), sc)))
  assert.equal(snapshots.length, 1)
  assert.deepEqual(snapshots[0].queued, [{ itemId: 'q1', requestId: 'r1', target: 'next-turn' }])
  assert.equal(snapshots[0].lastTurnStart.seq, 13)
  assert.equal(snapshots[0].lastTurnEnd, null)
  assert.equal(evaluateWaitIdleSnapshot(snapshots[0], 9).idle, false)
})

test('legacy watch tolerates a malformed inbox event and still reports a later approval, while wait-idle rejects it', async () => {
  const events = [
    { type: 'agent/inbox/spliced', seq: 10, time: NOW, data: { target: 'next-turn', start: 0, removedCount: 0, inserted: [{}] } },
    { type: 'approval/asked', seq: 12, time: NOW, data: { id: 'approval-1', toolName: 'bash' } },
  ]
  const sc = {
    async list() { return { items: [{ sessionId: 'session-a', running: false }] } },
    async inspect() { return { meta: { id: 'session-a' }, events } },
  }
  const legacy = JSON.parse(JSON.stringify(await runHostExpression(buildInspectSessionsExpression(['session-a']), sc)))
  assert.equal(legacy.length, 1)
  assert.deepEqual(legacy[0].pendingApprovals, [{ id: 'approval-1', toolName: 'bash', time: NOW, seq: 12 }])
  assert.equal(Object.hasOwn(legacy[0], 'queued'), false, 'legacy watch must not replay the inbox')
  await assert.rejects(
    runHostExpression(buildInspectSessionsExpression(['session-a'], { allowMissing: true, includeQueue: true }), sc),
    /queued message id is missing/u,
  )
})

test('wait-idle keeps waiting on a session that never had a turn and succeeds only after a turn/end', async () => {
  const sequence = [
    waitSnapshot({ running: false, last: null, lastTurnEnd: null, queued: [] }),
    waitSnapshot({
      running: true,
      last: { seq: 4, type: 'turn/start', time: NOW },
      lastTurnEnd: null,
      queued: [],
    }),
    waitSnapshot({
      running: false,
      last: { seq: 6, type: 'turn/end', time: NOW },
      lastTurnEnd: { seq: 6, time: NOW, turn: 1 },
      queued: [],
    }),
  ]
  let polls = 0
  let clock = NOW
  const logs = []
  const code = await runWaitIdle(waitIdleOptions(), {
    now: () => clock,
    sleep: async (milliseconds) => { clock += Math.max(1, milliseconds) },
    discover: async () => 'ws://host',
    inspect: async () => {
      const snapshot = sequence[Math.min(polls, sequence.length - 1)]
      polls += 1
      return [snapshot]
    },
    log: (line) => logs.push(line),
  })
  assert.equal(code, WATCH_EXIT.ok)
  assert.equal(polls, 3)
  assert.match(logs[logs.length - 1], /"status":"idle"/u)
  assert.match(logs[logs.length - 1], /"turnEndSeq":6/u)
})

test('wait-idle exits 3 immediately when the session does not exist', async () => {
  let polls = 0
  let sleeps = 0
  const logs = []
  const missing = await runWaitIdle(waitIdleOptions(), {
    now: () => NOW,
    sleep: async () => { sleeps += 1 },
    discover: async () => 'ws://host',
    inspect: async () => {
      polls += 1
      return [waitSnapshot({ exists: false, running: false })]
    },
    log: (line) => logs.push(line),
  })
  assert.equal(missing, WATCH_EXIT.failed)
  assert.equal(polls, 1)
  assert.equal(sleeps, 0)
  assert.match(logs[0], /"status":"not-found"/u)

  let thrownPolls = 0
  let thrownSleeps = 0
  const thrown = await runWaitIdle(waitIdleOptions(), {
    now: () => NOW,
    sleep: async () => { thrownSleeps += 1 },
    discover: async () => 'ws://host',
    inspect: async () => {
      thrownPolls += 1
      throw new Error('session "session-a" not found')
    },
    log: () => {},
  })
  assert.equal(thrown, WATCH_EXIT.failed)
  assert.equal(thrownPolls, 1)
  assert.equal(thrownSleeps, 0)
})

test('wait-idle retries controllerMissing and only exits 3 immediately for the target session not found', async () => {
  assert.equal(isTargetSessionNotFoundMessage('session "session-a" not found', 'session-a'), true)
  assert.equal(isTargetSessionNotFoundMessage('RemoteError: session/not-found', 'session-a'), true)
  assert.equal(isTargetSessionNotFoundMessage('session "session-b" not found', 'session-a'), false)
  assert.equal(isTargetSessionNotFoundMessage('sessionController not found in this target', 'session-a'), false)

  let polls = 0
  let sleeps = 0
  let clock = NOW
  const logs = []
  const code = await runWaitIdle(waitIdleOptions({ maxFailures: 3, retryMs: 1, afterSeq: 0 }), {
    now: () => clock,
    sleep: async (milliseconds) => {
      sleeps += 1
      clock += Math.max(1, milliseconds)
    },
    discover: async () => 'ws://host',
    inspect: async () => {
      polls += 1
      if (polls <= 2) throw new OrchestrationError('sessionController not found in this target', EXIT.controllerMissing)
      return [waitSnapshot({
        running: false,
        last: { seq: 5, type: 'turn/end', time: NOW },
        lastTurnEnd: { seq: 5, time: NOW, turn: 1 },
      })]
    },
    log: (line) => logs.push(line),
  })
  assert.equal(code, WATCH_EXIT.ok)
  assert.equal(polls, 3)
  assert.equal(sleeps, 2)
  assert.doesNotMatch(logs.join('\n'), /not-found/u)
  assert.match(logs[logs.length - 1], /"status":"idle"/u)

  let failedPolls = 0
  const failedLogs = []
  const failed = await runWaitIdle(waitIdleOptions({ maxFailures: 2 }), {
    now: () => NOW,
    sleep: async () => {},
    discover: async () => 'ws://host',
    inspect: async () => {
      failedPolls += 1
      throw new OrchestrationError('sessionController not found in this target', EXIT.controllerMissing)
    },
    log: (line) => failedLogs.push(line),
  })
  assert.equal(failed, WATCH_EXIT.failed)
  assert.equal(failedPolls, 2)
  assert.match(failedLogs[failedLogs.length - 1], /"status":"failed"/u)
  assert.doesNotMatch(failedLogs[failedLogs.length - 1], /not-found/u)

  let otherPolls = 0
  const other = await runWaitIdle(waitIdleOptions({ maxFailures: 2 }), {
    now: () => NOW,
    sleep: async () => {},
    discover: async () => 'ws://host',
    inspect: async () => {
      otherPolls += 1
      throw new Error('session "session-b" not found')
    },
    log: () => {},
  })
  assert.equal(other, WATCH_EXIT.failed)
  assert.equal(otherPolls, 2)

  const coded = await runWaitIdle(waitIdleOptions(), {
    now: () => NOW,
    sleep: async () => {},
    discover: async () => 'ws://host',
    inspect: async () => {
      const error = new Error('lookup failed')
      error.code = 'session/not-found'
      throw error
    },
    log: () => {},
  })
  assert.equal(coded, WATCH_EXIT.failed)
})

test('wait-idle does not treat the previous turn end as the new task finishing', async () => {
  const previous = waitSnapshot({
    running: false,
    last: { seq: 12, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 12, time: NOW, turn: 1 },
    queued: [],
  })
  const queuedNext = waitSnapshot({
    running: false,
    last: { seq: 12, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 12, time: NOW, turn: 1 },
    queued: [{ itemId: 'q1', requestId: 'r1', target: 'next-turn' }],
  })
  const running = waitSnapshot({
    running: true,
    last: { seq: 13, type: 'turn/start', time: NOW },
    lastTurnEnd: { seq: 12, time: NOW, turn: 1 },
    queued: [],
  })
  const finished = waitSnapshot({
    running: false,
    last: { seq: 15, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 15, time: NOW, turn: 2 },
    queued: [],
  })
  const sequence = [previous, queuedNext, running, finished]
  let polls = 0
  let clock = NOW
  const code = await runWaitIdle(waitIdleOptions(), {
    now: () => clock,
    sleep: async (milliseconds) => { clock += Math.max(1, milliseconds) },
    discover: async () => 'ws://host',
    inspect: async () => {
      const snapshot = sequence[Math.min(polls, sequence.length - 1)]
      polls += 1
      return [snapshot]
    },
    log: () => {},
  })
  assert.equal(code, WATCH_EXIT.ok)
  assert.equal(polls, 4)
})


test('wait-idle treats a newer turn/start in the same inspect snapshot as still running even when list says idle', async () => {
  const staleListNewTurn = waitSnapshot({
    running: false,
    last: { seq: 13, type: 'turn/start', time: NOW },
    lastTurnStart: { seq: 13, time: NOW, turn: 2 },
    lastTurnEnd: { seq: 10, time: NOW, turn: 1 },
    queued: [],
  })
  assert.equal(evaluateWaitIdleSnapshot(staleListNewTurn, 9).idle, false)
  const finished = waitSnapshot({
    running: false,
    last: { seq: 15, type: 'turn/end', time: NOW },
    lastTurnStart: { seq: 13, time: NOW, turn: 2 },
    lastTurnEnd: { seq: 15, time: NOW, turn: 2 },
    queued: [],
  })
  assert.equal(evaluateWaitIdleSnapshot(finished, 9).idle, true)

  const sequence = [staleListNewTurn, finished]
  let polls = 0
  let clock = NOW
  const code = await runWaitIdle(waitIdleOptions({ afterSeq: 9 }), {
    now: () => clock,
    sleep: async (milliseconds) => { clock += Math.max(1, milliseconds) },
    discover: async () => 'ws://host',
    inspect: async () => {
      const snapshot = sequence[Math.min(polls, sequence.length - 1)]
      polls += 1
      return [snapshot]
    },
    log: () => {},
  })
  assert.equal(code, WATCH_EXIT.ok)
  assert.equal(polls, 2)
})

test('wait-idle --after-seq requires a strictly newer turn/end', async () => {
  const sequence = [
    waitSnapshot({
      running: false,
      last: { seq: 12, type: 'turn/end', time: NOW },
      lastTurnEnd: { seq: 12, time: NOW, turn: 1 },
    }),
    waitSnapshot({
      running: false,
      last: { seq: 13, type: 'turn/end', time: NOW },
      lastTurnEnd: { seq: 13, time: NOW, turn: 2 },
    }),
  ]
  let polls = 0
  let clock = NOW
  const code = await runWaitIdle(waitIdleOptions({ afterSeq: 12 }), {
    now: () => clock,
    sleep: async (milliseconds) => { clock += Math.max(1, milliseconds) },
    discover: async () => 'ws://host',
    inspect: async () => {
      const snapshot = sequence[Math.min(polls, sequence.length - 1)]
      polls += 1
      return [snapshot]
    },
    log: () => {},
  })
  assert.equal(code, WATCH_EXIT.ok)
  assert.equal(polls, 2)
  assert.deepEqual(evaluateWaitIdleSnapshot(sequence[0], 12), { idle: false, turnEndSeq: 12, queued: 0 })
  assert.deepEqual(evaluateWaitIdleSnapshot(sequence[1], 12), { idle: true, turnEndSeq: 13, queued: 0 })
  assert.equal(evaluateWaitIdleSnapshot(waitSnapshot({
    running: false,
    last: { seq: 13, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 13, time: NOW, turn: 2 },
    queued: [{ itemId: 'q1' }],
  }), 12).idle, false)
  assert.equal(evaluateWaitIdleSnapshot(waitSnapshot({
    running: true,
    last: { seq: 13, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 13, time: NOW, turn: 2 },
  }), 12).idle, false)
  assert.equal(evaluateWaitIdleSnapshot(waitSnapshot(), 12).idle, false)
  assert.throws(() => evaluateWaitIdleSnapshot(waitSnapshot({ queued: null }), 0), (error) => {
    assert.equal(error.exitCode, WATCH_EXIT.failed)
    return true
  })
  assert.throws(() => evaluateWaitIdleSnapshot(waitSnapshot({ lastTurnEnd: { turn: 1 } }), 0), (error) => {
    assert.equal(error.exitCode, WATCH_EXIT.failed)
    return true
  })
})

test('wait-idle bounds transient connection retries and times out with exit 4', async () => {
  let polls = 0
  let sleeps = 0
  let clock = NOW
  const recovered = await runWaitIdle(waitIdleOptions({ maxFailures: 3, retryMs: 1 }), {
    now: () => clock,
    sleep: async (milliseconds) => {
      sleeps += 1
      clock += Math.max(1, milliseconds)
    },
    discover: async () => 'ws://host',
    inspect: async () => {
      polls += 1
      if (polls === 1) {
        return [waitSnapshot({
          running: true,
          last: { seq: 4, type: 'turn/start', time: NOW },
          lastTurnEnd: { seq: 3, time: NOW, turn: 1 },
        })]
      }
      if (polls <= 3) throw new Error('Promise was collected')
      return [waitSnapshot({
        running: false,
        last: { seq: 5, type: 'turn/end', time: NOW },
        lastTurnEnd: { seq: 5, time: NOW, turn: 2 },
      })]
    },
    log: () => {},
  })
  assert.equal(recovered, WATCH_EXIT.ok)
  assert.equal(polls, 4)
  assert.equal(sleeps, 3)

  let failedPolls = 0
  const failed = await runWaitIdle(waitIdleOptions({ maxFailures: 2 }), {
    now: () => NOW,
    sleep: async () => {},
    discover: async () => 'ws://host',
    inspect: async () => {
      failedPolls += 1
      throw new Error('boom')
    },
    log: () => {},
  })
  assert.equal(failed, WATCH_EXIT.failed)
  assert.equal(failedPolls, 2)

  let clockTimeout = NOW
  const timeoutLogs = []
  const timedOut = await runWaitIdle(waitIdleOptions({ timeoutMs: 5 }), {
    now: () => clockTimeout,
    sleep: async (milliseconds) => { clockTimeout += Math.max(1, milliseconds) },
    discover: async () => 'ws://host',
    inspect: async () => [waitSnapshot({ running: false, last: null, lastTurnEnd: null, queued: [] })],
    log: (line) => timeoutLogs.push(line),
  })
  assert.equal(timedOut, WATCH_EXIT.timeout)
  assert.match(timeoutLogs[timeoutLogs.length - 1], /"status":"timeout"/u)
})

test('wait-idle CLI options validate after-seq and help references cap constants', () => {
  const options = parseOptions(['--wait-idle', 'session-a', '--after-seq', '7', '--timeout-minutes', '5', '--poll-ms', '10'])
  assert.equal(options.mode, 'wait-idle')
  assert.equal(options.sessionId, 'session-a')
  assert.equal(options.afterSeq, 7)
  assert.equal(options.timeoutMs, 5 * 60_000)
  assert.equal(options.pollMs, 10)
  const defaults = parseOptions(['--wait-idle', 'session-a'])
  assert.equal(defaults.afterSeq, null)
  assert.equal(defaults.timeoutMs, DEFAULT_WAIT_IDLE_TIMEOUT_MINUTES * 60_000)
  for (const argv of [
    ['--wait-idle', 'session-a', '--after-seq', '-1'],
    ['--wait-idle', 'session-a', '--after-seq', 'abc'],
    ['--wait-idle', 'session-a', '--after-seq', '1.5'],
    ['--after-seq', '2', '--session', 'session-a', '--dispatcher', 'session-d'],
    ['--wait-idle', 'session-a', '--status'],
    ['--wait-idle', 'session-a', '--ack', 'session-b'],
    ['--wait-idle', 'session-a', '--session', 'session-b', '--dispatcher', 'session-d'],
  ]) {
    assert.throws(() => parseOptions(argv), (error) => {
      assert.equal(error.exitCode, WATCH_EXIT.usage)
      return true
    })
  }
  assert.ok(HELP.includes(`${String(CONTEXT_WARN / 1000)}k/${String(CONTEXT_STOP / 1000)}k`))
  assert.match(HELP, /--wait-idle/u)
})
