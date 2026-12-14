/**
 * runtime-view 变异补齐（T-0071）：主题排序的 tie-break、摘要边界、按 seq 取最后一条、
 * 在途 assignment 选择、unresponsive 起点、maxContext 比较、health 统计、runtimeChanged 深比较。
 * 规则见 src/domains/plan/runtime-view.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, runtimeChanged, runtimeView } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, message, session, task, topic } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

let seq = 0
const ev = (min, type, payload, actor = 'plugin') =>
  ({ seq: ++seq, at: at(min), projectId: 'proj', type, actor, payload })

function view(world = {}) {
  return runtimeView({
    now: at(60),
    projection: { ...EMPTY_PROJECTION, seq: 1, ...world.projection },
    topics: world.topics ?? [],
    sessions: world.sessions ?? [],
    events: world.events ?? [],
  })
}

function topicRow(result, topicId) {
  return result.topics.find((entry) => entry.topicId === topicId)
}

// ---------------------------------------------------------------------------
// 排序与摘要
// ---------------------------------------------------------------------------

test('topics 排序：同组同 since 时按 topicId 升序（插入顺序升序）', () => {
  const result = view({
    topics: [topic('a'), topic('b')],
    sessions: [session('S-a', { running: false }), session('S-b', { running: false })],
  })
  assert.deepEqual(result.topics.map((entry) => entry.topicId), ['a', 'b'])
})

test('topics 排序：同组同 since 时按 topicId 升序（插入顺序降序）', () => {
  const result = view({
    topics: [topic('b'), topic('a')],
    sessions: [session('S-b', { running: false }), session('S-a', { running: false })],
  })
  assert.deepEqual(result.topics.map((entry) => entry.topicId), ['a', 'b'])
})

test('summary：正好 60 个码点不截断', () => {
  const body = 'x'.repeat(60)
  seq = 0
  const events = [ev(1, 'message.posted', { message: message('M1', { from: { role: 'topic', topicId: 'tA', sessionId: 'S-A' }, body }) })]
  const result = view({ topics: [topic('tA')], sessions: [session('S-A')], events })
  assert.equal(topicRow(result, 'tA')?.summary, body)
})

test('summary：按 seq 取最后一条，而不是事件数组里最后一条', () => {
  seq = 0
  const older = ev(1, 'message.posted', { message: message('M1', { from: { role: 'topic', topicId: 'tA', sessionId: 'S-A' }, body: '旧' }) })
  const newer = ev(2, 'message.posted', { message: message('M2', { from: { role: 'topic', topicId: 'tA', sessionId: 'S-A' }, body: '新' }) })
  const result = view({ topics: [topic('tA')], sessions: [session('S-A')], events: [newer, older] })
  assert.equal(topicRow(result, 'tA')?.summary, '新')
})

test('sessionStateSince：按 seq 取最后一条 session.observed，而不是事件数组里最后一条', () => {
  seq = 0
  const earlier = ev(10, 'session.observed', { sessionId: 'S-a', running: false, pendingApprovalSince: null, lastEventAt: at(10) })
  const later = ev(20, 'session.observed', { sessionId: 'S-a', running: false, pendingApprovalSince: null, lastEventAt: at(20) })
  const result = view({ topics: [topic('a')], sessions: [session('S-a', { running: false })], events: [later, earlier] })
  assert.equal(topicRow(result, 'a')?.sessionStateSince, at(20))
})

// ---------------------------------------------------------------------------
// currentTaskId 与 sessionState
// ---------------------------------------------------------------------------

test('currentTaskId：在途 assignment 里 reservedAt 最晚的那条（与 Map 顺序无关）', () => {
  const projection = {
    features: new Map([['F', feature('F', { topicId: 'tA' })]]),
    tasks: new Map([['T1', task('T1', 'F', { status: 'running' })], ['T2', task('T2', 'F', { status: 'running' })]]),
    assignments: new Map([
      ['A1', assignment('A1', 'T1', { topicId: 'tA', reservedAt: at(30) })],
      ['A2', assignment('A2', 'T2', { topicId: 'tA', reservedAt: at(10) })],
    ]),
  }
  const result = view({ projection, topics: [topic('tA')], sessions: [session('S-tA')] })
  assert.equal(topicRow(result, 'tA')?.currentTaskId, 'T1')
})

test('currentTaskId：同时刻的 assignment 取 Map 里靠后的', () => {
  const projection = {
    features: new Map([['F', feature('F', { topicId: 'tA' })]]),
    tasks: new Map([['T1', task('T1', 'F')], ['T2', task('T2', 'F')]]),
    assignments: new Map([
      ['A1', assignment('A1', 'T1', { topicId: 'tA', reservedAt: at(10) })],
      ['A2', assignment('A2', 'T2', { topicId: 'tA', reservedAt: at(10) })],
    ]),
  }
  const result = view({ projection, topics: [topic('tA')], sessions: [session('S-tA')] })
  assert.equal(topicRow(result, 'tA')?.currentTaskId, 'T2')
})

test('currentTaskId：有在途 assignment 时用它，即使它的任务已结束', () => {
  const projection = {
    features: new Map([['F', feature('F', { topicId: 'tA' })]]),
    tasks: new Map([['T1', task('T1', 'F', { status: 'done' })], ['T2', task('T2', 'F', { status: 'ready' })]]),
    assignments: new Map([['A1', assignment('A1', 'T1', { topicId: 'tA', reservedAt: at(10) })]]),
  }
  const result = view({ projection, topics: [topic('tA')], sessions: [session('S-tA')] })
  assert.equal(topicRow(result, 'tA')?.currentTaskId, 'T1')
})

function suspectWorld(events) {
  return view({
    projection: {
      features: new Map([['F', feature('F', { topicId: 'tA' })]]),
      tasks: new Map([['T1', task('T1', 'F', { status: 'suspect' })]]),
      assignments: new Map([['A1', assignment('A1', 'T1', { topicId: 'tA', sessionId: 'S-tA', reservedAt: at(10) })]]),
    },
    topics: [topic('tA')],
    sessions: [session('S-tA', { running: false })],
    events,
  })
}

test('unresponsive：没有 task.status_changed 时 since 为 null', () => {
  seq = 0
  const result = suspectWorld([])
  assert.equal(topicRow(result, 'tA')?.sessionState, 'unresponsive')
  assert.equal(topicRow(result, 'tA')?.sessionStateSince, null)
})

test('unresponsive：since 取本任务转 suspect 的事件，别的任务 / 后续事件不算', () => {
  seq = 0
  const events = [
    ev(20, 'task.status_changed', { taskId: 'T1', from: 'running', to: 'suspect', cause: 'lease_expired', note: null }),
    ev(30, 'task.status_changed', { taskId: 'T2', from: 'running', to: 'suspect', cause: 'lease_expired', note: null }),
    ev(40, 'session.observed', { sessionId: 'S-tA', running: false, pendingApprovalSince: null, lastEventAt: at(40) }),
  ]
  const result = suspectWorld(events)
  assert.equal(topicRow(result, 'tA')?.sessionState, 'unresponsive')
  assert.equal(topicRow(result, 'tA')?.sessionStateSince, at(20))
})

// ---------------------------------------------------------------------------
// topics 排序的 since 分支
// ---------------------------------------------------------------------------

test('topics 排序：sessionStateSince 为 null 的排在有时间的后面', () => {
  seq = 0
  const events = [ev(5, 'session.observed', { sessionId: 'S-b', running: false, pendingApprovalSince: null, lastEventAt: at(5) })]
  const result = view({
    topics: [topic('a', { sessionId: null }), topic('b')],
    sessions: [session('S-b', { running: false })],
    events,
  })
  assert.deepEqual(result.topics.map((entry) => entry.topicId), ['b', 'a'])
})

test('topics 排序：两条都有 since 时按降序（插入顺序新到旧也不变）', () => {
  seq = 0
  const events = [
    ev(5, 'session.observed', { sessionId: 'S-a', running: false, pendingApprovalSince: null, lastEventAt: at(5) }),
    ev(30, 'session.observed', { sessionId: 'S-b', running: false, pendingApprovalSince: null, lastEventAt: at(30) }),
  ]
  const result = view({
    topics: [topic('b'), topic('a')],
    sessions: [session('S-a', { running: false }), session('S-b', { running: false })],
    events,
  })
  assert.deepEqual(result.topics.map((entry) => entry.topicId), ['b', 'a'])
})

test('topics 排序：since 相同时按 topicId 升序', () => {
  seq = 0
  const events = [
    ev(5, 'session.observed', { sessionId: 'S-b', running: false, pendingApprovalSince: null, lastEventAt: at(5) }),
    ev(5, 'session.observed', { sessionId: 'S-a', running: false, pendingApprovalSince: null, lastEventAt: at(5) }),
  ]
  const result = view({
    topics: [topic('b'), topic('a')],
    sessions: [session('S-b', { running: false }), session('S-a', { running: false })],
    events,
  })
  assert.deepEqual(result.topics.map((entry) => entry.topicId), ['a', 'b'])
})

// ---------------------------------------------------------------------------
// health / maxContext / rotations
// ---------------------------------------------------------------------------

test('health：dispatchedAt / sessionId 为 null 的在途 assignment 不算 inFlight', () => {
  const projection = {
    tasks: new Map([['T1', task('T1', 'F')]]),
    assignments: new Map([
      ['A1', assignment('A1', 'T1', { sessionId: null, dispatchedAt: at(10) })],
      ['A2', assignment('A2', 'T1', { sessionId: 'S1', dispatchedAt: null })],
    ]),
  }
  assert.equal(view({ projection }).health.inFlight, 0)
})

test('health：oldestApprovalSince 取最小时间，与 sessions 顺序无关', () => {
  // 最早的在后：仍取 at(10)；若总是覆盖会拿到 at(30)。
  assert.equal(view({ sessions: [
    session('S1', { pendingApprovalSince: at(10) }),
    session('S2', { pendingApprovalSince: at(30) }),
  ] }).health.oldestApprovalSince, at(10))
  assert.equal(view({ sessions: [
    session('S1', { pendingApprovalSince: at(30) }),
    session('S2', { pendingApprovalSince: at(10) }),
  ] }).health.oldestApprovalSince, at(10))
  assert.equal(view({ sessions: [
    session('S1', { pendingApprovalSince: at(10) }),
    session('S2', { pendingApprovalSince: at(30) }),
  ] }).health.awaitingApproval, 2)
})

test('rotations：只数 route = rotate 的 dispatched 事件', () => {
  seq = 0
  const events = [ev(1, 'assignment.dispatched', { assignmentId: 'A1', topicId: 'tA', sessionId: 'S1', route: 'create', sessionTokens: null })]
  assert.equal(view({ events }).rotations, 0)
})

test('maxContext：窗口为 0 的主题不算（不会除以 0）', () => {
  const result = view({
    topics: [topic('a')],
    sessions: [session('S-a', { contextTokens: 10, contextWindow: 0 })],
  })
  assert.equal(result.maxContext, null)
})

test('maxContext：上下文用量为 null 的主题不算', () => {
  const result = view({
    topics: [topic('a')],
    sessions: [session('S-a', { contextTokens: null, contextWindow: 1000 })],
  })
  assert.equal(result.maxContext, null)
})

test('maxContext：取比值最大的，不是最后一个', () => {
  const result = view({
    topics: [topic('a'), topic('b')],
    sessions: [session('S-a', { contextTokens: 90, contextWindow: 100 }), session('S-b', { contextTokens: 10, contextWindow: 100 })],
  })
  assert.equal(result.maxContext?.topicId, 'a')
})

test('maxContext：比值相同时取 topicId 小的（插入顺序 a 在前）', () => {
  const result = view({
    topics: [topic('a'), topic('b')],
    sessions: [session('S-a', { contextTokens: 50, contextWindow: 100 }), session('S-b', { contextTokens: 50, contextWindow: 100 })],
  })
  assert.equal(result.maxContext?.topicId, 'a')
})

test('maxContext：比值不同时，topicId 小但比值小的不替换', () => {
  const result = view({
    topics: [topic('b'), topic('a')],
    sessions: [session('S-b', { contextTokens: 90, contextWindow: 100 }), session('S-a', { contextTokens: 10, contextWindow: 100 })],
  })
  assert.equal(result.maxContext?.topicId, 'b')
})

test('maxContext：比值大的替换前一个', () => {
  const result = view({
    topics: [topic('a'), topic('b')],
    sessions: [session('S-a', { contextTokens: 10, contextWindow: 100 }), session('S-b', { contextTokens: 90, contextWindow: 100 })],
  })
  assert.equal(result.maxContext?.topicId, 'b')
})

test('maxContext：后出现的主题 topicId 更小、比值更小也不替换', () => {
  // 运行组的 b 排在空闲组的 a 前面；a 的 id 更小但比值更低。
  const projection = {
    features: new Map([['F', feature('F', { topicId: 'b' })]]),
    tasks: new Map([['T', task('T', 'F', { status: 'running' })]]),
    assignments: new Map([['A', assignment('A', 'T', { topicId: 'b', sessionId: 'S-b', reservedAt: at(10) })]]),
  }
  const result = view({
    projection,
    topics: [topic('b'), topic('a')],
    sessions: [
      session('S-b', { running: false, contextTokens: 90, contextWindow: 100 }),
      session('S-a', { running: false, contextTokens: 10, contextWindow: 100 }),
    ],
  })
  assert.equal(result.maxContext?.topicId, 'b')
})

// ---------------------------------------------------------------------------
// runtimeChanged 深比较
// ---------------------------------------------------------------------------

function deepClone(viewValue) {
  return JSON.parse(JSON.stringify(viewValue))
}

test('runtimeChanged：结构相同但引用不同的视图相等', () => {
  const a = view({ topics: [topic('a')], sessions: [session('S-a')] })
  assert.equal(runtimeChanged(a, deepClone(a)), false)
})

test('runtimeChanged：maxContext 从 null 变成对象（以及反过来）都算变化', () => {
  const a = view({ topics: [topic('a')], sessions: [session('S-a', { contextTokens: 10, contextWindow: 100 })] })
  const b = { ...deepClone(a), maxContext: null }
  assert.equal(runtimeChanged(a, b), true)
  assert.equal(runtimeChanged(b, a), true)
})

test('runtimeChanged：不是对象的 health 值也算变化（不抛错）', () => {
  const a = view({})
  const b = deepClone(a)
  b.health = 5
  assert.equal(runtimeChanged(a, b), true)
})

test('runtimeChanged：空对象 health 与数字 5 不相等', () => {
  const base = view({})
  const a = { ...base, health: {} }
  const b = { ...base, health: 5 }
  assert.equal(runtimeChanged(a, b), true)
})

test('runtimeChanged：topics 数组长度不同（前缀相同）算变化', () => {
  const a = view({ topics: [topic('a')], sessions: [session('S-a')] })
  const b = { ...deepClone(a), topics: [...a.topics, { ...a.topics[0], topicId: 'extra' }] }
  assert.equal(runtimeChanged(a, b), true)
})

test('runtimeChanged：health 多一个键算变化', () => {
  const a = view({})
  const b = deepClone(a)
  b.health['extra'] = 1
  assert.equal(runtimeChanged(a, b), true)
})

test('topics 排序：两条 since 都为 null 时仍按 topicId 升序', () => {
  seq = 0
  const result = view({
    topics: [topic('b', { sessionId: null }), topic('a', { sessionId: null })],
  })
  assert.deepEqual(result.topics.map((entry) => entry.topicId), ['a', 'b'])
})
