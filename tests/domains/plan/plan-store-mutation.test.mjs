/**
 * plan-store 变异补齐（T-0071）：importPlan 的问题排序（同类按 taskIds，空列表在前）。
 * 规则见 src/domains/plan/plan-store.ts 文件头第 1 条。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore } = await import('../../../src/domains/plan/index.ts')

const { contract } = await import('../../fixtures/plan-builders.mjs')

function fd(featureId) {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}

function td(taskId       , featureId       )            {
  const { policiesRev: _policiesRev, ...rest } = contract({ inScope: [] })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: rest }
}

function draft(goal       , features                        , tasks                     )            {
  return { goal, features, tasks }
}

/** 先建一份含指定 Feature / 任务 id 的计划，供第二份草稿撞 id。 */
async function seeded(taskIds                  )                                              {
  const ports = createMemoryPorts('2026-12-05T06:00:00.000Z')
  let planSeq = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `P${++planSeq}` })
  const seed = await store.importPlan({
    draft: draft('种子', [fd('F0')], taskIds.map((id) => td(id, 'F0'))),
    sourceRef: 'seed',
  })
  assert.equal(seed.planId, 'P1')
  return store
}

test('importPlan：项目里重复的任务 id 按 taskIds 升序，而不是草稿顺序', async () => {
  const store = await seeded(['A', 'Z'])
  const result = await store.importPlan({
    draft: draft('重复', [fd('F1')], [td('Z', 'F1'), td('A', 'F1')]),
    sourceRef: 'test',
  })
  assert.equal(result.planId, null)
  assert.deepEqual(result.issues.map((issue) => [...issue.taskIds]), [['A'], ['Z']])
})

test('importPlan：同类问题里空 taskIds 排在前面（即使它在输入里靠后）', async () => {
  const store = await seeded([])
  await store.importPlan({ draft: draft('种子', [fd('FX')], []), sourceRef: 'seed-feature' })
  const result = await store.importPlan({
    draft: draft('重复', [fd('FX')], [td('TX', 'FX'), td('TX', 'FX')]),
    sourceRef: 'test',
  })
  assert.equal(result.planId, null)
  assert.deepEqual(
    result.issues.filter((issue) => issue.code === 'duplicate_id').map((issue) => [...issue.taskIds]),
    [[], ['TX']],
 )
})
