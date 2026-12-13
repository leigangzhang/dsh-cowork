/**
 * 活跃时间（P3，模块 active-time）：activeMinutes、suspensionsFrom，看门狗 overrun 扣除宿主睡眠，
 * 对账在唤醒宽限 tick 写 host.suspended。规则正文见 src/domains/plan/plan-observe.ts 第一节、watchdog.ts 第 5 步、
 * reconcile.ts 第 1a、2 步。期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { activeMinutes, createOrchestrator, createPlanStore, createReconciler, evaluateLeases, suspensionsFrom } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { NOW, assignment, contract, plan, session, task } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('active-time')
const at = (hhmm) => `2026-12-05T${hhmm}:00.000Z`
const s = (from       , to       )             => ({ from: at(from), to: at(to) })

// ---------------------------------------------------------------------------
// activeMinutes
// ---------------------------------------------------------------------------

const MINUTES                         = [
  { name: '没有睡眠：墙钟', from: at('06:00'), to: at('07:30'), suspensions: [], expect: 90 },
  { name: 'to 早于 from：0', from: at('07:00'), to: at('06:00'), suspensions: [], expect: 0 },
  { name: 'to 等于 from：0', from: at('07:00'), to: at('07:00'), suspensions: [], expect: 0 },
  { name: '睡眠在区间内：整段扣掉', from: at('06:00'), to: at('08:00'), suspensions: [s('06:30', '07:00')], expect: 90 },
  { name: '睡眠跨过起点：只扣重叠部分', from: at('06:00'), to: at('08:00'), suspensions: [s('05:00', '06:20')], expect: 100 },
  { name: '睡眠跨过终点：只扣重叠部分', from: at('06:00'), to: at('08:00'), suspensions: [s('07:50', '09:00')], expect: 110 },
  { name: '睡眠在区间外：不扣', from: at('06:00'), to: at('08:00'), suspensions: [s('03:00', '04:00'), s('08:00', '09:00')], expect: 120 },
  { name: '两段睡眠互相重叠：重叠部分只扣一次', from: at('06:00'), to: at('08:00'), suspensions: [s('06:45', '07:15'), s('06:30', '07:00')], expect: 75 },
  { name: '睡眠盖住整段：0', from: at('06:00'), to: at('07:00'), suspensions: [s('05:00', '08:00')], expect: 0 },
  { name: '不取整', from: '2026-12-05T06:00:00.000Z', to: '2026-12-05T06:00:30.000Z', suspensions: [], expect: 0.5 },
]

for (const c of MINUTES) {
  test(`活跃时间：${c.name}`, opts, () => {
    assert.equal(activeMinutes(c.from, c.to, c.suspensions), c.expect)
  })
}

test('活跃时间：suspensionsFrom 只取 host.suspended，按 seq 排序，丢掉 to ≤ from 的', opts, () => {
  const base = { projectId: 'proj', actor: 'watchdog'          }
  const events                = [
    { ...base, seq: 5, at: at('09:00'), type: 'host.suspended', payload: { from: at('08:00'), to: at('09:00') } },
    { ...base, seq: 2, at: at('04:00'), type: 'host.suspended', payload: { from: at('03:00'), to: at('04:00') } },
    { ...base, seq: 3, at: at('05:00'), type: 'host.suspended', payload: { from: at('05:00'), to: at('05:00') } },
    { ...base, seq: 4, at: at('05:00'), type: 'timer.cleared', payload: { timerId: 'x' } },
  ]
  assert.deepEqual(suspensionsFrom(events), [s('03:00', '04:00'), s('08:00', '09:00')])
})

// ---------------------------------------------------------------------------
// 看门狗：overrun 按活跃时间
// ---------------------------------------------------------------------------

/** 时限 180 分钟，NOW = 06:00，05:55 有进展，会话在跑：只可能出 overrun。 */
const OVERRUN                         = [
  { name: '墙钟 181 分钟、睡了 60 分钟：不超时', startedAt: at('02:59'), suspensions: [s('03:00', '04:00')], overrun: false },
  { name: '墙钟 240 分钟、睡了 60 分钟：正好 180，超时', startedAt: at('02:00'), suspensions: [s('02:30', '03:30')], overrun: true },
  { name: '睡眠在开工之前：不扣，超时', startedAt: at('02:59'), suspensions: [s('01:00', '02:00')], overrun: true },
]

for (const c of OVERRUN) {
  test(`活跃时间 / 看门狗：${c.name}`, opts, () => {
    const findings = evaluateLeases({
      now: NOW,
      plans: [plan()],
      tasks: [task('T1', 'A', { status: 'running' })],
      assignments: [assignment('X1', 'T1', { sessionId: 'S1', startedAt: c.startedAt, lastProgressAt: at('05:55') })],
      sessions: [session('S1')],
      openQueries: [],
      injections: [],
      handledKeys: [],
      suspensions: c.suspensions,
    })
    assert.deepEqual(findings.map((f) => f.kind), c.overrun ? ['overrun'] : [])
  })
}

// ---------------------------------------------------------------------------
// 对账：唤醒宽限 tick 写 host.suspended，之后的 overrun 扣掉这段
// ---------------------------------------------------------------------------

const START = '2026-12-05T06:00:00.000Z'
const atMin = (min       )         => new Date(Date.parse(START) + min * 60_000).toISOString()
const SESSION = 'mem-session-1'

/** 一个 M 任务（时限 180 分钟）派发后在第 1 分钟上报进展开工。会话不在跑、没有回合事件：只可能出 overrun。 */
async function world()                 {
  const ports = createMemoryPorts(START)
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
    newInboxItemId: () => `I-orch-${++i}`,
  })
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'] })
  const draft            = {
    goal: '活跃时间',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'Task T1', dependsOn: [], contract: c }],
  }
  const r = await store.importPlan({ draft, sourceRef: 'x' })
  assert.ok(r.planId !== null)
  await store.setPlanStatus(r.planId, 'approved', 'approved')
  await store.setPlanStatus(r.planId, 'active', 'started')
  const round = await orch.runRound()
  assert.equal(round.dispatched.length, 1)
  let n = 0
  const rec = createReconciler({ projectId: 'proj', ports, store, newInboxItemId: () => `I${++n}` })
  await progress({ ports, orch, rec }, 1)
  return { ports, orch, rec }
}

async function progress(w      , minute       )                {
  w.ports.clock.set(atMin(minute))
  await w.orch.taskReport({ topicId: 'topic-1', sessionId: SESSION }, { kind: 'progress', taskId: 'T1', planRev: 1, body: '进行中' })
}

async function reconcileAt(
  w      ,
  minute       ,
  options                                                 ,
)                                                                                          {
  w.ports.clock.set(atMin(minute))
  const head = await w.ports.events.head()
  const report = await w.rec.reconcile(options)
  return { events: await w.ports.events.read(head), kinds: report.findings.map((f) => f.kind) }
}

test('活跃时间 / 对账：resumedFrom 非空时先写 host.suspended 并推送（dry-run 也写）', opts, async () => {
  const w = await world()
  const published = w.ports.publisher.published.length
  const { events } = await reconcileAt(w, 100, { dryRun: true, resumedFrom: atMin(20) })
  const first = events[0]
  assert.ok(first !== undefined)
  assert.equal(first.type, 'host.suspended')
  assert.equal(first.actor, 'watchdog')
  assert.equal(first.at, atMin(100))
  assert.deepEqual(first.payload, { from: atMin(20), to: atMin(100) })
  const pushed = w.ports.publisher.published.slice(published).map((p) => (p.event.type === 'event' ? p.event.event.type : p.event.type))
  assert.equal(pushed[0], 'host.suspended')
})

test('活跃时间 / 对账：resumedFrom 缺省、为 null 或不早于 now 时不写', opts, async () => {
  const w = await world()
  const a = await reconcileAt(w, 10, { dryRun: false })
  const b = await reconcileAt(w, 11, { dryRun: false, resumedFrom: null })
  const c = await reconcileAt(w, 12, { dryRun: false, resumedFrom: atMin(12) })
  for (const r of [a, b, c]) assert.deepEqual(r.events.filter((e) => e.type === 'host.suspended'), [])
})

test('活跃时间 / 对账：睡过的 80 分钟不计入 overrun', opts, async () => {
  const slept = await world()
  await reconcileAt(slept, 100, { dryRun: true, resumedFrom: atMin(20) })
  await progress(slept, 190)
  // 墙钟 194 分钟，活跃 114 分钟：不超时。
  assert.deepEqual((await reconcileAt(slept, 195, { dryRun: false })).kinds, [])

  const awake = await world()
  await reconcileAt(awake, 100, { dryRun: true })
  await progress(awake, 190)
  assert.deepEqual((await reconcileAt(awake, 195, { dryRun: false })).kinds, ['overrun'])
})
