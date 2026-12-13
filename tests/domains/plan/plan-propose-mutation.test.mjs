/**
 * plan-propose 变异补齐（T-0071）：plannerBrief 只列未结束计划、空列表写「无」、占用 id 排序，
 * submitPlan 只认同一个 planId 的 plan.proposed。
 * 规则见 src/domains/plan/plan-propose.ts 文件头第二、三条。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanProposals, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { plan } = await import('../../fixtures/plan-builders.mjs')

const { contract } = await import('../../fixtures/plan-builders.mjs')

const START = '2026-12-06T06:00:00.000Z'

function fd(featureId) {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}

function td(taskId       , featureId       )            {
  const { policiesRev: _p, ...rest } = contract({ inScope: [] })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: rest }
}

function setup()                                                                                                                       {
  const ports = createMemoryPorts(START)
  let n = 0
  let inbox = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `import-${++n}` })
  const proposals = createPlanProposals({
    projectId: 'proj',
    ports,
    store,
    newPlanId: () => `plan-${++n}`,
    newInboxItemId: () => `IB${++inbox}`,
  })
  return { ports, proposals, store }
}

test('propose：没有已有计划时 brief 写「已有计划：无」和「：无」', async () => {
  const { proposals } = setup()
  const result = await proposals.propose({ goal: '新计划' })
  assert.match(result.plannerBrief ?? '', /已有计划：无/)
  assert.match(result.plannerBrief ?? '', /已占用的 id（Feature 与任务 id 在项目内唯一）：无/)
})

test('propose：brief 不列 done / cancelled 的计划', async () => {
  const { ports, proposals } = setup()
  await ports.events.append([
    { at: START, projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: plan({ planId: 'P-done', status: 'done', goal: '已完成' }), features: [], tasks: [] } },
    { at: START, projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: plan({ planId: 'P-old', status: 'cancelled', goal: '已取消' }), features: [], tasks: [] } },
    { at: START, projectId: 'proj', type: 'plan.created', actor: 'plugin', payload: { plan: plan({ planId: 'P-open', status: 'active', goal: '进行中' }), features: [], tasks: [] } },
  ])
  const result = await proposals.propose({ goal: '新计划' })
  const brief = result.plannerBrief ?? ''
  assert.match(brief, /- P-open｜active｜进行中/)
  assert.doesNotMatch(brief, /P-done|已完成/)
  assert.doesNotMatch(brief, /P-old|已取消/)
})

test('propose：占用的 id 按字符串升序，而不是插入顺序', async () => {
  const { proposals, store } = setup()
  const draft            = { goal: '旧', features: [fd('Z'), fd('A')], tasks: [td('T9', 'A')] }
  await store.importPlan({ draft, sourceRef: 'x' })
  const brief = (await proposals.propose({ goal: '新计划' })).plannerBrief ?? ''
  assert.match(brief, /已占用的 id[^\n]*：A、T9、Z\n/)
})

test('submitPlan：没有同一 planId 的 plan.proposed 就是 unknown_proposal（别的提案不算）', async () => {
  const { proposals, store } = setup()
  await proposals.propose({ goal: '别的计划' })
  const outcome = await proposals.submitPlan('plan-unknown', { goal: '新', features: [fd('F')], tasks: [td('T', 'F')] })
  assert.deepEqual(outcome, { status: 'unknown_proposal' })
  assert.equal((await store.snapshot()).plans.has('plan-unknown'), false)
})
