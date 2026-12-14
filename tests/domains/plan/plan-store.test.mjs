/**
 * PlanStore 命令层：用内存适配器跑。规则正文见 src/domains/plan/plan-store.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { PlanCommandError, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_BUDGETS } = await import('../../../src/protocol/index.ts')
const { contract } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const START = '2026-12-05T06:00:00.000Z'
const EXISTING = new Set(['src/', 'src/a.ts', 'web/'])

function setup() {
  const ports = createMemoryPorts(START)
  let n = 0
  const store = createPlanStore('proj', ports, {
    pathExists: (path) => EXISTING.has(path),
    newPlanId: () => `plan-${++n}`,
  })
  return { ports, store }
}

function fd(featureId       , overrides                        = {})               {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [], ...overrides }
}
function td(taskId       , featureId       , overrides                                                                                      = {})            {
  const { policiesRev: _ignored, ...c } = contract({ inScope: overrides.scope ?? [], risk: overrides.risk ?? 'low' })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: overrides.dependsOn ?? [], contract: c }
}

const DRAFT            = {
  goal: '导入外部计划',
  features: [fd('A', { ownedScope: ['src/'], topicId: 'topic-a' }), fd('B', { dependsOn: ['A'] })],
  tasks: [td('T1', 'A', { scope: ['src/a.ts'] }), td('T2', 'B', { dependsOn: ['T1'], risk: 'high' })],
}

const opts = ruleOptions('plan-store')

test('PlanStore：导入合法计划，追加 plan.created 与 plan.validated', opts, async () => {
  const { ports, store } = setup()
  const result = await store.importPlan({ draft: DRAFT, sourceRef: 'docs/plan.md' })
  assert.equal(result.planId, 'plan-1')
  assert.deepEqual(result.issues.map((i) => [i.severity, i.code, [...i.taskIds]]), [['warning', 'high_risk_gate', ['T2']]])
  const events = await ports.events.read()
  assert.deepEqual(events.map((e) => e.type), ['plan.created', 'plan.validated'])
  for (const e of events) {
    assert.equal(e.projectId, 'proj')
    assert.equal(e.actor, 'plugin')
    assert.equal(e.at, START)
  }
  const validated = events[1]
  assert.ok(validated?.type === 'plan.validated')
  assert.equal(validated.payload.planId, 'plan-1')
  assert.equal(validated.payload.rev, 1)
  assert.equal(validated.payload.issues.length, 1)
})

test('PlanStore：导入后的计划、Feature、任务字段', opts, async () => {
  const { store } = setup()
  await store.importPlan({ draft: DRAFT, sourceRef: 'docs/plan.md' })
  const snap = await store.snapshot()
  assert.deepEqual(snap.plans.get('plan-1'), {
    planId: 'plan-1',
    projectId: 'proj',
    rev: 1,
    goal: '导入外部计划',
    status: 'draft',
    autonomy: 'manual',
    budgets: DEFAULT_BUDGETS,
    policies: [],
    policiesRev: 0,
    source: { kind: 'import', ref: 'docs/plan.md' },
    runParams: {},
    priority: 0,
    createdAt: START,
    updatedAt: START,
  })
  assert.deepEqual(snap.features.get('A'), {
    featureId: 'A',
    planId: 'plan-1',
    title: 'Feature A',
    dependsOn: [],
    topicId: 'topic-a',
    ownedScope: ['src/'],
    status: 'pending',
  })
  assert.equal(snap.features.get('B')?.topicId, null)
  const t1 = snap.tasks.get('T1')
  assert.equal(t1?.status, 'pending')
  assert.equal(t1?.gate, 'none')
  assert.equal(t1?.planId, 'plan-1')
  assert.equal(t1?.attempts, 0)
  assert.equal(t1?.planRev, 1)
  assert.equal(t1?.readySince, null)
  assert.equal(t1?.documentId, null)
  assert.equal(t1?.contract.policiesRev, 0)
  assert.deepEqual(t1?.contract.inScope, ['src/a.ts'])
  assert.equal(snap.tasks.get('T2')?.gate, 'pending')
  assert.deepEqual(snap.tasks.get('T2')?.dependsOn, ['T1'])
})

test('PlanStore：草稿里的 autonomy、budgets、runParams、priority 覆盖默认值', opts, async () => {
  const { store } = setup()
  await store.importPlan({
    draft: { ...DRAFT, autonomy: 'auto-low', budgets: { maxReplans: 2 }, runParams: { maxActiveTopics: 1 }, priority: 7 },
    sourceRef: 'x',
  })
  const plan = (await store.snapshot()).plans.get('plan-1')
  assert.equal(plan?.autonomy, 'auto-low')
  assert.deepEqual(plan?.budgets, { ...DEFAULT_BUDGETS, maxReplans: 2 })
  assert.deepEqual(plan?.runParams, { maxActiveTopics: 1 })
  assert.equal(plan?.priority, 7)
})

test('PlanStore：有 error 时拒绝，不写事件、不推送、不消耗 id', opts, async () => {
  const { ports, store } = setup()
  const result = await store.importPlan({ draft: { ...DRAFT, tasks: [td('T1', 'Z')] }, sourceRef: 'x' })
  assert.equal(result.planId, null)
  assert.deepEqual(result.issues.map((i) => i.code), ['unknown_feature'])
  assert.equal(await ports.events.head(), 0)
  assert.equal(ports.publisher.published.length, 0)
  const ok = await store.importPlan({ draft: DRAFT, sourceRef: 'x' })
  assert.equal(ok.planId, 'plan-1')
})

test('PlanStore：featureId、taskId 在项目内唯一，与已有计划重复就拒绝', opts, async () => {
  const { ports, store } = setup()
  await store.importPlan({ draft: DRAFT, sourceRef: 'a' })
  const head = await ports.events.head()
  const again = await store.importPlan({ draft: DRAFT, sourceRef: 'b' })
  assert.equal(again.planId, null)
  assert.deepEqual(
    again.issues.map((i) => [i.severity, i.code, [...i.taskIds]]),
    [
      ['error', 'duplicate_id', []],
      ['error', 'duplicate_id', []],
      ['error', 'duplicate_id', ['T1']],
      ['error', 'duplicate_id', ['T2']],
      ['warning', 'high_risk_gate', ['T2']],
    ],
 )
  assert.equal(await ports.events.head(), head)
})

test('PlanStore：路径检查走 options.pathExists', opts, async () => {
  const { store } = setup()
  const result = await store.importPlan({ draft: { goal: 'g', features: [fd('A')], tasks: [td('T1', 'A', { scope: ['lib/x.ts'] })] }, sourceRef: 'x' })
  assert.equal(result.planId, 'plan-1')
  assert.deepEqual(result.issues.map((i) => i.code), ['path_missing'])
})

test('PlanStore：每条写入的事件按顺序推给面板', opts, async () => {
  const { ports, store } = setup()
  await store.importPlan({ draft: DRAFT, sourceRef: 'x' })
  await store.setPlanStatus('plan-1', 'approved', '用户批准')
  const events = await ports.events.read()
  assert.deepEqual(
    ports.publisher.published.map((p) => [p.projectId, p.event.type === 'event' ? p.event.event.seq : -1]),
    events.map((e) => ['proj', e.seq]),
 )
})

test('PlanStore：状态按 PLAN_TRANSITIONS 前进，rev 不变，at 取当前时钟', opts, async () => {
  const { ports, store } = setup()
  await store.importPlan({ draft: DRAFT, sourceRef: 'x' })
  ports.clock.advance(60)
  await store.setPlanStatus('plan-1', 'approved', '用户批准')
  await store.setPlanStatus('plan-1', 'active', '开工')
  await store.setPlanStatus('plan-1', 'paused', '暂停')
  await store.setPlanStatus('plan-1', 'active', '继续')
  const events = (await ports.events.read()).filter((e) => e.type === 'plan.status_changed')
  assert.deepEqual(
    events.map((e) => (e.type === 'plan.status_changed' ? [e.payload.from, e.payload.to, e.payload.rev, e.payload.reason] : [])),
    [
      ['draft', 'approved', 1, '用户批准'],
      ['approved', 'active', 1, '开工'],
      ['active', 'paused', 1, '暂停'],
      ['paused', 'active', 1, '继续'],
    ],
 )
  assert.equal(events[0]?.at, '2026-12-05T06:01:00.000Z')
  const plan = (await store.snapshot()).plans.get('plan-1')
  assert.equal(plan?.status, 'active')
  assert.equal(plan?.rev, 1)
})

test('PlanStore：不允许的状态转换抛 illegal_status，不写事件', opts, async () => {
  const { ports, store } = setup()
  await store.importPlan({ draft: DRAFT, sourceRef: 'x' })
  const head = await ports.events.head()
  await assert.rejects(store.setPlanStatus('plan-1', 'active', '跳过批准'), (e        ) => e instanceof PlanCommandError && e.code === 'illegal_status')
  await store.setPlanStatus('plan-1', 'cancelled', '不做了')
  await assert.rejects(store.setPlanStatus('plan-1', 'draft', '复活'), (e        ) => e instanceof PlanCommandError && e.code === 'illegal_status')
  assert.equal(await ports.events.head(), head + 1)
})

test('PlanStore：计划不存在抛 unknown_plan', opts, async () => {
  const { store } = setup()
  await assert.rejects(store.setPlanStatus('plan-9', 'approved', ''), (e        ) => e instanceof PlanCommandError && e.code === 'unknown_plan')
})

test('PlanStore：两份计划各自独立，快照 seq 等于日志 head', opts, async () => {
  const { ports, store } = setup()
  await store.importPlan({ draft: DRAFT, sourceRef: 'a' })
  await store.importPlan({ draft: { goal: '第二份', features: [fd('C')], tasks: [td('T9', 'C')] }, sourceRef: 'b' })
  const snap = await store.snapshot()
  assert.deepEqual([...snap.plans.keys()].sort(), ['plan-1', 'plan-2'])
  assert.equal(snap.tasks.get('T9')?.planId, 'plan-2')
  assert.equal(snap.seq, await ports.events.head())
})

test('PlanStore：空日志的快照是空投影', opts, async () => {
  const { store } = setup()
  const snap = await store.snapshot()
  assert.equal(snap.seq, 0)
  assert.equal(snap.plans.size, 0)
})
