/**
 * plan-submit 变异补齐：摘要的 600 字符截断与等长边界、整份计划提交的 rev / issues。
 * 规则见 src/domains/plan/plan-submit.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPatchCommands, handlePlanSubmit } = await import('../../../src/domains/plan/index.ts')

const PLANNER = { role: 'subagent', sessionId: 's-master', delegationDepth: 1, topicId: null }
const START = '2026-12-05T06:00:00.000Z'

function rejectedCommands(messageLength) {
  const message = 'x'.repeat(messageLength)
  const issue = { severity: 'error', code: 'unknown_task', message, taskIds: [] }
  return {
    async submitPatch() {
      return { status: 'rejected', rev: null, proposalId: null, issues: [issue] }
    },
    async resolveProposal() {
      return { status: 'rejected', rev: null, issues: [] }
    },
  }
}

async function submitPatchWith(messageLength) {
  return handlePlanSubmit(
    PLANNER,
    { kind: 'patch', patch: { planId: 'P1', baseRev: 1, reason: '', ops: [] } },
    rejectedCommands(messageLength),
 )
}

test('plan-submit：摘要超过 600 字符截到 599 + 省略号', async () => {
  const result = await submitPatchWith(700)
  assert.equal(result.summary.length, 600)
  assert.equal(result.summary.endsWith('…'), true)
})

test('plan-submit：摘要正好 600 字符时不截断', async () => {
  const prefix = '补丁未通过：1 个错误\n- '
  const result = await submitPatchWith(600 - prefix.length)
  assert.equal(result.summary.length, 600)
  assert.equal(result.summary.endsWith('x'), true)
})

test('plan-submit：整份计划 started 时带 rev 与 issues', async () => {
  const ports = createMemoryPorts(START)
  const issue = { severity: 'warning', code: 'high_risk_gate', message: 'w', taskIds: [] }
  const result = await handlePlanSubmit(
    PLANNER,
    { kind: 'plan', planId: 'P1', draft: { goal: 'x', features: [], tasks: [] } },
    createPatchCommands({ projectId: 'proj', ports, pathExists: () => true, newProposalId: () => 'PP1', newInboxItemId: () => 'I1' }),
    {
      async submitPlan() {
        return { status: 'started', rev: 5, issues: [issue] }
      },
      async propose() {
        return { ok: true, planId: 'P1', summary: '', plannerBrief: null }
      },
    },
 )
  assert.deepEqual(result, {
    ok: true,
    planId: 'P1',
    rev: 5,
    issues: [issue],
    summary: '计划 P1 已自动批准并开始调度',
  })
})
