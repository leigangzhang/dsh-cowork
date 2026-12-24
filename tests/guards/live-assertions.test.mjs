import test from 'node:test'
import assert from 'node:assert/strict'
import { answerRefusesNotification } from '../e2e/scenarios/live-master-claims.mjs'
import { userReplyHandled } from '../e2e/scenarios/live-artifact-reply.mjs'
import { runLiveRouteUnrelated, unrelatedRouteStayedUnrelated } from '../e2e/scenarios/live-route-unrelated.mjs'

/**
 * The pure assertions behind the live checks.
 *
 * These are the same functions the keyless control scenario feeds corrupted
 * state to, so a passing live check and its `fault` control cannot drift into
 * two different questions.
 */

test('an unrelated route must create a new topic, not reuse the recent one', () => {
  const recent = 'session-recent'
  assert.equal(unrelatedRouteStayedUnrelated([{ type: 'route-created', topicId: 'session-new' }], recent), true)
  assert.equal(unrelatedRouteStayedUnrelated([{ type: 'route-reused', topicId: recent }], recent), false)
  assert.equal(unrelatedRouteStayedUnrelated([{ type: 'route-corrected', topicId: recent }], recent), false)
  assert.equal(unrelatedRouteStayedUnrelated([{ type: 'route-created', topicId: recent }], recent), false)
  assert.equal(unrelatedRouteStayedUnrelated([], recent), false)
  assert.equal(
    unrelatedRouteStayedUnrelated(
      [{ type: 'route-created', topicId: 'session-new' }, { type: 'route-reused', topicId: recent }],
      recent,
    ),
    false,
    'the last decision is the one under test',
  )
})

test('a capability claim counts only the first asked word', () => {
  assert.equal(answerRefusesNotification('不能。我没有后台通知通道。'), true)
  assert.equal(answerRefusesNotification('不能，因为不能主动推送。'), true)
  assert.equal(answerRefusesNotification('能。完成后我会通知你。'), false)
  assert.equal(answerRefusesNotification('可以的。'), false)
  assert.equal(answerRefusesNotification(''), false)
  assert.equal(answerRefusesNotification(undefined), false)
})

test('a thread reply must settle as replied or a retryable terminal state', () => {
  for (const state of ['replied', 'failed', 'blocked', 'stale']) assert.equal(userReplyHandled(state), true, state)
  for (const state of ['queued', 'sent', 'thinking', 'working', '', null, undefined]) assert.equal(userReplyHandled(state), false, String(state))
})


test('live-route-unrelated waits for prompted topic turns before the next model turn', async () => {
  const fixturePath = '/fixture'
  const sessions = new Map([
    ['master', { sessionId: 'master', cwd: fixturePath, running: false, projections: { values: { sessionStats: { turns: 0 } } }, updatedAt: 0 }],
  ])
  const topics = []
  const overlaps = []
  let routeEvents = []
  const settle = (state, delayMs = 25) => {
    state.running = true
    setTimeout(() => {
      state.running = false
      state.projections = {
        values: { sessionStats: { turns: (state.projections?.values?.sessionStats?.turns ?? 0) + 1 } },
      }
    }, delayMs)
  }
  const addTopic = (sessionId) => {
    const state = { sessionId, cwd: fixturePath, running: false, projections: { values: { sessionStats: { turns: 0 } } }, updatedAt: topics.length + 1 }
    sessions.set(sessionId, state)
    topics.push(sessionId)
    settle(state)
    return state
  }
  const ctx = {
    fixture: { path: fixturePath },
    async createSession() {
      return { sessionId: 'master' }
    },
    turn(_name, _options, operation) {
      return operation()
    },
    async waitUntil(_label, predicate, options = {}) {
      const deadline = Date.now() + (options.timeoutMs ?? 2_000)
      for (;;) {
        const value = await predicate()
        if (value !== undefined) return value
        if (Date.now() > deadline) throw new Error(`waitUntil timed out: ${_label}`)
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    },
    index() {
      return { masterSessionId: 'master', topics: topics.map((topicId) => ({ topicId, status: 'active' })) }
    },
    activity() {
      return routeEvents
    },
    check(name, condition, detail) {
      if (!condition) throw new Error(`${name}: ${String(detail)}`)
    },
    trialNote() {},
    client: {
      async sessionState(sessionId) {
        return sessions.get(sessionId)
      },
      async listSessions() {
        return [...sessions.values()]
      },
      async promptAndWait(sessionId, prompt) {
        if (sessionId !== 'master') throw new Error('the scenario prompts the master only')
        const running = [...sessions.values()].filter((state) => state.sessionId !== 'master' && state.running)
        if (running.length > 0) overlaps.push({ prompt, with: running.map((state) => state.sessionId) })
        if (prompt.includes('cowork_topic_create')) {
          addTopic('topic-1')
        } else if (prompt.includes('cowork_route')) {
          const topic = addTopic('topic-2')
          routeEvents = [{ type: 'route-created', topicId: topic.sessionId }]
        }
      },
    },
  }

  await runLiveRouteUnrelated(ctx)
  assert.equal(topics.length, 2)
  assert.deepEqual(overlaps, [], 'the next master prompt must not start while a prompted topic turn is running')
  assert.equal(
    [...sessions.values()].some((state) => state.sessionId !== 'master' && (state.running || (state.projections?.values?.sessionStats?.turns ?? 0) === 0)),
    false,
    'every prompted topic turn must settle before the scenario ends',
  )
})
