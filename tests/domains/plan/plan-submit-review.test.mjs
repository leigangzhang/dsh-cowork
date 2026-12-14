/**
 * T-0075 等价复核：handlePlanSubmit 对命令返回值的空值摘要回退。
 * 规则见 src/domains/plan/plan-submit.ts 文件头第六节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { handlePlanSubmit } = await import('../../../src/domains/plan/index.ts')

const CALLER = { role: 'subagent', sessionId: 'S-planner', delegationDepth: 1, topicId: null }
const PARAMS = {
  kind: 'patch',
  patch: { planId: 'P1', baseRev: 1, reason: '调整', ops: [] },
}

function commands(result) {
  return {
    submitPatch: async () => result,
    resolveProposal: async () => ({ status: 'applied', rev: 1, issues: [] }),
  }
}

test('handlePlanSubmit：applied 但 rev 为 null 时摘要回退为空串而不是 null', async () => {
  const result = await handlePlanSubmit(
    CALLER,
    PARAMS,
    commands({ status: 'applied', rev: null, proposalId: null, issues: [] }),
 )
  assert.equal(result.ok, true)
  assert.equal(result.summary, '补丁已应用：rev ')
})

test('handlePlanSubmit：proposed 但 proposalId 为 null 时摘要回退为空串而不是 null', async () => {
  const result = await handlePlanSubmit(
    CALLER,
    PARAMS,
    commands({ status: 'proposed', rev: 2, proposalId: null, issues: [] }),
 )
  assert.equal(result.ok, true)
  assert.equal(result.summary, '补丁待批准（），已进收件箱')
})
