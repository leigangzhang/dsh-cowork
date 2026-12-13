/**
 * plan-store 等价复核（T-0074）：importPlan 返回的问题列表按完整 taskIds 排序。
 * 规则见 src/domains/plan/plan-store.ts 文件头第 1 条：同类按 taskIds 首元素升序，再用完整列表。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore } = await import('../../../src/domains/plan/index.ts')

const { contract } = await import('../../fixtures/plan-builders.mjs')

function feature(featureId) {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}

function task(taskId       , featureId       , scope       )            {
  const { policiesRev: _policiesRev, ...rest } = contract({ inScope: [scope] })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: rest }
}

test('importPlan：首元素不同、后续元素反向的一对 scope_overlap 仍按完整列表排序', async () => {
  const ports = createMemoryPorts('2026-12-05T06:00:00.000Z')
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P1' })
  const draft            = {
    goal: '排序',
    features: [feature('F1'), feature('F2'), feature('F3'), feature('F4')],
    tasks: [
      task('A1', 'F1', 'src/a/'),
      task('Z1', 'F2', 'src/a/'),
      task('B1', 'F3', 'src/b/'),
      task('C1', 'F4', 'src/b/'),
    ],
  }

  const result = await store.importPlan({ draft, sourceRef: 'test' })
  assert.deepEqual(
    result.issues.map((issue) => [issue.code, [...issue.taskIds]]),
    [
      ['scope_overlap', ['A1', 'Z1']],
      ['scope_overlap', ['B1', 'C1']],
    ],
 )
})
