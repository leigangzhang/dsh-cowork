/**
 * plan-submit 行覆盖：submitPatch 抛出的非 unknown_plan 错误必须原样向上抛，不能吞掉。
 * 规则见 src/domains/plan/plan-submit.ts 文件头第六节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { handlePlanSubmit, PlanCommandError } = await import('../../../src/domains/plan/index.ts')

const CALLER = { role: 'subagent', sessionId: 'S-planner', delegationDepth: 1, topicId: null }

test('handlePlanSubmit：补丁命令抛出非 unknown_plan 错误时原样上抛', async () => {
  const commands = {
    submitPatch: async () => {
      throw new PlanCommandError('illegal_status', '计划已经结束')
    },
    resolveProposal: async () => {
      throw new Error('unused')
    },
  }
  const params = {
    kind: 'patch',
    patch: { planId: 'P1', baseRev: 1, reason: '调整', ops: [] },
  }

  await assert.rejects(
    handlePlanSubmit(CALLER, params, commands),
    (error) => error instanceof PlanCommandError && error.code === 'illegal_status',
 )
})
