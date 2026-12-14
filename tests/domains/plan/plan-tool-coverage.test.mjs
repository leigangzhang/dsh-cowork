/**
 * plan-tool 行覆盖：状态列表的 createdAt 平局按 planId 排序、决策结果的两条分支、
 * 以及越界 action 落到 unknownAction。
 * 规则见 src/domains/plan/plan-tool.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, handleCoworkPlan } = await import('../../../src/domains/plan/index.ts')

const { plan } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'
const CALLER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }

function storeWithPlans(plans) {
  return {
    snapshot: async () => ({
      ...EMPTY_PROJECTION,
      plans: new Map(plans.map((item) => [item.planId, item])),
    }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

test('cowork_plan status：createdAt 相同时按 planId 升序', async () => {
  const store = storeWithPlans([
    plan({ planId: 'P2', createdAt: NOW }),
    plan({ planId: 'P1', createdAt: NOW }),
  ])

  const result = await handleCoworkPlan(store, CALLER, { action: 'status' })

  assert.equal(result.ok, true)
  assert.deepEqual(result.snapshot?.map((line) => line.planId), ['P1', 'P2'])
})

test('cowork_plan decision：有记录 id 时带 decision，没有时只回摘要', async () => {
  const calls = []
  const decisions = {
    propose: async () => {
      calls.push('propose')
      return { ok: true, decisionId: 'D1', path: 'docs/decisions/D1.md', summary: '已记录' }
    },
    resolve: async () => {
      calls.push('resolve')
      return { ok: true, decisionId: null, path: null, summary: '已解决' }
    },
  }
  const store = storeWithPlans([])

  const proposed = await handleCoworkPlan(
    store,
    CALLER,
    { action: 'decision_propose', title: '选方案', class: 'architecture', body: '正文' },
    { decisions },
 )
  assert.deepEqual(proposed.decision, { decisionId: 'D1', path: 'docs/decisions/D1.md' })
  assert.equal(proposed.summary, '已记录')

  const resolved = await handleCoworkPlan(
    store,
    CALLER,
    { action: 'decision_resolve', decisionId: 'D1', status: 'implemented', body: '正文' },
    { decisions },
 )
  assert.equal(resolved.decision, undefined)
  assert.equal(resolved.summary, '已解决')
  assert.deepEqual(calls, ['propose', 'resolve'])
})

test('cowork_plan：越界的 action 抛未处理错误', async () => {
  const store = storeWithPlans([])
  const params = { action: 'bogus' }

  await assert.rejects(
    handleCoworkPlan(store, CALLER, params),
    /未处理的 cowork_plan action：bogus/,
 )
})
