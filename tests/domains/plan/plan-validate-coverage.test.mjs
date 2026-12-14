/**
 * plan-validate 行覆盖：同类问题的次级排序键（taskIds 第二个及以后）与空 taskIds 的平局。
 * 规则见 src/domains/plan/plan-validate.ts 文件头；这里只补 tests/rules 没覆盖到的排序分支。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { validatePlanDraft } = await import('../../../src/domains/plan/index.ts')

const { contract } = await import('../../fixtures/plan-builders.mjs')

function fd(featureId) {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}

function td(taskId       , featureId       )            {
  const { policiesRev: _policiesRev, ...rest } = contract({ inScope: ['src/'] })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: rest }
}

test('validatePlanDraft：同类问题 taskIds 首元素相同时按后续元素排序；空 taskIds 的平局按长度返回 0', () => {
  const draft            = {
    goal: '排序',
    features: [fd('F1'), fd('F1'), fd('F2'), fd('F2'), fd('F3')],
    // A、B、C 分属不同 Feature，写集合相同：两两相交，A 同时与 B、C 相交。
    tasks: [td('A', 'F1'), td('B', 'F2'), td('C', 'F3')],
  }

  const issues = validatePlanDraft(draft, { pathExists: () => true })
  assert.deepEqual(
    issues.map((issue) => [issue.code, [...issue.taskIds]]),
    [
      ['duplicate_id', []],
      ['duplicate_id', []],
      ['scope_overlap', ['A', 'B']],
      ['scope_overlap', ['A', 'C']],
      ['scope_overlap', ['B', 'C']],
    ],
 )
})
