/**
 * Plan view data helpers: critical path, projection slicing, status vocabulary
 * and the formatting helpers shared by list/gantt/DAG.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { plan, feature, task, assignment } = await import('../../fixtures/plan-builders.mjs')
const {
  TASK_STATUS_LABEL,
  computeCriticalPath,
  formatClock,
  formatDeadline,
  formatMinutes,
  formatTokens,
  planViewData,
  taskListDisplay,
  taskRunning,
} = await import('../../../src/client/plan/plan-view-data.ts')

const NOW = '2026-12-05T06:00:00.000Z'
const iso = (offsetMinutes) => new Date(Date.parse(NOW) + offsetMinutes * 60_000).toISOString()

function inboxItem(itemId, overrides = {}) {
  return {
    itemId,
    kind: 'blocker',
    priority: 'normal',
    title: '标题',
    body: '正文',
    planId: 'P1',
    taskId: null,
    msgId: null,
    actions: [],
    createdAt: NOW,
    resolvedAt: null,
    ...overrides,
  }
}

function projectionOf({ plans, features, tasks, assignments = [], inbox = [], proposals = [], suspensions = [] }) {
  return {
    plans: new Map(plans.map((entry) => [entry.planId, entry])),
    features: new Map(features.map((entry) => [entry.featureId, entry])),
    tasks: new Map(tasks.map((entry) => [entry.taskId, entry])),
    assignments: new Map(assignments.map((entry) => [entry.assignmentId, entry])),
    inbox: new Map(inbox.map((entry) => [entry.itemId, entry])),
    proposals: new Map(proposals.map((entry) => [entry.proposalId, entry])),
    suspensions,
  }
}

test('the status vocabulary is shared across the plan views', () => {
  assert.equal(TASK_STATUS_LABEL.blocked, '受阻')
  assert.equal(TASK_STATUS_LABEL.cancelled, '已取消')
})

test('computeCriticalPath picks the heaviest non-cancelled chain and ignores durations for cancelled tasks', () => {
  const features = [feature('F1')]
  const tasks = [
    task('T1', 'F1', { status: 'done' }),
    task('T2', 'F1', { dependsOn: ['T1'], status: 'running' }),
    task('T3', 'F1', { dependsOn: ['T1', 'T2'], status: 'ready' }),
    task('T4', 'F1', { status: 'cancelled' }),
  ]
  const observation = {
    tasks: [
      { taskId: 'T1', activeMinutes: 30, estimateMinutes: 90 },
      { taskId: 'T2', activeMinutes: 20, estimateMinutes: 90 },
      { taskId: 'T3', activeMinutes: null, estimateMinutes: 30 },
    ],
  }
  const path = computeCriticalPath(features, tasks, observation)
  assert.deepEqual(path, ['T1', 'T2', 'T3'])

  // No observation entries falls back to the contract estimate.
  const fallback = computeCriticalPath(features, tasks.slice(0, 2), { tasks: [] })
  assert.deepEqual(fallback, ['T1', 'T2'])
  assert.deepEqual(computeCriticalPath(features, [], { tasks: [] }), [])
})

test('computeCriticalPath handles a dependency cycle without recursing forever', () => {
  const features = [feature('F1')]
  const tasks = [
    task('T1', 'F1', { dependsOn: ['T2'], status: 'ready' }),
    task('T2', 'F1', { dependsOn: ['T1'], status: 'ready' }),
    task('T3', 'F1', { status: 'ready', contract: { estimate: { size: 'M', tokens: 1, minutes: 1000 } } }),
  ]
  const path = computeCriticalPath(features, tasks, { tasks: [] })
  assert.deepEqual(path, ['T3'])
})

test('planViewData slices one plan, indexes pending inbox, topics, timelines and proposals', () => {
  const planOne = plan({ planId: 'P1', projectId: 'proj' })
  const features = [
    feature('F1', { planId: 'P1', topicId: 'topic-1' }),
    feature('F2', { planId: 'P1', topicId: null }),
    feature('F3', { planId: 'P1', topicId: 'topic-missing' }),
  ]
  const tasks = [
    task('T1', 'F1', { planId: 'P1', status: 'done', readySince: null }),
    task('T2', 'F1', { planId: 'P1', dependsOn: ['T1'], status: 'running' }),
    task('T3', 'F2', { planId: 'P1', status: 'cancelled', readySince: null }),
  ]
  const assignments = [
    assignment('A1', 'T2', {
      dispatchedAt: iso(-10),
      releasedAt: null,
      tokensAtStart: 100,
      tokensAtEnd: 300,
    }),
  ]
  const inbox = [
    inboxItem('I1', { taskId: 'T2', priority: 'high', createdAt: iso(-5) }),
    inboxItem('I2', { taskId: 'T2', priority: 'high', createdAt: iso(-9) }),
    inboxItem('I3', { taskId: 'T1', priority: 'low' }),
    inboxItem('I4', { taskId: 'T2', resolvedAt: NOW }),
    inboxItem('I5', { taskId: null }),
  ]
  const proposals = [
    { proposalId: 'PP1', planId: 'P1', status: 'open' },
    { proposalId: 'PP2', planId: 'P1', status: 'closed' },
    { proposalId: 'PP3', planId: 'P1', status: 'open' },
  ]
  const timeline = { planId: 'P1', at: NOW, deadline: null, spans: [], rotations: [], tokenBucketMinutes: 15, tokenBuckets: [], tokenBudget: null, lanes: [], mergeQueue: [] }
  const runtime = {
    topics: [{ topicId: 'topic-1', title: '主题一', resumeCount: 2, contextTokens: 20, contextWindow: 100 }],
  }
  const projection = projectionOf({
    plans: [planOne],
    features,
    tasks,
    assignments,
    inbox,
    proposals,
    suspensions: [{ from: iso(-20), to: iso(-10) }],
  })
  const data = planViewData(projection, 'P1', NOW, undefined, runtime, timeline)
  assert.ok(data !== null)
  assert.equal(data.plan, planOne)
  assert.deepEqual(data.features.map((entry) => entry.featureId), ['F1', 'F2', 'F3'])
  assert.deepEqual(data.tasks.map((entry) => entry.taskId), ['T1', 'T2', 'T3'])
  assert.equal(data.proposal.proposalId, 'PP3')
  assert.equal(data.pendingInboxByTask.get('T2').itemId, 'I2')
  assert.equal(data.pendingInboxCountByTask.get('T2'), 2)
  assert.equal(data.pendingInboxCountByTask.get('T1'), 1)
  assert.equal(data.pendingInboxByTask.has('T3'), false)
  assert.equal(data.topicByFeature.get('F1').title, '主题一')
  assert.equal(data.topicByFeature.has('F2'), false)
  assert.equal(data.topicByFeature.has('F3'), false)
  assert.equal(data.timeline, timeline)
  assert.deepEqual(data.criticalPath, ['T1', 'T2'])
  assert.ok(data.estimatedFinishAt !== null)
  assert.equal(data.now, NOW)
})

test('planViewData returns null for an unknown plan and null finish without bars', () => {
  const projection = projectionOf({
    plans: [plan({ planId: 'P1', projectId: 'proj' })],
    features: [feature('F1', { planId: 'P1' })],
    tasks: [task('T1', 'F1', { planId: 'P1', status: 'cancelled', readySince: null })],
  })
  assert.equal(planViewData(projection, 'missing', NOW), null)
  const data = planViewData(projection, 'P1', NOW)
  assert.ok(data !== null)
  assert.equal(data.proposal, null)
  assert.equal(data.estimatedFinishAt, null)
  assert.equal(data.topicByFeature.size, 0)
  assert.equal(data.timeline, null)
  assert.equal(data.pendingInboxByTask.size, 0)
})

test('taskRunning marks only in-flight statuses', () => {
  const running = ['reserved', 'dispatched', 'running', 'merge_ready']
  for (const status of ['pending', 'ready', 'reported', 'in_review', 'done', 'blocked', 'suspect', 'replanning', 'cancelled']) {
    assert.equal(taskRunning(status), false, status)
  }
  for (const status of running) assert.equal(taskRunning(status), true, status)
})

test('taskListDisplay maps every status and blocked inbox kinds', () => {
  assert.deepEqual(taskListDisplay('done', null), { label: '已合并', tone: 'ok', filter: 'done', running: false })
  assert.deepEqual(taskListDisplay('merge_ready', null), { label: '合并中', tone: 'accent', filter: 'active', running: true })
  for (const status of ['reserved', 'dispatched', 'running']) {
    assert.deepEqual(taskListDisplay(status, null), { label: '进行中', tone: 'accent', filter: 'active', running: true })
  }
  assert.deepEqual(taskListDisplay('blocked', null), { label: '受阻', tone: 'warn', filter: 'attention', running: false })
  assert.deepEqual(
    taskListDisplay('blocked', inboxItem('I1', { kind: 'conflict' })),
    { label: '冲突 · 待审核', tone: 'danger', filter: 'review', running: false },
  )
  assert.deepEqual(
    taskListDisplay('blocked', inboxItem('I2', { kind: 'replan' })),
    { label: '重规划 · 待审核', tone: 'danger', filter: 'review', running: false },
  )
  assert.deepEqual(taskListDisplay('suspect', null), { label: '无响应', tone: 'warn', filter: 'attention', running: false })
  assert.deepEqual(taskListDisplay('reported', null), { label: '已上报', tone: 'model', filter: 'review', running: false })
  assert.deepEqual(taskListDisplay('in_review', null), { label: '评审中', tone: 'model', filter: 'review', running: false })
  assert.deepEqual(taskListDisplay('replanning', null), { label: '重规划', tone: 'warn', filter: 'attention', running: false })
  for (const status of ['pending', 'ready']) {
    assert.deepEqual(taskListDisplay(status, null), { label: '排队', tone: 'neutral', filter: 'waiting', running: false })
  }
  assert.deepEqual(taskListDisplay('cancelled', null), { label: '已取消', tone: 'neutral', filter: null, running: false })
})

test('formatting helpers keep dashes, units and the configured timezone', () => {
  assert.equal(formatMinutes(null), '—')
  assert.equal(formatMinutes(42.4), '42 分')
  assert.equal(formatMinutes(60), '1 小时')
  assert.equal(formatMinutes(65), '1 小时 5 分')

  assert.equal(formatTokens(null), '—')
  assert.equal(formatTokens(900), '900')
  assert.equal(formatTokens(8_000), '8.0k')
  assert.equal(formatTokens(1_200_000), '1.2M')

  assert.equal(formatClock(null, 480), '—')
  assert.equal(formatClock('2026-12-05T06:00:00.000Z', 480), '14:00')
  assert.equal(formatDeadline('2026-12-05T06:00:00.000Z', 480), '周六 14:00')
})
