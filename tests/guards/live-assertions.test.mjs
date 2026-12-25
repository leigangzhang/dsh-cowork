import test from 'node:test'
import assert from 'node:assert/strict'
import { answerRefusesNotification } from '../e2e/scenarios/live-master-claims.mjs'
import { userReplyHandled } from '../e2e/scenarios/live-artifact-reply.mjs'
import {
  UNRELATED_INTENT,
  UNRELATED_SCOPE,
  UNRELATED_TITLE,
  routeFailureCodeInReply,
  runLiveRouteUnrelated,
  unrelatedRouteStayedUnrelated,
} from '../e2e/scenarios/live-route-unrelated.mjs'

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

test('a route error code in the master reply is recognized', () => {
  assert.equal(routeFailureCodeInReply('调用 cowork_route 失败：route/profile-required'), 'route/profile-required')
  assert.equal(routeFailureCodeInReply('route/args-conflict'), 'route/args-conflict')
  assert.equal(routeFailureCodeInReply('已创建新主题'), null)
  assert.equal(routeFailureCodeInReply(undefined), null)
})

/** A minimal scenario context that records prompts and route failures. */
function fakeRouteContext({ reply, routeEvents = [] }) {
  const prompts = []
  const checks = []
  let currentEvents = routeEvents
  return {
    prompts,
    checks,
    ctx: {
      fixture: { path: '/fixture' },
      async createSession() {
        return { sessionId: 'master' }
      },
      turn(_name, _options, operation) {
        return operation()
      },
      trialNote() {},
      async waitUntil(_label, predicate) {
        const value = await predicate()
        if (value === undefined) throw new Error('unexpected empty wait')
        return value
      },
      async index() {
        return { masterSessionId: 'master', topics: [{ topicId: 'topic-1' }] }
      },
      async activity() {
        return currentEvents
      },
      async projectionOf() {
        return { turnOutline: [{ response: reply }] }
      },
      check(name, condition, detail) {
        checks.push({ name, condition, detail })
        if (!condition) throw new Error(`${name}: ${detail}`)
      },
      client: {
        async promptAndWait(_sessionId, prompt) {
          prompts.push(prompt)
          if (prompt.includes('cowork_route')) currentEvents = routeEvents
        },
      },
    },
  }
}

test('the live route prompt passes the T3 profile without forceCreate', async () => {
  const fixture = fakeRouteContext({
    reply: '已创建新主题。',
    routeEvents: [{ type: 'route-created', topicId: 'topic-2' }],
  })
  await runLiveRouteUnrelated(fixture.ctx)
  const routePrompt = fixture.prompts.find((prompt) => prompt.includes('cowork_route'))
  assert.ok(routePrompt !== undefined, 'the scenario prompts cowork_route')
  const args = JSON.parse(routePrompt.slice(routePrompt.indexOf('{"'), routePrompt.lastIndexOf('}') + 1))
  assert.deepEqual(args, {
    intent: UNRELATED_INTENT,
    brief: '这是一件与当前主题无关的新事情。',
    title: UNRELATED_TITLE,
    scope: UNRELATED_SCOPE,
  })
  assert.equal(Object.hasOwn(args, 'forceCreate'), false)
  assert.ok(Array.from(UNRELATED_TITLE).length <= 24)
  assert.ok(UNRELATED_SCOPE.length > 0)
  assert.deepEqual(fixture.checks.map((entry) => [entry.name, entry.condition]), [['route-live-unrelated', true]])
})

test('a route failure visible in the master reply fails the trial with its error code', async () => {
  const fixture = fakeRouteContext({
    reply: '调用 cowork_route 失败：route/profile-required（缺少 title 和 scope）',
  })
  await assert.rejects(runLiveRouteUnrelated(fixture.ctx), /route-live-unrelated/u)
  assert.equal(fixture.checks.length, 1)
  assert.equal(fixture.checks[0].condition, false)
  assert.match(fixture.checks[0].detail, /route\/profile-required/u)
})
