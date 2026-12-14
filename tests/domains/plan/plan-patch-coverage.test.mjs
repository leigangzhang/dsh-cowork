/**
 * plan-patch 行覆盖：问题排序的完整列表比较、契约数组的深比较、merge 的未知任务与重复 id。
 * 规则见 src/domains/plan/plan-patch.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { planPatch } = await import('../../../src/domains/plan/index.ts')

const { contract, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

function draft(taskId, featureId, scope = [], risk = 'low') {
  const { policiesRev: _policiesRev, ...rest } = contract({ inScope: scope, risk })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: rest }
}

function fd(featureId       )               {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}

function basePlan(overrides                = {})       {
  return plan({ rev: 1, status: 'active', autonomy: 'auto', ...overrides })
}

function input(overrides                      = {})             {
  return {
    plan: basePlan(),
    features: [],
    tasks: [],
    assignments: [],
    takenIds: new Set(),
    replans: 0,
    ...overrides,
  }
}

function patch(ops                   ) {
  return { planId: 'P1', baseRev: 1, reason: '测试补丁', ops }
}

test('planPatch：add 的写集合重叠告警按 taskIds 完整列表排序，且只保留涉及新任务的告警', () => {
  const features                     = [feature('B'), feature('C')]
  const tasks                  = [
    task('B1', 'B', { scope: ['src/'] }),
    task('C1', 'C', { scope: ['src/'] }),
  ]
  const outcome = planPatch(
    input({ features, tasks }),
    patch([{ op: 'add', features: [fd('A')], tasks: [draft('A9', 'A', ['src/'])] }]),
    { pathExists: () => true },
 )

  assert.equal(outcome.result?.needsApproval, false)
  assert.deepEqual(
    outcome.issues.map((issue) => [issue.code, [...issue.taskIds]]),
    [
      ['scope_overlap', ['A9', 'B1']],
      ['scope_overlap', ['A9', 'C1']],
    ],
 )
})

test('planPatch：updateContract 用深比较判断 acceptance 数组是否变化', () => {
  const outcome = planPatch(
    input({
      features: [feature('F')],
      tasks: [task('T1', 'F', { contract: { acceptance: ['旧验收'] } })],
    }),
    patch([{ op: 'updateContract', taskId: 'T1', contract: { acceptance: ['新验收'] } }]),
    { pathExists: () => true },
 )

  assert.deepEqual(outcome.issues, [])
  assert.deepEqual(outcome.result?.tasks.map((item) => item.contract.acceptance), [['新验收']])
})

test('planPatch：merge 的目标任务不存在时逐条报 unknown_task 并拒绝整份补丁', () => {
  const outcome = planPatch(
    input({ features: [feature('F')], tasks: [task('T1', 'F')] }),
    patch([{ op: 'merge', taskIds: ['T1', 'NOPE'], into: draft('M1', 'F') }]),
    { pathExists: () => true },
 )

  assert.equal(outcome.result, null)
  assert.deepEqual(
    outcome.issues.map((issue) => [issue.code, [...issue.taskIds]]),
    [['unknown_task', ['NOPE']]],
 )
})

test('planPatch：merge 的 into id 与已有任务重复时只报 duplicate_id，不取消原任务', () => {
  const outcome = planPatch(
    input({ features: [feature('F')], tasks: [task('T1', 'F')] }),
    patch([{ op: 'merge', taskIds: ['T1'], into: draft('T1', 'F') }]),
    { pathExists: () => true },
 )

  assert.equal(outcome.result, null)
  assert.deepEqual(
    outcome.issues.map((issue) => [issue.code, [...issue.taskIds]]),
    [['duplicate_id', ['T1']]],
 )
})

test('planPatch：两个重复 Feature id 的告警 taskIds 都为空时保持稳定顺序', () => {
  const outcome = planPatch(
    input({ features: [feature('F')] }),
    patch([{ op: 'add', features: [fd('F'), fd('F')], tasks: [] }]),
    { pathExists: () => true },
 )

  assert.equal(outcome.result, null)
  assert.deepEqual(
    outcome.issues.map((issue) => [issue.code, [...issue.taskIds]]),
    [['duplicate_id', []], ['duplicate_id', []]],
 )
})

test('planPatch：updateContract 给同内容的 acceptance 新数组时不算内容变化', () => {
  const outcome = planPatch(
    input({
      features: [feature('F')],
      tasks: [task('T1', 'F', { contract: { acceptance: ['同一验收'] } })],
    }),
    patch([{ op: 'updateContract', taskId: 'T1', contract: { acceptance: ['同一验收'] } }]),
    { pathExists: () => true },
 )

  assert.deepEqual(outcome.issues, [])
  assert.deepEqual(outcome.result?.tasks, [])
})
