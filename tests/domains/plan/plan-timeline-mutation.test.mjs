/**
 * plan-timeline 变异补充：会话观测、区间比较与合并队列的排序边界、窗口与桶的边界、轮换与车道。
 * 规则见 src/domains/plan/plan-timeline.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createDeadlineCommand, latestSessionObservations, planTimeline } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-05T06:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

function ev(seq, min, type, payload) {
  return { seq, at: at(min), projectId: 'proj', type, actor: 'plugin', payload }
}

function observed(seq, min, sessionId, running, pendingApprovalSince = null) {
  return ev(seq, min, 'session.observed', { sessionId, running, pendingApprovalSince, lastEventAt: at(min) })
}

function status(seq, min, taskId, from, to) {
  return ev(seq, min, 'task.status_changed', { taskId, from, to, cause: 'blocked', note: null })
}

function timeline(options

) {
  return planTimeline({
    now: options.now ?? at(60),
    plan: plan(),
    features: options.features ?? [feature('F1', { topicId: 'tA' })],
    tasks: options.tasks ?? [],
    assignments: options.assignments ?? [],
    events: options.events ?? [],
    ...(options.window === undefined ? {} : { window: options.window }),
  })
}

test('latestSessionObservations：按 seq 而不是数组顺序取最后一条', () => {
  const latest = latestSessionObservations([
    observed(2, 2, 'S1', true),
    observed(1, 1, 'S1', false),
  ])
  assert.equal(latest.get('S1')?.running, true)
})

test('latestSessionObservations：只收 session.observed，不被其他事件的 sessionId 覆盖', () => {
  const latest = latestSessionObservations([
    observed(1, 1, 'S1', true),
    ev(2, 2, 'assignment.dispatched', {
      assignmentId: 'A1', topicId: 'tA', sessionId: 'S1', route: 'create', sessionTokens: null,
    }),
  ])
  assert.equal(latest.get('S1')?.running, true)
})

test('planTimeline：同一时刻的 blocked 区间按 taskId 升序，与任务顺序无关', () => {
  const tasks = [task('T2', 'F1'), task('T1', 'F1')]
  const events = [status(1, 10, 'T2', 'running', 'blocked'), status(2, 10, 'T1', 'running', 'blocked')]
  assert.deepEqual(timeline({ tasks, events }).spans.map((span) => span.taskId), ['T1', 'T2'])
})

test('planTimeline：同一时刻的区间先比 taskId 再比种类', () => {
  const tasks = [task('T1', 'F1'), task('T2', 'F1')]
  const events = [
    observed(1, 10, 'S1', false),
    status(2, 10, 'T2', 'running', 'blocked'),
  ]
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(0) })]
  assert.deepEqual(
    timeline({ tasks, assignments, events }).spans.map((span) => [span.taskId, span.kind]),
    [['T1', 'idle_unreported'], ['T2', 'blocked']],
 )
})

test('planTimeline：同一时刻、同一任务先按种类排序', () => {
  const tasks = [task('T1', 'F1')]
  const events = [
    observed(1, 10, 'S1', false),
    status(2, 10, 'T1', 'running', 'blocked'),
  ]
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(0) })]
  assert.deepEqual(
    timeline({ tasks, assignments, events }).spans.map((span) => span.kind),
    ['blocked', 'idle_unreported'],
 )
})

test('planTimeline：blocked 区间在任务没有指派的主题为 null', () => {
  const events = [status(1, 5, 'T1', 'running', 'blocked')]
  assert.equal(timeline({ tasks: [task('T1', 'F1')], events }).spans[0]?.topicId, null)
})

test('planTimeline：重复进入 blocked 不重置起点', () => {
  const events = [
    status(1, 5, 'T1', 'running', 'blocked'),
    status(2, 7, 'T1', 'running', 'blocked'),
    status(3, 9, 'T1', 'blocked', 'running'),
  ]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], events }).spans.map((span) => [span.from, span.to]), [
    [at(5), at(9)],
  ])
})

test('planTimeline：不是从 blocked 离开的状态事件不结束 blocked 区间', () => {
  const events = [
    status(1, 5, 'T1', 'running', 'blocked'),
    status(2, 7, 'T1', 'ready', 'running'),
  ]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], events }).spans.map((span) => [span.from, span.to]), [
    [at(5), null],
  ])
})

test('planTimeline：没有进入过 blocked 时 from = blocked 的事件不产生区间', () => {
  const events = [status(1, 5, 'T1', 'blocked', 'ready')]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], events }).spans, [])
})

test('planTimeline：事件按 seq 排序后再处理 blocked', () => {
  const events = [
    status(2, 10, 'T1', 'blocked', 'running'),
    status(1, 5, 'T1', 'running', 'blocked'),
  ]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], events }).spans.map((span) => [span.from, span.to]), [
    [at(5), at(10)],
  ])
})

test('planTimeline：非会话事件不参与审批与空闲扫描', () => {
  const assignments = [assignment('A1', 'T1', { sessionId: 'S1', dispatchedAt: at(1) })]
  const spans = timeline({
    tasks: [task('T1', 'F1')],
    assignments,
    events: [ev(1, 5, 'plan.patched', { planId: 'P1', fromRev: 1, toRev: 2, patch: { planId: 'P1', baseRev: 1, reason: '', ops: [] }, features: [], tasks: [] })],
  }).spans
  assert.deepEqual(spans, [])
})

test('planTimeline：审批期间重复观测不提前结束区间', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(1) })]
  const events = [
    observed(1, 2, 'S1', true, at(1)),
    observed(2, 3, 'S1', true, at(1)),
    observed(3, 4, 'S1', true, null),
  ]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], assignments, events }).spans.map((span) => [span.from, span.to]), [
    [at(1), at(4)],
  ])
})

test('planTimeline：审批观测正好在派发时刻也算窗口内', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(2) })]
  const events = [observed(1, 2, 'S1', true, at(1))]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], assignments, events }).spans.map((span) => [span.from, span.to]), [
    [at(2), null],
  ])
})

test('planTimeline：空闲期间另一个空闲观测不算结束', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(1) })]
  const events = [
    observed(1, 2, 'S1', false),
    observed(2, 3, 'S1', false),
  ]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], assignments, events }).spans.map((span) => [span.from, span.to]), [
    [at(2), null],
  ])
})

test('planTimeline：空闲期间的 assignment.progress 结束区间', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(1) })]
  const events = [
    observed(1, 2, 'S1', false),
    ev(2, 3, 'assignment.progress', { assignmentId: 'A1', at: at(3), progress: 10, sessionTokens: null }),
  ]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], assignments, events }).spans.map((span) => [span.from, span.to]), [
    [at(2), at(3)],
  ])
})

test('planTimeline：释放时刻的空闲观测不在窗口内', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(1), releasedAt: at(5) })]
  const events = [observed(1, 5, 'S1', false)]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], assignments, events }).spans, [])
})

test('planTimeline：轮换事件找不到本计划的指派时不记录', () => {
  const events = [ev(1, 5, 'assignment.dispatched', {
    assignmentId: 'A9', topicId: 'tA', sessionId: 'S1', route: 'rotate', sessionTokens: null,
  })]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], events }).rotations, [])
})

test('planTimeline：token 增量算在读数所在桶，窗口下界包含', () => {
  const assignments = [assignment('A1', 'T1', { dispatchedAt: at(10) })]
  const events = [
    ev(1, 10, 'assignment.dispatched', { assignmentId: 'A1', topicId: 'tA', sessionId: 'S1', route: 'create', sessionTokens: 100 }),
    ev(2, 10, 'assignment.progress', { assignmentId: 'A1', at: at(10), progress: 1, sessionTokens: 120 }),
  ]
  const result = timeline({
    tasks: [task('T1', 'F1')],
    assignments,
    events,
    window: { from: at(10), to: at(15), bucketMinutes: 1 },
    now: at(15),
  })
  assert.equal(result.tokenBuckets[0]?.tokens, 20)
})

test('planTimeline：非读数事件不参与 token 增量', () => {
  const assignments = [assignment('A1', 'T1', { dispatchedAt: at(10) })]
  const events = [
    ev(1, 10, 'assignment.dispatched', { assignmentId: 'A1', topicId: 'tA', sessionId: 'S1', route: 'create', sessionTokens: 100 }),
    status(2, 11, 'T1', 'running', 'blocked'),
    ev(3, 12, 'assignment.progress', { assignmentId: 'A1', at: at(12), progress: 1, sessionTokens: 120 }),
  ]
  const result = timeline({
    tasks: [task('T1', 'F1')],
    assignments,
    events,
    window: { from: at(10), to: at(15), bucketMinutes: 1 },
    now: at(15),
  })
  assert.equal(result.tokenBuckets[2]?.tokens, 20)
})

test('planTimeline：同一主题只出现一条车道', () => {
  const features = [feature('F1', { topicId: 'tA' }), feature('F2', { topicId: 'tA' })]
  assert.deepEqual(timeline({ features }).lanes.map((lane) => lane.topicId), ['tA'])
})

test('planTimeline：车道同一起点按种类排序，不按指派处理顺序', () => {
  const assignments = [
    assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(10), reservedAt: at(1) }),
    assignment('A2', 'T2', { topicId: 'tA', dispatchedAt: at(10), reservedAt: at(2) }),
  ]
  const events = [observed(1, 10, 'S1', false)]
  const segments = timeline({ tasks: [task('T1', 'F1'), task('T2', 'F1')], assignments, events }).lanes[0]?.segments ?? []
  assert.deepEqual(segments.map((segment) => segment.kind), ['running', 'running', 'idle'])
})

test('planTimeline：已释放的指派不扫描释放之后的观测', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(1), releasedAt: at(5) })]
  const events = [observed(1, 6, 'S1', false)]
  const segments = timeline({ tasks: [task('T1', 'F1')], assignments, events }).lanes[0]?.segments ?? []
  assert.deepEqual(segments.map((segment) => [segment.kind, segment.from, segment.to]), [
    ['running', at(1), at(5)],
  ])
})

test('planTimeline：mergeQueue 按最后进入 merge_ready 的 seq 排序', () => {
  const tasks = [
    task('T9', 'F1', { status: 'merge_ready' }),
    task('T1', 'F1', { status: 'merge_ready' }),
  ]
  const events = [
    status(1, 5, 'T1', 'running', 'merge_ready'),
    status(2, 6, 'T9', 'running', 'merge_ready'),
  ]
  assert.deepEqual(timeline({ tasks, events }).mergeQueue, ['T1', 'T9'])
})

test('planTimeline：mergeQueue 只认 merge_ready 的转换', () => {
  const tasks = [
    task('T1', 'F1', { status: 'merge_ready' }),
    task('T2', 'F1', { status: 'merge_ready' }),
  ]
  const events = [
    status(1, 5, 'T2', 'running', 'blocked'),
    status(2, 6, 'T1', 'running', 'merge_ready'),
  ]
  assert.deepEqual(timeline({ tasks, events }).mergeQueue, ['T1', 'T2'])
})

test('planTimeline：mergeQueue 没有进入事件的按 taskId 排在最后', () => {
  const tasks = [
    task('T1', 'F1', { status: 'merge_ready' }),
    task('T9', 'F1', { status: 'merge_ready' }),
  ]
  const events = [status(1, 5, 'T9', 'running', 'merge_ready')]
  assert.deepEqual(timeline({ tasks, events }).mergeQueue, ['T9', 'T1'])
})

test('planTimeline：mergeQueue 两个都没有进入事件时按 taskId 升序', () => {
  const tasks = [
    task('T2', 'F1', { status: 'merge_ready' }),
    task('T1', 'F1', { status: 'merge_ready' }),
  ]
  assert.deepEqual(timeline({ tasks }).mergeQueue, ['T1', 'T2'])
})

function snapshotStore(current) {
  return {
    snapshot: async () => ({
      seq: 0,
      plans: new Map([['P1', current]]),
      features: new Map(),
      tasks: new Map(),
      assignments: new Map(),
      inbox: new Map(),
      proposals: new Map(),
      suspensions: [],
      projectRunParams: {},
      seqAt: 0,
    }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

test('setDeadline：计划没有 deadline 时设 null 不写事件', async () => {
  const ports = createMemoryPorts(at(0))
  const command = createDeadlineCommand({ projectId: 'proj', ports, store: snapshotStore(plan({ deadline: undefined })) })
  assert.deepEqual(await command.setDeadline('P1', null), { ok: true, rev: 1 })
  assert.deepEqual(await ports.events.read(), [])
})

test('planTimeline：审批观测在派发窗口之外时忽略', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(5) })]
  const events = [observed(1, 1, 'S1', true, at(1))]
  assert.deepEqual(timeline({ tasks: [task('T1', 'F1')], assignments, events }).spans, [])
})

test('planTimeline：token 读数之间夹一条带 assignmentId 的非读数事件不算增量', () => {
  const assignments = [assignment('A1', 'T1', { dispatchedAt: at(10) })]
  const events = [
    ev(1, 10, 'assignment.dispatched', { assignmentId: 'A1', topicId: 'tA', sessionId: 'S1', route: 'create', sessionTokens: 100 }),
    ev(2, 11, 'assignment.released', { assignmentId: 'A1', reason: 'done' }),
    ev(3, 12, 'assignment.progress', { assignmentId: 'A1', at: at(12), progress: 1, sessionTokens: 120 }),
  ]
  const result = timeline({
    tasks: [task('T1', 'F1')],
    assignments,
    events,
    window: { from: at(10), to: at(15), bucketMinutes: 1 },
    now: at(15),
  })
  assert.equal(result.tokenBuckets[2]?.tokens, 20)
})

test('planTimeline：车道按 reservedAt 升序处理同起点的指派', () => {
  const assignments = [
    assignment('A2', 'T2', { topicId: 'tA', dispatchedAt: at(10), reservedAt: at(2), releasedAt: at(12) }),
    assignment('A1', 'T1', { topicId: 'tA', dispatchedAt: at(10), reservedAt: at(1), releasedAt: at(11) }),
  ]
  const segments = timeline({ tasks: [task('T1', 'F1'), task('T2', 'F1')], assignments }).lanes[0]?.segments ?? []
  assert.deepEqual(segments.map((segment) => segment.to), [at(11), at(12)])
})

test('planTimeline：释放时刻的观测不在车道窗口内', () => {
  const assignments = [assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S1', dispatchedAt: at(1), releasedAt: at(5) })]
  const events = [observed(1, 5, 'S1', false)]
  const segments = timeline({ tasks: [task('T1', 'F1')], assignments, events }).lanes[0]?.segments ?? []
  assert.deepEqual(segments.map((segment) => [segment.kind, segment.to]), [['running', at(5)]])
})

test('planTimeline：mergeQueue 两个都进入时按进入 seq 而不是数组顺序', () => {
  const tasks = [
    task('T1', 'F1', { status: 'merge_ready' }),
    task('T9', 'F1', { status: 'merge_ready' }),
  ]
  const events = [
    status(1, 5, 'T1', 'running', 'merge_ready'),
    status(2, 6, 'T9', 'running', 'merge_ready'),
  ]
  assert.deepEqual(timeline({ tasks, events }).mergeQueue, ['T1', 'T9'])
})

test('planTimeline：mergeQueue 进入过的排在没进入的前面', () => {
  const tasks = [
    task('T9', 'F1', { status: 'merge_ready' }),
    task('T1', 'F1', { status: 'merge_ready' }),
  ]
  const events = [status(1, 5, 'T9', 'running', 'merge_ready')]
  assert.deepEqual(timeline({ tasks, events }).mergeQueue, ['T9', 'T1'])
})
