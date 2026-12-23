/**
 * project-memory 变异补齐：事件顺序、移除事件与无会话插话、计划摘要的事件匹配、
 * 计划选择的时间与 planId 比较、check 里非字符串字段、无 paths 的约定。
 * 规则见 src/domains/document/project-memory.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createMemoryCommands, projectMemoryView } = await import('../../../src/domains/document/index.ts')
const { createPlanStore, EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { contract, plan, task } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

const policy = (policyId, createdAt = at(0)) => ({ policyId, text: policyId, enforcedBy: null, createdAt })
function projection(overrides = {}) {
  return { ...EMPTY_PROJECTION, ...overrides }
}

function event(seq, type, payload, atMin = 0) {
  return { seq, at: at(atMin), projectId: 'proj', type, actor: 'plugin', payload }
}

test('projectMemoryView：同一创建时间的规则输入已升序时保持原顺序', () => {
  const createdAt = at(0)
  const p = (policyId) => ({ policyId, text: policyId, enforcedBy: null, createdAt })
  const view = projectMemoryView({
    now: at(0),
    projection: projection({ plans: new Map([['P1', plan({ planId: 'P1', policies: [p('A'), p('B')] })]]) }),
    events: [],
  })
  assert.deepEqual(view.rules.map((rule) => rule.policy.policyId), ['A', 'B'])
})

test('projectMemoryView：按 seq 处理 policy_changed，后来的 added 覆盖 revision', () => {
  const p = policy('POL')
  const view = projectMemoryView({
    now: at(10),
    projection: projection({ plans: new Map([['P1', plan({ planId: 'P1', policies: [p] })]]) }),
    events: [
      event(2, 'plan.policy_changed', { planId: 'P1', rev: 2, policiesRev: 7, added: p, removedPolicyId: null }, 3),
      event(1, 'plan.policy_changed', { planId: 'P1', rev: 2, policiesRev: 5, added: p, removedPolicyId: null }, 2),
    ],
  })
  assert.equal(view.rules[0]?.rev, 7)
})

test('projectMemoryView：只有移除的 policy_changed 不抛错', () => {
  const p = policy('POL')
  const view = projectMemoryView({
    now: at(10),
    projection: projection({ plans: new Map([['P1', plan({ planId: 'P1', policies: [p] })]]) }),
    events: [event(1, 'plan.policy_changed', { planId: 'P1', rev: 2, policiesRev: 1, added: null, removedPolicyId: 'POL' })],
  })
  assert.equal(view.rules.length, 1)
  assert.equal(view.rules[0]?.rev, 0)
})

test('projectMemoryView：插话没有 sessionId 时来源的 sessionId 为 null', () => {
  const p = policy('POL')
  const interjection = {
    interjectionId: 'IJ1',
    planId: 'P1',
    kind: 'policy',
    text: '引文',
    taskId: null,
    effect: { kind: 'policy_added', policyId: 'POL' },
    createdAt: at(1),
  }
  const view = projectMemoryView({
    now: at(10),
    projection: projection({ plans: new Map([['P1', plan({ planId: 'P1', policies: [p] })]]) }),
    events: [event(1, 'interjection.classified', { interjection }, 1)],
  })
  assert.deepEqual(view.rules[0]?.source, { kind: 'user', sessionId: null, quote: '引文', interjectionId: 'IJ1' })
})

function summaryProjection() {
  const closed = [
    plan({ planId: 'P1', status: 'done', updatedAt: at(0) }),
    plan({ planId: 'P2', status: 'done', updatedAt: at(0) }),
  ]
  return projection({ plans: new Map(closed.map((item) => [item.planId, item])) })
}

test('projectMemoryView：计划摘要只看本计划的 status_changed', () => {
  const view = projectMemoryView({
    now: at(20),
    projection: summaryProjection(),
    events: [
      event(1, 'plan.status_changed', { planId: 'P1', rev: 1, from: 'active', to: 'done', reason: '' }, 5),
      event(2, 'plan.status_changed', { planId: 'P2', rev: 1, from: 'active', to: 'done', reason: '' }, 10),
    ],
  })
  assert.deepEqual(view.planSummaries.map((summary) => [summary.planId, summary.finishedAt]), [
    ['P2', at(10)],
    ['P1', at(5)],
  ])
})

test('projectMemoryView：计划摘要只数本计划的 plan.patched', () => {
  const view = projectMemoryView({
    now: at(20),
    projection: summaryProjection(),
    events: [
      event(1, 'plan.patched', { planId: 'P2', fromRev: 1, toRev: 2, patch: { planId: 'P2', baseRev: 1, reason: '', ops: [] }, features: [], tasks: [] }),
      event(2, 'plan.patched', { planId: 'P2', fromRev: 2, toRev: 3, patch: { planId: 'P2', baseRev: 2, reason: '', ops: [] }, features: [], tasks: [] }),
    ],
  })
  const replans = Object.fromEntries(view.planSummaries.map((summary) => [summary.planId, summary.replans]))
  assert.deepEqual(replans, { P2: 2, P1: 0 })
})

test('projectMemoryView：摘要里的 done / cancelled 计数只算各自状态', () => {
  const tasks = [
    task('T1', 'F1', { planId: 'P1', status: 'done' }),
    task('T2', 'F1', { planId: 'P1', status: 'cancelled' }),
    task('T3', 'F1', { planId: 'P1', status: 'running' }),
  ]
  const view = projectMemoryView({
    now: at(20),
    projection: projection({
      plans: new Map([['P1', plan({ planId: 'P1', status: 'done', updatedAt: at(0) })]]),
      tasks: new Map(tasks.map((item) => [item.taskId, item])),
    }),
    events: [],
  })
  assert.deepEqual(
    view.planSummaries.map((summary) => [summary.tasksDone, summary.tasksCancelled]),
    [[1, 1]],
 )
})

async function twoPlanWorld(planIds, times)

   {
  const ports = createMemoryPorts(at(0))
  let index = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => planIds[index++] })
  for (const time of times) {
    ports.clock.set(at(time))
    const { policiesRev: _p, ...c } = contract()
    await store.importPlan({
      draft: {
        goal: `计划 ${planIds[index - 1]}`,
        features: [{ featureId: `F${index}`, title: 'F', dependsOn: [], ownedScope: [] }],
        tasks: [{ taskId: `T${index}`, featureId: `F${index}`, title: 'T', dependsOn: [], contract: c }],
      },
      sourceRef: 'x',
    })
  }
  return { ports, store }
}

async function addPolicyWorld(planIds                  , times                  ) {
  const { ports, store } = await twoPlanWorld(planIds, times)
  let p = 0
  const commands = createMemoryCommands({ projectId: 'proj', ports, store, newPolicyId: () => `POL${++p}`, newConventionId: () => 'CV' })
  return { ports, store, commands }
}

test('addPolicy：无 planId 时跳过已结束的计划', async () => {
  const { ports, store, commands } = await addPolicyWorld(['P1', 'P2'], [10, 5])
  ports.clock.set(at(20))
  await store.setPlanStatus('P1', 'cancelled', 'stop')
  assert.equal((await commands.addPolicy({ text: 'x' })).ok, true)
  const snapshot = await store.snapshot()
  assert.equal(snapshot.plans.get('P1')?.policies.length, 0)
  assert.equal(snapshot.plans.get('P2')?.policies.length, 1)
})

test('addPolicy：无 planId 时取 updatedAt 最晚的计划，不看 Map 顺序', async () => {
  const { store, commands } = await addPolicyWorld(['P2', 'P1'], [10, 5])
  assert.equal((await commands.addPolicy({ text: 'x' })).ok, true)
  const snapshot = await store.snapshot()
  assert.equal(snapshot.plans.get('P2')?.policies.length, 1)
  assert.equal(snapshot.plans.get('P1')?.policies.length, 0)
})

test('addPolicy：updatedAt 相同时取 planId 大的（大 id 在 Map 前面）', async () => {
  const { store, commands } = await addPolicyWorld(['P2', 'P1'], [10, 10])
  assert.equal((await commands.addPolicy({ text: 'x' })).ok, true)
  const snapshot = await store.snapshot()
  assert.equal(snapshot.plans.get('P2')?.policies.length, 1)
  assert.equal(snapshot.plans.get('P1')?.policies.length, 0)
})

test('addPolicy：updatedAt 相同时取 planId 大的（大 id 在 Map 后面）', async () => {
  const { store, commands } = await addPolicyWorld(['P1', 'P2'], [10, 10])
  assert.equal((await commands.addPolicy({ text: 'x' })).ok, true)
  const snapshot = await store.snapshot()
  assert.equal(snapshot.plans.get('P2')?.policies.length, 1)
  assert.equal(snapshot.plans.get('P1')?.policies.length, 0)
})

test('addPolicy：较旧但 planId 更大的计划不会取代较新的计划', async () => {
  const { store, commands } = await addPolicyWorld(['P1', 'P9'], [10, 5])
  assert.equal((await commands.addPolicy({ text: 'x' })).ok, true)
  const snapshot = await store.snapshot()
  assert.equal(snapshot.plans.get('P1')?.policies.length, 1)
  assert.equal(snapshot.plans.get('P9')?.policies.length, 0)
})

async function commandWorld()                                                                                                                                {
  const ports = createMemoryPorts(at(0))
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P1' })
  const { policiesRev: _p, ...c } = contract()
  await store.importPlan({
    draft: { goal: 'g', features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: [] }], tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: c }] },
    sourceRef: 'x',
  })
  let p = 0
  const commands = createMemoryCommands({ projectId: 'proj', ports, store, newPolicyId: () => `POL${++p}`, newConventionId: () => 'CV1' })
  return { ports, commands, store }
}

test('addPolicy：forbid_command 接受字符串 pattern 并去空白', async () => {
  const { commands } = await commandWorld()
  assert.deepEqual(
    await commands.addPolicy({ text: 'x', check: { kind: 'forbid_command', pattern: ' rm -rf ' } }),
    { ok: true, policyId: 'POL1', rev: 2 },
 )
})

test('addPolicy：check 里的非字符串字段整条拒绝且不抛错', async () => {
  const { commands } = await commandWorld()
  const rejected = { ok: false, policyId: null, rev: null }
  const checks = [
    { kind: 'forbid_command', pattern: 42 },
    { kind: 'require_before', trigger: 42, required: 'npm run check:repo-rules' },
    { kind: 'require_before', trigger: 'gh pr merge', required: 42 },
  ]
  for (const check of checks) {
    assert.deepEqual(await commands.addPolicy({ text: 'x', check }), rejected)
  }
})

test('addConvention：不给 paths 时存空数组，topicId 为 null', async () => {
  const { commands, ports } = await commandWorld()
  assert.deepEqual(await commands.addConvention({ text: '约定' }), { conventionId: 'CV1' })
  const view = projectMemoryView({ now: at(3), projection: EMPTY_PROJECTION, events: await ports.events.read() })
  assert.equal(view.conventions.length, 1)
  assert.deepEqual([view.conventions[0]?.paths, view.conventions[0]?.topicId], [[], null])
})
