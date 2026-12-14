/**
 * T-0075 等价复核：plan-timeline 的区间排序、token 窗口边界与 assignment 窗口。
 * 规则见 src/domains/plan/plan-timeline.ts 文件头第二节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { planTimeline } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (minutes) => new Date(T0 + minutes * 60_000).toISOString()

let seq = 0
function event(minutes, type, payload) {
  seq += 1
  return { seq, at: at(minutes), projectId: 'proj', type, actor: 'plugin', payload }
}

function observed(
  minutes,
  sessionId,
  running,
  pendingApprovalSince,
) {
  return event(minutes, 'session.observed', { sessionId, running, pendingApprovalSince, lastEventAt: at(minutes) })
}

function timeline(assignments, tasks, events) {
  return planTimeline({
    now: at(60),
    plan: plan(),
    features: [feature('F1', { topicId: 'tA' })],
    tasks,
    assignments,
    events,
  })
}

test('planTimeline：同一任务同一刻的 awaiting 与 idle 按 kind 排序，不受输入顺序影响', () => {
  seq = 0
  const tasks = [task('T1', 'F1')]
  const assignments = [
    assignment('A1', 'T1', {
      topicId: 'tA',
      sessionId: 'S1',
      state: 'released',
      reservedAt: at(0),
      dispatchedAt: at(5),
      releasedAt: at(40),
    }),
    assignment('A2', 'T1', {
      topicId: 'tA',
      sessionId: 'S2',
      state: 'released',
      reservedAt: at(0),
      dispatchedAt: at(5),
      releasedAt: at(40),
    }),
  ]
  const events = [
    observed(10, 'S1', false, null),
    observed(10, 'S2', true, at(10)),
    observed(20, 'S2', true, null),
    observed(20, 'S2', true, at(20)),
    observed(30, 'S1', true, at(30)),
  ]

  const spans = timeline(assignments, tasks, events).spans
  assert.deepEqual(
    spans.map((span) => `${span.from}|${span.kind}`),
    [
      `${at(10)}|awaiting_approval`,
      `${at(10)}|idle_unreported`,
      `${at(20)}|awaiting_approval`,
      `${at(30)}|awaiting_approval`,
    ],
 )
})

test('planTimeline：同一刻不同 taskId 先按 taskId 排序，不被 kind 比较盖过', () => {
  seq = 0
  const tasks = [task('A', 'F1'), task('B', 'F1')]
  const assignments = [
    assignment('AA', 'A', {
      topicId: 'tA',
      sessionId: 'SA',
      state: 'released',
      reservedAt: at(0),
      dispatchedAt: at(5),
      releasedAt: at(40),
    }),
    assignment('AB', 'B', {
      topicId: 'tA',
      sessionId: 'SB',
      state: 'released',
      reservedAt: at(0),
      dispatchedAt: at(5),
      releasedAt: at(40),
    }),
  ]
  const events = [
    observed(10, 'SA', false, null),
    observed(10, 'SB', true, at(10)),
  ]

  const spans = timeline(assignments, tasks, events).spans
  assert.deepEqual(
    spans.map((span) => `${span.taskId}|${span.from}|${span.kind}`),
    [`A|${at(10)}|idle_unreported`, `B|${at(10)}|awaiting_approval`],
 )
})

test('planTimeline：窗口右端恰好等于 to 的 token 增量丢弃', () => {
  seq = 0
  const tasks = [task('T1', 'F1')]
  const assignments = [
    assignment('A1', 'T1', {
      topicId: 'tA',
      sessionId: 'S1',
      state: 'released',
      reservedAt: at(0),
      dispatchedAt: at(10),
      releasedAt: at(20),
    }),
  ]
  const events = [
    event(10, 'assignment.dispatched', {
      assignmentId: 'A1',
      topicId: 'tA',
      sessionId: 'S1',
      route: 'create',
      sessionTokens: 100,
    }),
    event(16, 'assignment.progress', { assignmentId: 'A1', at: at(16), sessionTokens: 200 }),
  ]

  const result = planTimeline({
    now: at(60),
    plan: plan(),
    features: [feature('F1', { topicId: 'tA' })],
    tasks,
    assignments,
    events,
    window: { from: at(10), to: at(16), bucketMinutes: 5 },
  })
  assert.deepEqual(result.tokenBuckets.map((bucket) => bucket.tokens), [0, 0])
})

test('planTimeline：releasedAt 为 null 时 assignment 窗口右端开放，审批与空闲区间仍生成', () => {
  seq = 0
  const tasks = [task('T1', 'F1')]
  const assignments = [
    assignment('A1', 'T1', {
      topicId: 'tA',
      sessionId: 'S1',
      state: 'running',
      reservedAt: at(0),
      dispatchedAt: at(5),
      releasedAt: null,
    }),
  ]
  const events = [observed(10, 'S1', false, at(10))]

  const spans = timeline(assignments, tasks, events).spans
  assert.deepEqual(
    spans.map((span) => `${span.from}|${span.kind}|${span.to}`),
    [`${at(10)}|awaiting_approval|null`, `${at(10)}|idle_unreported|null`],
 )
})

test('planTimeline：桶长非正数或非有限时用默认值，不会死循环', { timeout: 5_000 }, () => {
  seq = 0
  for (const bucketMinutes of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = planTimeline({
      now: at(60),
      plan: plan(),
      features: [feature('F1', { topicId: 'tA' })],
      tasks: [task('T1', 'F1')],
      assignments: [],
      events: [],
      window: { from: at(0), to: at(10), bucketMinutes },
    })
    assert.equal(result.tokenBucketMinutes, 5)
    assert.deepEqual(result.tokenBuckets.map((bucket) => bucket.from), [at(0), at(5)])
  }
})
