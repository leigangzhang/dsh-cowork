/**
 * plan-tool 变异补齐：未知计划的状态变更、status 的计划排序、propose / interject
 * 缺省参数不塞 undefined 键。
 * 规则见 src/domains/plan/plan-tool.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore, handleCoworkPlan } = await import('../../../src/domains/plan/index.ts')

const { contract } = await import('../../fixtures/plan-builders.mjs')

const START = '2026-12-05T06:00:00.000Z'
const MASTER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }

function setup(planIds) {
  const ports = createMemoryPorts(START)
  let index = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => planIds[index++] })
  return { store, ports }
}

function draft(goal, suffix) {
  const { policiesRev: _p, ...c } = contract()
  return {
    goal,
    features: [{ featureId: `F${suffix}`, title: 'F', dependsOn: [], ownedScope: [] }],
    tasks: [{ taskId: `T${suffix}`, featureId: `F${suffix}`, title: 'T', dependsOn: [], contract: c }],
  }
}

test('cowork_plan：pause / resume / cancel 的任务不存在时返回不存在', async () => {
  const { store } = setup(['plan-1'])
  for (const action of ['pause', 'resume', 'cancel']        ) {
    const r = await handleCoworkPlan(store, MASTER, { action, planId: 'nope', reason: 'x' })
    assert.deepEqual(r, { ok: false, planId: 'nope', rev: null, status: null, summary: '计划不存在：nope', issues: [] })
  }
})

test('cowork_plan：status 按 createdAt 升序，createdAt 不同时不按 planId 排', async () => {
  const { store, ports } = setup(['plan-2', 'plan-1'])
  ports.clock.set('2026-12-05T06:05:00.000Z')
  await store.importPlan({ draft: draft('先创建', 'A'), sourceRef: 'x' })
  ports.clock.set('2026-12-05T06:10:00.000Z')
  await store.importPlan({ draft: draft('后创建', 'B'), sourceRef: 'x' })

  const r = await handleCoworkPlan(store, MASTER, { action: 'status' })
  assert.deepEqual(r.snapshot?.map((line) => line.planId), ['plan-2', 'plan-1'])
})

test('cowork_plan：createdAt 不同时即使 planId 顺序相反也按 createdAt 排', async () => {
  const { store, ports } = setup(['plan-2', 'plan-1'])
  ports.clock.set('2026-12-05T06:10:00.000Z')
  await store.importPlan({ draft: draft('后创建', 'A'), sourceRef: 'x' })
  ports.clock.set('2026-12-05T06:05:00.000Z')
  await store.importPlan({ draft: draft('先创建', 'B'), sourceRef: 'x' })

  const r = await handleCoworkPlan(store, MASTER, { action: 'status' })
  assert.deepEqual(r.snapshot?.map((line) => line.planId), ['plan-1', 'plan-2'])
})

test('cowork_plan：status 在 createdAt 相同时按 planId 升序', async () => {
  const { store } = setup(['plan-1', 'plan-2'])
  await store.importPlan({ draft: draft('第一', 'A'), sourceRef: 'x' })
  await store.importPlan({ draft: draft('第二', 'B'), sourceRef: 'x' })

  const r = await handleCoworkPlan(store, MASTER, { action: 'status' })
  assert.deepEqual(r.snapshot?.map((line) => line.planId), ['plan-1', 'plan-2'])
})

test('cowork_plan：createdAt 相同时 planId 小的在前，与 Map 顺序无关', async () => {
  const { store } = setup(['plan-2', 'plan-1'])
  await store.importPlan({ draft: draft('第二', 'A'), sourceRef: 'x' })
  await store.importPlan({ draft: draft('第一', 'B'), sourceRef: 'x' })

  const r = await handleCoworkPlan(store, MASTER, { action: 'status' })
  assert.deepEqual(r.snapshot?.map((line) => line.planId), ['plan-1', 'plan-2'])
})

function proposalsSpy(captured               )                {
  return {
    async propose(input) {
      captured.push(input)
      return { ok: true, planId: 'plan-9', summary: '已提案', plannerBrief: null }
    },
    async submitPlan() {
      return { status: 'unknown_proposal' }
    },
  }
}

test('cowork_plan：propose 把给出的 autonomy / approval 原样传给服务', async () => {
  const { store } = setup(['plan-1'])
  const captured                 = []
  const params                   = { action: 'propose', goal: '新计划', autonomy: 'auto-low', approval: 'always' }
  await handleCoworkPlan(store, MASTER, params, { proposals: proposalsSpy(captured) })
  assert.deepEqual(captured, [{ goal: '新计划', autonomy: 'auto-low', approval: 'always' }])
})

test('cowork_plan：propose 没给 autonomy / approval 时不传这两个键', async () => {
  const { store } = setup(['plan-1'])
  const captured                 = []
  await handleCoworkPlan(store, MASTER, { action: 'propose', goal: '新计划' }, { proposals: proposalsSpy(captured) })
  assert.equal(Object.hasOwn(captured[0], 'autonomy'), false)
  assert.equal(Object.hasOwn(captured[0], 'approval'), false)
})

test('cowork_plan：interject 没给 taskId 时不传这个键，sessionId 取调用方', async () => {
  const { store } = setup(['plan-1'])
  const captured                   = []
  const interjections                = {
    async interject(input) {
      captured.push(input)
      return { ok: true, planId: null, rev: null, status: null, summary: 'ok', issues: [] }
    },
    async revoke() {},
  }
  await handleCoworkPlan(store, MASTER, { action: 'interject', planId: 'plan-1', kind: 'policy', text: 'x' }, { interjections })
  assert.equal(Object.hasOwn(captured[0], 'taskId'), false)
  assert.equal(captured[0]?.sessionId, 'S-master')
})
