/**
 * T-0075 等价复核：project-memory 的补发版本只认 resend_policies 的「@」后缀，
 * 格式不对或不是补发信号时按 0 计。规则见 src/domains/document/project-memory.ts 文件头第一节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { projectMemoryView } = await import('../../../src/domains/document/index.ts')

const { assignment, plan, task } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-10T10:00:00.000Z'
const POLICY = { policyId: 'p1', text: '规则', enforcedBy: null, createdAt: NOW }

function policyChanged(seq) {
  return {
    seq,
    at: NOW,
    projectId: 'proj',
    type: 'plan.policy_changed',
    actor: 'user',
    payload: { planId: 'P1', rev: 2, policiesRev: 3, added: POLICY, removedPolicyId: null },
  }
}

function signal(seq, action, key) {
  return {
    seq,
    at: NOW,
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'stalled',
      taskId: 'T1',
      assignmentId: 'X1',
      evidence: 'e',
      key,
      action,
      sessionId: 'S1',
      dryRun: false,
      inboxItemId: null,
    },
  }
}

function delivered(events) {
  const projection = {
    plans: new Map([['P1', plan({ policies: [POLICY] })]]),
    features: new Map(),
    tasks: new Map([['T1', task('T1', 'F1')]]),
    assignments: new Map([['X1', assignment('X1', 'T1', { sessionId: 'S1', state: 'running' })]]),
    inbox: new Map(),
    suspensions: [],
    projectRunParams: {},
  }
  const view = projectMemoryView({ now: NOW, projection, events })
  const rule = view.rules.find((entry) => entry.policy.policyId === 'p1')
  assert.ok(rule !== undefined)
  return rule.delivered
}

test('projectMemoryView：补发 key 没有 @ 时按 0 计，不把整个 key 当版本号', () => {
  assert.equal(delivered([policyChanged(1), signal(2, 'resend_policies', '5')]), 0)
})

test('projectMemoryView：补发 key 以 @ 开头时 @ 前为空，版本号取 @ 后的整数', () => {
  assert.equal(delivered([policyChanged(1), signal(2, 'resend_policies', '@5')]), 1)
})

test('projectMemoryView：补发 key 后缀不是整数时按 0 计，不产生 NaN 版本', () => {
  assert.equal(delivered([signal(1, 'resend_policies', 'policies_behind:X1@oops')]), 1)
})

test('projectMemoryView：非 resend_policies 的信号不参与补发版本', () => {
  assert.equal(delivered([policyChanged(1), signal(2, 'alert', 'alert:X1@5')]), 0)
})
