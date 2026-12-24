import test from 'node:test'
import assert from 'node:assert/strict'
import { answerRefusesNotification } from '../e2e/scenarios/live-master-claims.mjs'
import { userReplyHandled } from '../e2e/scenarios/live-artifact-reply.mjs'
import { unrelatedRouteStayedUnrelated } from '../e2e/scenarios/live-route-unrelated.mjs'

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
