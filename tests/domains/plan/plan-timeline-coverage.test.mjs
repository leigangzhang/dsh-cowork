/**
 * plan-timeline 行覆盖：同一任务同一刻的区间按 kind 排序、未关闭的等审批区间画到释放时刻、
 * 以及空闲区间被「会话又开始运行」的观测关闭。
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

function observed(minutes, sessionId, running, pendingApprovalSince = null) {
  return event(minutes, 'session.observed', {
    sessionId,
    running,
    pendingApprovalSince,
    lastEventAt: at(minutes),
  })
}

function span(kind, from, to) {
  return { kind, taskId: 'T1', topicId: 'tA', from: at(from), to: to === null ? null : at(to) }
}

const PLAN = plan({ planId: 'P1' })
const FEATURES = [feature('F1', { topicId: 'tA' })]
const TASKS = [task('T1', 'F1', { status: 'blocked' })]
const ASSIGNMENTS = [
  assignment('AS1', 'T1', {
    topicId: 'tA',
    sessionId: 'S1',
    state: 'released',
    reservedAt: at(0),
    dispatchedAt: at(5),
    releasedAt: at(30),
  }),
]

test('planTimeline：blocked 与 awaiting_approval 同刻同任务时按 kind 顺序排列；未关闭的审批画到 releasedAt', () => {
  seq = 0
  const events = [
    event(10, 'task.status_changed', { taskId: 'T1', from: 'running', to: 'blocked', cause: 'blocker', note: null }),
    observed(10, 'S1', false, at(10)),
  ]

  const timeline = planTimeline({
    now: at(45),
    plan: PLAN,
    features: FEATURES,
    tasks: TASKS,
    assignments: ASSIGNMENTS,
    events,
  })

  assert.deepEqual(timeline.spans, [
    span('blocked', 10, null),
    span('awaiting_approval', 10, 30),
    span('idle_unreported', 10, 30),
  ])
})

test('planTimeline：会话从空闲恢复运行时关闭 idle_unreported 区间', () => {
  seq = 0
  const assignments = [assignment('AS2', 'T1', {
    topicId: 'tA',
    sessionId: 'S2',
    state: 'released',
    reservedAt: at(0),
    dispatchedAt: at(5),
    releasedAt: at(30),
  })]
  const events = [observed(10, 'S2', false), observed(15, 'S2', true)]

  const timeline = planTimeline({
    now: at(45),
    plan: PLAN,
    features: FEATURES,
    tasks: [task('T1', 'F1', { status: 'running' })],
    assignments,
    events,
  })

  assert.deepEqual(timeline.spans, [span('idle_unreported', 10, 15)])
})
