/**
 * plan-store 行覆盖：导入问题的完整列表排序。
 * 规则见 src/domains/plan/plan-store.ts 文件头。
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
  const { policiesRev: _policiesRev, ...rest } = contract({ inScope: ['src/'] })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: rest }
}

test('importPlan：同类问题的 taskIds 首元素相同时按完整列表排序', async () => {
  const ports = createMemoryPorts('2026-12-05T06:00:00.000Z')
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P1' })
  const draft            = {
    goal: '排序',
    features: [fd('A'), fd('B'), fd('C')],
    tasks: [td('A1', 'A'), td('B1', 'B'), td('C1', 'C')],
  }

  const result = await store.importPlan({ draft, sourceRef: 'test' })
  assert.equal(result.planId, 'P1')
  assert.deepEqual(
    result.issues.map((issue) => [issue.code, [...issue.taskIds]]),
    [
      ['scope_overlap', ['A1', 'B1']],
      ['scope_overlap', ['A1', 'C1']],
      ['scope_overlap', ['B1', 'C1']],
    ],
 )
})
