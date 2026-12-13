/**
 * cowork_plan 的注入服务缺失路径：决策动作没有 decisions 时返回「还不支持」，不抛错。
 * 服务实现（决策记录）属于 L5 的 document 域，L4 只固定工具的降级返回。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { handleCoworkPlan } = await import('../../../src/domains/plan/index.ts')

const CALLER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }

function storeWithoutPlans() {
  return {
    snapshot: async () => ({ plans: new Map(), features: new Map(), tasks: new Map(), assignments: new Map(), inbox: new Map(), proposals: new Map(), suspensions: [], projectRunParams: {} }),
    importPlan: async () => {
      throw new Error('unused')
    },
    setPlanStatus: async () => {
      throw new Error('unused')
    },
  }
}

test('cowork_plan：没有 decisions 服务时决策动作返回 ok=false 与还不支持', async () => {
  const proposed = await handleCoworkPlan(
    storeWithoutPlans(),
    CALLER,
    { action: 'decision_propose', title: '选方案', class: 'architecture', body: '正文' },
  )
  assert.deepEqual(
    { ok: proposed.ok, summary: proposed.summary },
    { ok: false, summary: '还不支持 decision_propose' },
  )

  const resolved = await handleCoworkPlan(
    storeWithoutPlans(),
    CALLER,
    { action: 'decision_resolve', decisionId: 'D1', status: 'implemented', body: '正文' },
  )
  assert.deepEqual(
    { ok: resolved.ok, summary: resolved.summary },
    { ok: false, summary: '还不支持 decision_resolve' },
  )
})
