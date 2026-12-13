/**
 * 计划可视化与运行观测（P3，模块 plan-observe）：前驱、DAG 布局、甘特布局、计划观测，
 * 以及投影与编排器为按任务记 token 补的三处规则（tokensAtStart 取派发读数、tokensAtEnd、releasedAt）。
 * 规则正文见 src/domains/plan/plan-observe.ts、plan-projection.ts、orchestrator.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。默认 NOW = 06:00。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createOrchestrator, createPlanStore, dagLayout, EMPTY_PROJECTION, ganttLayout, observePlan, projectEvents, taskPredecessors } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { NOW, assignment, contract, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('plan-observe')
const at = (hhmm) => `2026-12-05T${hhmm}:00.000Z`

/** 已释放的 assignment。 */
function released(id       , taskId       , overrides                    )             {
  return assignment(id, taskId, { state: 'released', ...overrides })
}

// ---------------------------------------------------------------------------
// 前驱与 DAG
// ---------------------------------------------------------------------------

/** A ← B ← C（C 同时依赖 A、B）；A 内 A1 → A2，A3 依赖一个不存在的任务；C1 跨 Feature 依赖 A2。 */
const SHAPE = {
  features: [feature('A'), feature('B', { dependsOn: ['A'] }), feature('C', { dependsOn: ['A', 'B'] })],
  tasks: [
    task('A1', 'A'),
    task('A2', 'A', { dependsOn: ['A1'] }),
    task('A3', 'A', { dependsOn: ['ZZ'] }),
    task('B1', 'B'),
    task('B2', 'B', { dependsOn: ['B1'] }),
    task('C1', 'C', { dependsOn: ['A2'] }),
  ],
}

const t = (taskId       )              => ({ taskId, via: 'task' })
const f = (taskId       )              => ({ taskId, via: 'feature' })

test('前驱：任务依赖在前；Feature 入口接上游 Feature 的末端任务，不重复', opts, () => {
  const preds = taskPredecessors(SHAPE)
  assert.deepEqual([...preds.keys()], ['A1', 'A2', 'A3', 'B1', 'B2', 'C1'])
  assert.deepEqual(preds.get('A1'), [])
  assert.deepEqual(preds.get('A2'), [t('A1')])
  // 依赖的任务不存在：忽略。
  assert.deepEqual(preds.get('A3'), [])
  // B 依赖 A：A 的末端任务是 A2、A3（A1 被 A2 依赖）。
  assert.deepEqual(preds.get('B1'), [f('A2'), f('A3')])
  // B2 有同 Feature 的前驱，不再接 Feature 依赖。
  assert.deepEqual(preds.get('B2'), [t('B1')])
  // C1 的 A2 是跨 Feature 的任务依赖，C1 仍是 C 的入口；A2 不重复。
  assert.deepEqual(preds.get('C1'), [t('A2'), f('A3'), f('B2')])
})

test('前驱：所属 Feature 或上游 Feature 不在输入里时跳过 Feature 这一步', opts, () => {
  const preds = taskPredecessors({
    features: [feature('B', { dependsOn: ['GONE'] })],
    tasks: [task('B1', 'B'), task('X1', 'X')],
  })
  assert.deepEqual(preds.get('B1'), [])
  assert.deepEqual(preds.get('X1'), [])
})

test('DAG：层号是最长前驱链，层内按 Feature 再按任务顺序编号', opts, () => {
  const layout = dagLayout(SHAPE)
  assert.equal(layout.layers, 5)
  assert.deepEqual(
    layout.nodes.map((n) => [n.taskId, n.featureId, n.layer, n.order]),
    [
      ['A1', 'A', 0, 0],
      ['A2', 'A', 1, 0],
      ['A3', 'A', 0, 1],
      ['B1', 'B', 2, 0],
      ['B2', 'B', 3, 0],
      ['C1', 'C', 4, 0],
    ],
 )
  assert.deepEqual(layout.edges, [
    { from: 'A1', to: 'A2', via: 'task' },
    { from: 'A2', to: 'B1', via: 'feature' },
    { from: 'A3', to: 'B1', via: 'feature' },
    { from: 'B1', to: 'B2', via: 'task' },
    { from: 'A2', to: 'C1', via: 'task' },
    { from: 'A3', to: 'C1', via: 'feature' },
    { from: 'B2', to: 'C1', via: 'feature' },
  ])
})

test('DAG：同层排序看 Feature 下标而不是任务下标，未知 Feature 排最后', opts, () => {
  const layout = dagLayout({
    features: [feature('F'), feature('G')],
    tasks: [task('g1', 'G'), task('h1', 'H'), task('f1', 'F')],
  })
  assert.equal(layout.layers, 1)
  assert.deepEqual(
    layout.nodes.map((n) => [n.taskId, n.layer, n.order]),
    [
      ['g1', 0, 1],
      ['h1', 0, 2],
      ['f1', 0, 0],
    ],
 )
  assert.deepEqual(layout.edges, [])
})

test('DAG：没有任务时 layers 为 0', opts, () => {
  assert.deepEqual(dagLayout({ features: [], tasks: [] }), { nodes: [], edges: [], layers: 0 })
})

// ---------------------------------------------------------------------------
// 甘特
// ---------------------------------------------------------------------------

test('甘特：完成、进行中、取消未派发、按依赖估位', opts, () => {
  const layout              = ganttLayout({
    now: NOW,
    features: [feature('A'), feature('B', { dependsOn: ['A'] })],
    tasks: [
      task('A1', 'A', { status: 'done', contract: { estimate: { size: 'S', tokens: 1 } } }),
      task('A2', 'A', { status: 'running', dependsOn: ['A1'] }),
      task('A3', 'A', { status: 'cancelled' }),
      task('A4', 'A', { status: 'ready', contract: { estimate: { size: 'S', tokens: 1 } } }),
      task('B1', 'B', { status: 'pending', contract: { estimate: { size: 'L', tokens: 1 } } }),
      task('B2', 'B', { status: 'ready', dependsOn: ['B1'], contract: { estimate: { size: 'S', tokens: 1 } } }),
    ],
    assignments: [
      released('X1', 'A1', { reservedAt: at('03:59'), dispatchedAt: at('04:00'), releasedAt: at('04:40') }),
      assignment('X2', 'A2', { reservedAt: at('05:29'), dispatchedAt: at('05:30'), releasedAt: null }),
    ],
  })
  assert.deepEqual(layout, {
    from: at('04:00'),
    to: at('11:30'),
    rows: [
      { taskId: 'A1', featureId: 'A', title: 'Task A1', status: 'done', bar: { kind: 'done', start: at('04:00'), end: at('04:40') }, expectedEnd: at('04:40') },
      // M = 90 分钟：05:30 开工，预计 07:00 结束。
      { taskId: 'A2', featureId: 'A', title: 'Task A2', status: 'running', bar: { kind: 'active', start: at('05:30'), end: NOW }, expectedEnd: at('07:00') },
      { taskId: 'A3', featureId: 'A', title: 'Task A3', status: 'cancelled', bar: null, expectedEnd: null },
      // 没有前驱：从现在开始。
      { taskId: 'A4', featureId: 'A', title: 'Task A4', status: 'ready', bar: { kind: 'estimated', start: NOW, end: at('06:30') }, expectedEnd: at('06:30') },
      // B 依赖 A：A 的末端 A2（07:00）、A3（不约束）、A4（06:30）取最晚；L = 240 分钟。
      { taskId: 'B1', featureId: 'B', title: 'Task B1', status: 'pending', bar: { kind: 'estimated', start: at('07:00'), end: at('11:00') }, expectedEnd: at('11:00') },
      { taskId: 'B2', featureId: 'B', title: 'Task B2', status: 'ready', bar: { kind: 'estimated', start: at('11:00'), end: at('11:30') }, expectedEnd: at('11:30') },
    ],
  })
})

test('甘特：多次派发取最早派发和最晚释放；取消前派发过画取消条；完成却没派发过不画', opts, () => {
  const layout = ganttLayout({
    now: NOW,
    features: [feature('A')],
    tasks: [
      task('A1', 'A', { status: 'done' }),
      task('A2', 'A', { status: 'cancelled' }),
      task('A3', 'A', { status: 'done' }),
    ],
    assignments: [
      released('X2', 'A1', { reservedAt: at('04:20'), dispatchedAt: at('04:25'), releasedAt: at('04:50') }),
      released('X1', 'A1', { reservedAt: at('03:50'), dispatchedAt: at('03:55'), releasedAt: at('04:10') }),
      released('X3', 'A2', { reservedAt: at('05:00'), dispatchedAt: at('05:01'), releasedAt: at('05:20') }),
    ],
  })
  assert.deepEqual(
    layout.rows.map((r) => [r.taskId, r.bar, r.expectedEnd]),
    [
      ['A1', { kind: 'done', start: at('03:55'), end: at('04:50') }, at('04:50')],
      ['A2', { kind: 'cancelled', start: at('05:01'), end: at('05:20') }, at('05:20')],
      ['A3', null, null],
    ],
 )
  assert.equal(layout.from, at('03:55'))
  assert.equal(layout.to, at('05:20'))
})

test('甘特：没有任何条时 from = to = now', opts, () => {
  assert.deepEqual(ganttLayout({ now: NOW, features: [], tasks: [], assignments: [] }), { from: NOW, to: NOW, rows: [] })
})

// ---------------------------------------------------------------------------
// 运行观测
// ---------------------------------------------------------------------------

const OBS_TASKS = [
  task('T1', 'A', { status: 'done', attempts: 2 }),
  task('T2', 'A', { status: 'running', attempts: 1 }),
  task('T3', 'A', { status: 'pending', readySince: null }),
  task('T4', 'A', { status: 'cancelled', contract: { estimate: { size: 'S', tokens: 20_000 } } }),
  task('T5', 'A', { status: 'blocked' }),
  task('T6', 'A', { status: 'in_review' }),
  task('T9', 'Z', { planId: 'P2', status: 'running' }),
]

const OBS_ASSIGNMENTS = [
  // 输入顺序故意颠倒：按 reservedAt 排序后 X2 是最后一条。
  released('X2', 'T1', {
    reservedAt: at('04:40'),
    dispatchedAt: at('04:45'),
    releasedAt: at('05:15'),
    sessionId: 'S2',
    topicId: 'topic-1',
    lastProgressAt: at('05:10'),
    tokensAtStart: 6000,
    tokensAtEnd: 9000,
  }),
  released('X1', 'T1', {
    reservedAt: at('03:50'),
    dispatchedAt: at('04:00'),
    releasedAt: at('04:30'),
    sessionId: 'S1',
    topicId: 'topic-1',
    tokensAtStart: 1000,
    tokensAtEnd: 6000,
  }),
  assignment('X3', 'T2', {
    reservedAt: at('05:30'),
    dispatchedAt: at('05:31'),
    releasedAt: null,
    sessionId: 'S3',
    topicId: 'topic-2',
    tokensAtStart: 100,
    tokensAtEnd: null,
  }),
  assignment('X9', 'T9', { dispatchedAt: at('01:00'), tokensAtStart: 0, tokensAtEnd: 99_999 }),
]

/** 04:10–04:20 宿主睡眠。 */
const SLEEP = [{ from: at('04:10'), to: at('04:20') }]

function observation(overrides                                                                      )                  {
  return {
    featureId: 'A',
    title: `Task ${overrides.taskId}`,
    attempts: 0,
    sessionId: null,
    topicId: null,
    dispatchedAt: null,
    finishedAt: null,
    lastProgressAt: null,
    activeMinutes: null,
    tokens: null,
    estimateTokens: 50_000,
    estimateMinutes: 90,
    ...overrides,
  }
}

test('运行观测：按任务的时间、会话与 token，计划汇总只看本计划', opts, () => {
  const obs                  = observePlan({
    now: NOW,
    plan: plan(),
    features: [feature('A'), feature('Z', { planId: 'P2' })],
    tasks: OBS_TASKS,
    assignments: OBS_ASSIGNMENTS,
    suspensions: SLEEP,
  })
  assert.equal(obs.planId, 'P1')
  assert.deepEqual(obs.counts, { total: 6, waiting: 1, active: 1, review: 1, attention: 1, done: 1, cancelled: 1 })
  // T1：5000 + 3000；其余没有完整读数。
  assert.equal(obs.tokensUsed, 8000)
  // 非 cancelled 的 5 个任务各 50k。
  assert.equal(obs.tokensEstimated, 250_000)
  assert.equal(obs.startedAt, at('04:00'))
  // 04:00 → 06:00 扣掉 10 分钟睡眠。
  assert.equal(obs.activeMinutes, 110)
  assert.deepEqual(obs.tasks.map((o) => o.taskId), ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'])
  assert.deepEqual(
    obs.tasks[0],
    observation({
      taskId: 'T1',
      status: 'done',
      attempts: 2,
      sessionId: 'S2',
      topicId: 'topic-1',
      dispatchedAt: at('04:00'),
      finishedAt: at('05:15'),
      lastProgressAt: at('05:10'),
      // X1 30 − 10（睡眠）+ X2 30；两次派发之间的空档不计。
      activeMinutes: 50,
      tokens: 8000,
    }),
 )
  assert.deepEqual(
    obs.tasks[1],
    observation({
      taskId: 'T2',
      status: 'running',
      attempts: 1,
      sessionId: 'S3',
      topicId: 'topic-2',
      dispatchedAt: at('05:31'),
      activeMinutes: 29,
    }),
 )
  assert.deepEqual(obs.tasks[2], observation({ taskId: 'T3', status: 'pending' }))
  assert.deepEqual(obs.tasks[3], observation({ taskId: 'T4', status: 'cancelled', estimateTokens: 20_000, estimateMinutes: 30 }))
})

test('运行观测：计划已完成时耗时截到最后一个任务完成', opts, () => {
  const obs = observePlan({
    now: NOW,
    plan: plan({ status: 'done' }),
    features: [feature('A')],
    tasks: [OBS_TASKS[0] ],
    assignments: OBS_ASSIGNMENTS,
    suspensions: SLEEP,
  })
  // 04:00 → 05:15 扣掉 10 分钟。
  assert.equal(obs.activeMinutes, 65)
  assert.deepEqual(obs.counts, { total: 1, waiting: 0, active: 0, review: 0, attention: 0, done: 1, cancelled: 0 })
})

test('运行观测：还没派发过时开工时间和耗时为空', opts, () => {
  const obs = observePlan({
    now: NOW,
    plan: plan(),
    features: [feature('A')],
    tasks: [task('T1', 'A')],
    assignments: [],
    suspensions: [],
  })
  assert.equal(obs.startedAt, null)
  assert.equal(obs.activeMinutes, null)
  assert.equal(obs.tokensUsed, 0)
  assert.equal(obs.tokensEstimated, 50_000)
})

// ---------------------------------------------------------------------------
// 投影：按任务记 token 与释放时间
// ---------------------------------------------------------------------------

const T0 = Date.parse('2026-12-05T06:00:00.000Z')
function ev                     (seq       , type  , payload                 )              {
  return { seq, at: atSeq(seq), projectId: 'proj', type, actor: 'plugin', payload }
}
function atSeq(seq       )         {
  return new Date(T0 + seq * 60_000).toISOString()
}

const BASE                         = [
  ev(1, 'plan.created', { plan: plan({ status: 'active' }), features: [feature('A')], tasks: [task('T1', 'A')] }),
  ev(2, 'assignment.reserved', {
    assignment: assignment('X1', 'T1', { state: 'reserved', dispatchedAt: null, startedAt: null, releasedAt: null }),
  }),
]

test('投影：派发读数记作 tokensAtStart，之后每次进展更新 tokensAtEnd，释放记 releasedAt', opts, () => {
  const p = projectEvents(EMPTY_PROJECTION, [
    ...BASE,
    ev(3, 'assignment.dispatched', { assignmentId: 'X1', topicId: 'topic-1', sessionId: 'S1', route: 'reuse', sessionTokens: 1200 }),
    ev(4, 'assignment.progress', { assignmentId: 'X1', at: atSeq(4), sessionTokens: 1500 }),
    ev(5, 'assignment.progress', { assignmentId: 'X1', at: atSeq(5), sessionTokens: null }),
    ev(6, 'assignment.progress', { assignmentId: 'X1', at: atSeq(6), sessionTokens: 2100 }),
  ])
  const running = p.assignments.get('X1')
  assert.equal(running?.tokensAtStart, 1200)
  assert.equal(running?.tokensAtEnd, 2100)
  assert.equal(running?.releasedAt, null)
  const done = projectEvents(p, [ev(7, 'assignment.released', { assignmentId: 'X1', reason: 'done' })]).assignments.get('X1')
  assert.equal(done?.releasedAt, atSeq(7))
  assert.equal(done?.tokensAtEnd, 2100)
})

test('投影：派发没有读数时，第一条有读数的进展同时记开始与最近读数', opts, () => {
  const p = projectEvents(EMPTY_PROJECTION, [
    ...BASE,
    ev(3, 'assignment.dispatched', { assignmentId: 'X1', topicId: 'topic-1', sessionId: 'S1', route: 'create', sessionTokens: null }),
    ev(4, 'assignment.progress', { assignmentId: 'X1', at: atSeq(4), sessionTokens: 700 }),
  ])
  assert.equal(p.assignments.get('X1')?.tokensAtStart, 700)
  assert.equal(p.assignments.get('X1')?.tokensAtEnd, 700)
})

// ---------------------------------------------------------------------------
// 编排器：派发时记会话读数
// ---------------------------------------------------------------------------

async function dispatchOne(adjust                                                      )                                              {
  const ports = createMemoryPorts('2026-12-05T06:00:00.000Z')
  adjust(ports)
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'plan-1' })
  let a = 0
  let m = 0
  let i = 0
  const orch = createOrchestrator({
    projectId: 'proj',
    ports,
    store,
    topics: new FakeTopicDirectory(),
    masterSessionId: 'S-master',
    params: {
      maxActiveTopics: 3,
      blackoutWindows: [],
      utcOffsetMinutes: 480,
      deadlines: DEFAULT_RUN_PARAMS.deadlines,
      rotation: DEFAULT_RUN_PARAMS.rotation,
      safetyMarginTokens: 20_000,
    },
    newAssignmentId: () => `A${++a}`,
    newMsgId: () => `M${++m}`,
    newInboxItemId: () => `I${++i}`,
  })
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'] })
  const draft            = {
    goal: '记 token',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'Task T1', dependsOn: [], contract: c }],
  }
  const r = await store.importPlan({ draft, sourceRef: 'x' })
  assert.ok(r.planId !== null)
  await store.setPlanStatus(r.planId, 'approved', 'approved')
  await store.setPlanStatus(r.planId, 'active', 'started')
  const round = await orch.runRound()
  assert.equal(round.dispatched.length, 1)
  return { events: await ports.events.read() }
}

function dispatchedTokens(events                       )                            {
  const event = events.find((e) => e.type === 'assignment.dispatched')
  return event?.type === 'assignment.dispatched' ? event.payload.sessionTokens : undefined
}

test('编排器：assignment.dispatched 带投递后会话的累计 token', opts, async () => {
  const { events } = await dispatchOne((ports) => {
    const create = ports.sessions.createTopicSession.bind(ports.sessions)
    ports.sessions.createTopicSession = async (input) => {
      const sessionId = await create(input)
      const s = ports.sessions.sessions.get(sessionId)
      ports.sessions.sessions.set(sessionId, { ...s, totalTokens: 1234 })
      return sessionId
    }
  })
  assert.equal(dispatchedTokens(events), 1234)
  const p = projectEvents(EMPTY_PROJECTION, events)
  assert.equal(p.assignments.get('A1')?.tokensAtStart, 1234)
})

test('编排器：session/list 里没有这个会话时 sessionTokens 为 null', opts, async () => {
  const { events } = await dispatchOne((ports) => {
    ports.sessions.listSessions = async () => []
  })
  assert.equal(dispatchedTokens(events), null)
})
