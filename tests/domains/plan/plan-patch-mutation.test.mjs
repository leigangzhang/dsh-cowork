/**
 * plan-patch 变异补齐：同类问题的完整 taskIds 排序、空 taskIds 排最前、
 * reorder / reassign / updateContract 的无改动不产出结果任务、深比较看数组长度。
 * 规则见 src/domains/plan/plan-patch.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { planPatch } = await import('../../../src/domains/plan/index.ts')

const { contract, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

function fd(featureId) {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}

function td(taskId       , featureId       , inScope                    = [], acceptance                    = [])            {
  const { policiesRev: _policiesRev, ...rest } = contract({ inScope, acceptance })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: rest }
}

function input(overrides                      = {})             {
  return {
    plan: plan({ rev: 1, status: 'active', autonomy: 'auto' }),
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

test('planPatch：同首元素的多任务问题按完整 taskIds 排序', () => {
  const outcome = planPatch(
    input(),
    patch([{
      op: 'add',
      features: [fd('FA'), fd('FB'), fd('FC')],
      tasks: [td('TA', 'FA', ['src/']), td('TC', 'FC', ['src/']), td('TB', 'FB', ['src/'])],
    }]),
    { pathExists: () => true },
 )
  assert.deepEqual(
    outcome.issues.filter((issue) => issue.code === 'scope_overlap').map((issue) => [...issue.taskIds]),
    [['TA', 'TB'], ['TA', 'TC'], ['TB', 'TC']],
 )
})

test('planPatch：同一类问题里空 taskIds 排最前', () => {
  const outcome = planPatch(
    input({
      features: [feature('F1')],
      tasks: [task('T2', 'F1')],
      takenIds: new Set(['FX']),
    }),
    patch([
      { op: 'add', tasks: [td('T2', 'F1')] },
      { op: 'add', features: [fd('FX')], tasks: [] },
    ]),
    { pathExists: () => true },
 )
  assert.deepEqual(
    outcome.issues.filter((issue) => issue.code === 'duplicate_id').map((issue) => [...issue.taskIds]),
    [[], ['T2']],
 )
})

const UNCHANGED                  = [task('T3', 'F1', { status: 'pending', dependsOn: [], readySince: null })]

test('planPatch：reorder 成同样的依赖不产出结果任务', () => {
  const outcome = planPatch(
    input({ features: [feature('F1')], tasks: UNCHANGED }),
    patch([{ op: 'reorder', taskId: 'T3', dependsOn: [] }]),
    { pathExists: () => true },
 )
  assert.deepEqual(outcome.issues, [])
  assert.deepEqual(outcome.result?.tasks, [])
})

test('planPatch：reassign 到同一 Feature 不产出结果任务', () => {
  const outcome = planPatch(
    input({ features: [feature('F1')], tasks: UNCHANGED }),
    patch([{ op: 'reassign', taskId: 'T3', featureId: 'F1' }]),
    { pathExists: () => true },
 )
  assert.deepEqual(outcome.issues, [])
  assert.deepEqual(outcome.result?.tasks, [])
})

test('planPatch：updateContract 内容相同不产出结果任务', () => {
  const current = task('T3', 'F1', { status: 'pending', readySince: null, contract: { acceptance: ['a'] } })
  const outcome = planPatch(
    input({ features: [feature('F1')], tasks: [current] }),
    patch([{ op: 'updateContract', taskId: 'T3', contract: { acceptance: ['a'] } }]),
    { pathExists: () => true },
 )
  assert.deepEqual(outcome.issues, [])
  assert.deepEqual(outcome.result?.tasks, [])
})

test('planPatch：updateContract 的对象字段多一个键算内容变化', () => {
  const current = task('T3', 'F1', { status: 'pending', readySince: null })
  const estimate = { ...current.contract.estimate, extra: 1 }
  const outcome = planPatch(
    input({ features: [feature('F1')], tasks: [current] }),
    patch([{ op: 'updateContract', taskId: 'T3', contract: { estimate } }]),
    { pathExists: () => true },
 )
  assert.deepEqual(outcome.issues, [])
  assert.equal(outcome.result?.tasks.length, 1)
})

test('planPatch：updateContract 的 acceptance 多一项算内容变化', () => {
  const current = task('T3', 'F1', { status: 'pending', readySince: null, contract: { acceptance: ['a'] } })
  const outcome = planPatch(
    input({ features: [feature('F1')], tasks: [current] }),
    patch([{ op: 'updateContract', taskId: 'T3', contract: { acceptance: ['a', 'b'] } }]),
    { pathExists: () => true },
 )
  assert.deepEqual(outcome.issues, [])
  assert.deepEqual(outcome.result?.tasks.map((item) => item.contract.acceptance), [['a', 'b']])
})
