/**
 * 派发轮：调度器 + 路由器 → 事件与投递清单。规则正文见 src/domains/plan/dispatch-round.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, planDispatchRound, projectEvents } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { NOW, assignment, feature, plan, runtime, task, topic } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('dispatch-round')

function input(overrides = {}) {
  let n = 0
  return {
    projectId: 'proj',
    now: NOW,
    params: {
      maxActiveTopics: 3,
      blackoutWindows: [],
      utcOffsetMinutes: 480,
      deadlines: DEFAULT_RUN_PARAMS.deadlines,
      rotation: DEFAULT_RUN_PARAMS.rotation,
      safetyMarginTokens: 20_000,
    },
    plans: [plan()],
    features: [],
    tasks: [],
    assignments: [],
    topics: [],
    runtime: [],
    candidates: {},
    newAssignmentId: () => `A${++n}`,
    ...overrides,
  }
}

function brief(events                          )           {
  return events.map((e) => {
    if (e.type === 'task.status_changed') return `${e.payload.taskId}:${e.payload.from}>${e.payload.to}:${e.payload.cause}`
    if (e.type === 'assignment.reserved') return `reserve:${e.payload.assignment.assignmentId}:${e.payload.assignment.taskId}`
    return e.type
  })
}

test('派发轮：未绑定主题、无候选 → create，写 reserved 两条事件', opts, () => {
  const round = planDispatchRound(
    input({ features: [feature('F1', { ownedScope: ['src/'] })], tasks: [task('T1', 'F1', { scope: ['src/a.ts'] })] }),
 )
  assert.deepEqual(brief(round.events), ['reserve:A1:T1', 'T1:ready>reserved:scheduled'])
  assert.equal(round.dispatches.length, 1)
  const d = round.dispatches[0]
  assert.equal(d.assignmentId, 'A1')
  assert.equal(d.featureId, 'F1')
  assert.deepEqual(d.route, { kind: 'create', profile: { title: 'Feature F1', scope: 'Feature F1', ownedPaths: ['src/'] }, reason: 'no_match' })
  assert.deepEqual(round.waiting, [])
  assert.deepEqual(round.skipped, [])
})

test('派发轮：assignment.reserved 的字段', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1')],
      tasks: [task('T1', 'F1', { scope: ['src/a.ts', 'web/'], documentId: 'W9', contract: { estimate: { size: 'L', tokens: 80_000 } } })],
    }),
 )
  const e = round.events[0]
  assert.equal(e.type, 'assignment.reserved')
  assert.equal(e.projectId, 'proj')
  assert.equal(e.actor, 'plugin')
  assert.equal(e.at, NOW)
  assert.ok(e.type === 'assignment.reserved')
  assert.deepEqual(e.payload.assignment, {
    assignmentId: 'A1',
    taskId: 'T1',
    topicId: null,
    sessionId: null,
    documentId: 'W9',
    state: 'reserved',
    lockedPaths: ['src/a.ts', 'web/'],
    reservedAt: NOW,
    dispatchedAt: null,
    startedAt: null,
    leaseUntil: '2026-12-05T06:05:00.000Z',
    deadlines: { dispatchToStartMinutes: 5, heartbeatMinutes: 15, reportGraceMinutes: 10, startToDoneMinutes: 480 },
    lastProgressAt: null,
    stalls: 0,
    resets: 0,
    tokensAtStart: null,
    tokensAtEnd: null,
    releasedAt: null,
  })
})

test('派发轮：晋升事件排在最前，晋升后同轮可被预留', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1')],
      tasks: [
        task('T0', 'F1', { status: 'done' }),
        task('T1', 'F1', { status: 'pending', dependsOn: ['T0'], readySince: null }),
      ],
    }),
 )
  assert.deepEqual(brief(round.events), ['T1:pending>ready:deps_met', 'reserve:A1:T1', 'T1:ready>reserved:scheduled'])
})

test('派发轮：Feature 已绑定且主题空闲 → reuse，assignment.topicId 取主题', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1', { topicId: 'X' })],
      tasks: [task('T1', 'F1')],
      topics: [topic('X')],
      runtime: [runtime('X')],
    }),
 )
  assert.deepEqual(round.dispatches[0]?.route, { kind: 'reuse', topicId: 'X', sessionId: 'S-X', reason: 'feature_affinity' })
  const e = round.events[0]
  assert.ok(e.type === 'assignment.reserved')
  assert.equal(e.payload.assignment.topicId, 'X')
  assert.equal(e.payload.assignment.sessionId, null)
})

test('派发轮：Feature 已绑定且主题忙 → wait，不写事件、不消耗 id', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1', { topicId: 'X' }), feature('F2')],
      tasks: [task('T1', 'F1'), task('T2', 'F2')],
      topics: [topic('X')],
      runtime: [runtime('X', { running: true })],
    }),
 )
  assert.deepEqual(round.waiting, [{ taskId: 'T1', topicId: 'X', reason: 'busy' }])
  assert.deepEqual(brief(round.events), ['reserve:A1:T2', 'T2:ready>reserved:scheduled'])
  assert.deepEqual(round.dispatches.map((d) => [d.assignmentId, d.taskId]), [['A1', 'T2']])
})

test('派发轮：上下文过轮换线 → rotate，assignment.topicId 取主题', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1', { topicId: 'X' })],
      tasks: [task('T1', 'F1')],
      topics: [topic('X')],
      runtime: [runtime('X', { contextTokens: 400_000 })],
    }),
 )
  assert.deepEqual(round.dispatches[0]?.route, { kind: 'rotate', topicId: 'X', fromSessionId: 'S-X', reason: 'context_full' })
  const e = round.events[0]
  assert.ok(e.type === 'assignment.reserved')
  assert.equal(e.payload.assignment.topicId, 'X')
})

test('派发轮：同轮内被 reuse 的主题对后面的任务算忙', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1'), feature('F2')],
      tasks: [task('T1', 'F1'), task('T2', 'F2')],
      topics: [topic('X')],
      runtime: [runtime('X')],
      candidates: { T1: [{ topicId: 'X', score: 6 }], T2: [{ topicId: 'X', score: 6 }] },
    }),
 )
  assert.deepEqual(
    round.dispatches.map((d) => [d.taskId, d.route.kind, d.route.reason]),
    [
      ['T1', 'reuse', 'profile_match'],
      ['T2', 'create', 'candidate_busy'],
    ],
 )
})

test('派发轮：runtime 缺主题时，同轮占用也生效', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1'), feature('F2')],
      tasks: [task('T1', 'F1'), task('T2', 'F2')],
      topics: [topic('X')],
      runtime: [],
      candidates: { T1: [{ topicId: 'X', score: 5 }], T2: [{ topicId: 'X', score: 5 }] },
    }),
 )
  assert.deepEqual(round.dispatches.map((d) => d.route.kind), ['reuse', 'create'])
})

test('派发轮：调度器跳过的任务原样带出', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1'), feature('F2')],
      tasks: [task('T1', 'F1', { gate: 'pending' }), task('T2', 'F2', { status: 'pending', dependsOn: ['T1'], readySince: null })],
    }),
 )
  assert.deepEqual(round.skipped, [
    { taskId: 'T1', reason: 'gate_pending' },
    { taskId: 'T2', reason: 'deps_unmet' },
  ])
  assert.deepEqual(round.events, [])
  assert.deepEqual(round.dispatches, [])
})

test('派发轮：槽位用尽时只预留排在前面的', opts, () => {
  const round = planDispatchRound(
    input({
      features: [feature('F1'), feature('F2')],
      tasks: [task('T1', 'F1'), task('T2', 'F2')],
      assignments: [assignment('A0', 'T9'), assignment('A00', 'T8')],
    }),
 )
  assert.deepEqual(round.dispatches.map((d) => d.taskId), ['T1'])
  assert.deepEqual(round.skipped, [{ taskId: 'T2', reason: 'no_slot' }])
})

test('派发轮：事件能被投影按顺序折叠', opts, () => {
  const p = plan()
  const features = [feature('F1'), feature('F2', { topicId: 'X' })]
  const tasks = [
    task('T0', 'F1', { status: 'done', readySince: null }),
    task('T1', 'F1', { status: 'pending', dependsOn: ['T0'], readySince: null }),
    task('T2', 'F2'),
  ]
  const base = projectEvents(EMPTY_PROJECTION, [
    { seq: 1, at: NOW, projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: p, features, tasks } },
  ])
  const round = planDispatchRound(input({ features, tasks, topics: [topic('X')], runtime: [runtime('X')] }))
  const written = round.events.map((e, i) => ({ ...e, seq: i + 2 })              )
  const after = projectEvents(base, written)
  assert.equal(after.tasks.get('T1')?.status, 'reserved')
  assert.equal(after.tasks.get('T2')?.status, 'reserved')
  assert.deepEqual([...after.assignments.keys()].sort(), ['A1', 'A2'])
})
