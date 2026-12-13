/**
 * 计划时间线（P8，模块 plan-timeline）：会话观测、甘特区间与轮换、token 桶、按主题时间线、截止时间。
 * 规则正文见 src/domains/plan/plan-timeline.ts 的文件头。期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createDeadlineCommand, createPlanStore, createSessionObserver, latestSessionObservations, PlanCommandError, planTimeline, sessionObservedPayloads } = await import('../../../src/domains/plan/index.ts')

const { assignment, contract, feature, plan, session, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('plan-timeline')
const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

let seq = 0
const ev = (min, type, payload, actor = 'plugin') =>
  ({ seq: ++seq, at: at(min), projectId: 'proj', type, actor, payload })
const observed = (min, sessionId, running, pendingApprovalSince = null) =>
  ev(min, 'session.observed', { sessionId, running, pendingApprovalSince, lastEventAt: at(min) })

// ---------------------------------------------------------------------------
// 一、会话观测
// ---------------------------------------------------------------------------

test('latestSessionObservations / sessionObservedPayloads：只给变化了的、未归档的会话', opts, () => {
  seq = 0
  const events = [observed(1, 'S-A', true), observed(2, 'S-B', false), observed(3, 'S-A', false)]
  const latest = latestSessionObservations(events)
  assert.deepEqual(latest.get('S-A'), { sessionId: 'S-A', running: false, pendingApprovalSince: null, lastEventAt: at(3) })
  assert.equal(latest.size, 2)

  const payloads = sessionObservedPayloads(latest, [
    session('S-A', { running: false, lastEventAt: at(9) }),
    session('S-B', { running: true, lastEventAt: at(8) }),
    session('S-C', { running: false, pendingApprovalSince: at(7), lastEventAt: at(7) }),
    session('S-D', { archived: true, lastEventAt: null }),
    session('S-E', { running: false, pendingApprovalSince: null, lastEventAt: null }),
  ])
  assert.deepEqual(payloads, [
    { sessionId: 'S-B', running: true, pendingApprovalSince: null, lastEventAt: at(8) },
    { sessionId: 'S-C', running: false, pendingApprovalSince: at(7), lastEventAt: at(7) },
    { sessionId: 'S-E', running: false, pendingApprovalSince: null, lastEventAt: null },
  ])
})

test('createSessionObserver：有变化才写 session.observed，一次 append、逐条推送', opts, async () => {
  const ports = createMemoryPorts(at(0))
  const base = { topicId: null, inbox: [] }
  ports.sessions.sessions.set('S-A', { ...session('S-A', { running: true, lastEventAt: at(0) }), ...base })
  const observer = createSessionObserver({ projectId: 'proj', ports })

  assert.equal(await observer.observe(), 1)
  assert.equal(await observer.observe(), 0)
  ports.clock.set(at(5))
  ports.sessions.sessions.set('S-A', { ...session('S-A', { running: false, pendingApprovalSince: at(4), lastEventAt: at(4) }), ...base })
  assert.equal(await observer.observe(), 1)

  const events = await ports.events.read()
  assert.deepEqual(
    events.map((e) => [e.type, e.actor, e.at, e.payload]),
    [
      ['session.observed', 'watchdog', at(0), { sessionId: 'S-A', running: true, pendingApprovalSince: null, lastEventAt: at(0) }],
      ['session.observed', 'watchdog', at(5), { sessionId: 'S-A', running: false, pendingApprovalSince: at(4), lastEventAt: at(4) }],
    ],
 )
  assert.equal(ports.publisher.published.length, 2)
})

// ---------------------------------------------------------------------------
// 二、planTimeline
// ---------------------------------------------------------------------------

const PLAN = plan({ deadline: at(480), budgets: { ...plan().budgets, tokens: 1_000_000 } })
const FEATURES = [feature('FA', { topicId: 'tA' }), feature('FB', { topicId: 'tB' }), feature('FC', { topicId: 'tC' }), feature('FX')]
const TASKS = [
  task('T2', 'FA', { status: 'running' }),
  task('T4', 'FB', { status: 'blocked' }),
  task('T5', 'FC', { status: 'running' }),
  task('T9', 'FZ', { planId: 'P2', status: 'running' }),
]
const ASSIGNMENTS = [
  assignment('AS1', 'T2', { topicId: 'tA', sessionId: 'S-A0', state: 'released', reservedAt: at(0), dispatchedAt: at(0), releasedAt: at(20) }),
  assignment('AS2', 'T2', { topicId: 'tA', sessionId: 'S-A', reservedAt: at(20), dispatchedAt: at(20) }),
  assignment('AS4', 'T4', { topicId: 'tB', sessionId: 'S-B', reservedAt: at(5), dispatchedAt: at(5) }),
  assignment('AS5', 'T5', { topicId: 'tC', sessionId: 'S-C', reservedAt: at(8), dispatchedAt: at(8) }),
  assignment('AS9', 'T9', { topicId: 'tZ', sessionId: 'S-Z', reservedAt: at(0), dispatchedAt: at(0) }),
  assignment('AS6', 'T5', { topicId: 'tC', sessionId: null, state: 'reserved', reservedAt: at(44), dispatchedAt: null }),
]

seq = 100
const EVENTS = [
  ev(0, 'assignment.dispatched', { assignmentId: 'AS1', topicId: 'tA', sessionId: 'S-A0', route: 'create', sessionTokens: 1_000 }),
  ev(5, 'assignment.dispatched', { assignmentId: 'AS4', topicId: 'tB', sessionId: 'S-B', route: 'create', sessionTokens: 0 }),
  ev(8, 'assignment.dispatched', { assignmentId: 'AS5', topicId: 'tC', sessionId: 'S-C', route: 'create', sessionTokens: null }),
  ev(10, 'assignment.progress', { assignmentId: 'AS1', at: at(10), sessionTokens: 31_000 }),
  ev(12, 'task.status_changed', { taskId: 'T4', from: 'running', to: 'blocked', cause: 'blocker', note: null }),
  observed(15, 'S-C', false),
  ev(18, 'assignment.progress', { assignmentId: 'AS5', at: at(18), sessionTokens: 5_000 }),
  ev(20, 'assignment.dispatched', { assignmentId: 'AS2', topicId: 'tA', sessionId: 'S-A', route: 'rotate', sessionTokens: 2_000 }),
  observed(22, 'S-C', false, at(21)),
  ev(25, 'assignment.progress', { assignmentId: 'AS2', at: at(25), sessionTokens: 12_000 }),
  ev(26, 'task.status_changed', { taskId: 'T4', from: 'blocked', to: 'running', cause: 'answered', note: null }),
  ev(27, 'assignment.progress', { assignmentId: 'AS5', at: at(27), sessionTokens: 4_000 }),
  observed(30, 'S-C', true),
  ev(31, 'task.status_changed', { taskId: 'T4', from: 'running', to: 'blocked', cause: 'blocker', note: null }),
  ev(33, 'assignment.progress', { assignmentId: 'AS9', at: at(33), sessionTokens: 900_000 }),
  observed(34, 'S-A0', false),
  observed(40, 'S-B', false),
]

const NOW = at(45)
const input = { now: NOW, plan: PLAN, features: FEATURES, tasks: TASKS, assignments: ASSIGNMENTS, events: EVENTS }

const span = (kind, taskId, topicId, from, to) =>
  ({ kind, taskId, topicId, from: at(from), to: to === null ? null : at(to) })

test('planTimeline：截止、预算、区间与轮换', opts, () => {
  const t = planTimeline(input)
  assert.equal(t.planId, 'P1')
  assert.equal(t.at, NOW)
  assert.equal(t.deadline, at(480))
  assert.equal(t.tokenBudget, 1_000_000)
  assert.deepEqual(t.spans, [
    span('blocked', 'T4', 'tB', 12, 26),
    span('idle_unreported', 'T5', 'tC', 15, 18),
    span('awaiting_approval', 'T5', 'tC', 21, 30),
    span('idle_unreported', 'T5', 'tC', 22, 27),
    span('blocked', 'T4', 'tB', 31, null),
    span('idle_unreported', 'T4', 'tB', 40, null),
  ])
  assert.deepEqual(t.rotations, [{ at: at(20), taskId: 'T2', topicId: 'tA', sessionId: 'S-A' }])
})

test('planTimeline：token 桶（缺省窗口从第一次派发到 now，5 分钟一桶；第一次读数不计、负增量计 0、别的计划不算）', opts, () => {
  const t = planTimeline(input)
  assert.equal(t.tokenBucketMinutes, 5)
  assert.deepEqual(
    t.tokenBuckets,
    [0, 5, 10, 15, 20, 25, 30, 35, 40].map((m) => ({ from: at(m), tokens: m === 10 ? 30_000 : m === 25 ? 10_000 : 0 })),
 )
})

test('planTimeline：指定窗口与桶宽；窗口外的增量丢弃', opts, () => {
  const t = planTimeline({ ...input, window: { from: at(20), to: at(30), bucketMinutes: 10 } })
  assert.equal(t.tokenBucketMinutes, 10)
  assert.deepEqual(t.tokenBuckets, [{ from: at(20), tokens: 10_000 }])
})

test('planTimeline：没有派发过的计划，窗口是 now 前 60 分钟；没有截止为 null', opts, () => {
  const t = planTimeline({ ...input, plan: plan(), assignments: [], events: [] })
  assert.equal(t.deadline, null)
  assert.equal(t.tokenBuckets.length, 12)
  assert.equal(t.tokenBuckets[0]?.from, at(-15))
  assert.ok(t.tokenBuckets.every((b) => b.tokens === 0))
  assert.deepEqual(t.spans, [])
})

test('planTimeline：按主题时间线（Feature 顺序；运行 / 空闲来自会话观测，叠加阻塞与等审批）', opts, () => {
  const t = planTimeline(input)
  assert.deepEqual(t.lanes, [
    { topicId: 'tA', segments: [{ kind: 'running', from: at(0), to: at(20) }, { kind: 'running', from: at(20), to: null }] },
    {
      topicId: 'tB',
      segments: [
        { kind: 'running', from: at(5), to: at(40) },
        { kind: 'blocked', from: at(12), to: at(26) },
        { kind: 'blocked', from: at(31), to: null },
        { kind: 'idle', from: at(40), to: null },
      ],
    },
    {
      topicId: 'tC',
      segments: [
        { kind: 'running', from: at(8), to: at(15) },
        { kind: 'idle', from: at(15), to: at(30) },
        { kind: 'awaiting_approval', from: at(21), to: at(30) },
        { kind: 'running', from: at(30), to: null },
      ],
    },
  ])
})

// ---------------------------------------------------------------------------
// 三、截止时间：导入与修改
// ---------------------------------------------------------------------------

async function world(deadline) {
  const ports = createMemoryPorts(at(0))
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P1' })
  const { policiesRev: _p, ...c } = contract()
  const draft = {
    goal: '导出功能',
    ...(deadline === undefined ? {} : { deadline }),
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: [] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: c }],
  }
  const r = await store.importPlan({ draft, sourceRef: 'x' })
  assert.equal(r.planId, 'P1')
  return { ports, store, command: createDeadlineCommand({ projectId: 'proj', ports, store }) }
}

test('importPlan：草稿带 deadline 时计划带上规范化的截止时间；不带或为 null 时计划没有这个字段', opts, async () => {
  const withDeadline = await world('2026-12-12T10:00:00Z')
  assert.equal((await withDeadline.store.snapshot()).plans.get('P1')?.deadline, '2026-12-12T10:00:00.000Z')
  for (const d of [undefined, null]) {
    const w = await world(d)
    assert.equal('deadline' in ((await w.store.snapshot()).plans.get('P1') ?? {}), false)
  }
})

test('setDeadline：写 plan.deadline_changed（rev + 1）；相同不写；非法时间、已结束计划拒绝；未知计划抛错', opts, async () => {
  const { ports, store, command } = await world(undefined)
  ports.clock.set(at(3))
  assert.deepEqual(await command.setDeadline('P1', '2026-12-12T18:00:00+08:00'), { ok: true, rev: 2 })
  const p = (await store.snapshot()).plans.get('P1')
  assert.equal(p?.deadline, '2026-12-12T10:00:00.000Z')
  assert.equal(p?.rev, 2)
  assert.deepEqual(await command.setDeadline('P1', '2026-12-12T10:00:00.000Z'), { ok: true, rev: 2 })
  assert.deepEqual(await command.setDeadline('P1', '周五'), { ok: false, rev: 2 })
  assert.deepEqual(await command.setDeadline('P1', null), { ok: true, rev: 3 })
  assert.equal((await store.snapshot()).plans.get('P1')?.deadline, null)

  const events = await ports.events.read()
  const changes = events.filter((e) => e.type === 'plan.deadline_changed')
  assert.deepEqual(changes.map((e) => [e.actor, e.at, e.payload]), [
    ['user', at(3), { planId: 'P1', rev: 2, deadline: '2026-12-12T10:00:00.000Z' }],
    ['user', at(3), { planId: 'P1', rev: 3, deadline: null }],
  ])
  assert.equal(ports.publisher.published.filter((p) => p.event.type === 'event' && p.event.event.type === 'plan.deadline_changed').length, 2)

  await store.setPlanStatus('P1', 'cancelled', 'stop')
  assert.deepEqual(await command.setDeadline('P1', '2026-12-13T10:00:00.000Z'), { ok: false, rev: 3 })
  await assert.rejects(command.setDeadline('P9', null), PlanCommandError)
})
