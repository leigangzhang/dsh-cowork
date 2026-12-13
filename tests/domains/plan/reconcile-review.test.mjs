/**
 * T-0075 等价复核：watchdogLedger 的 injections 只收 sessionId 非 null 的信号。
 * 规则见 src/domains/plan/reconcile.ts 文件头第一节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { watchdogLedger } = await import('../../../src/domains/plan/index.ts')

const { assignment } = await import('../../fixtures/plan-builders.mjs')

function signal(seq, action, sessionId) {
  return {
    seq,
    at: '2026-12-10T10:00:00.000Z',
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'stalled',
      taskId: 'T1',
      assignmentId: 'X1',
      evidence: 'e',
      key: `stalled:X1:${seq}`,
      action,
      sessionId,
      dryRun: false,
      inboxItemId: null,
    },
  }
}

test('watchdogLedger：sessionId 为 null 的 status_query / resend_policies 不进 injections', () => {
  const ledger = watchdogLedger({
    events: [signal(1, 'status_query', null), signal(2, 'resend_policies', null)],
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: null })],
    inbox: [],
    dryRun: false,
  })
  assert.deepEqual(ledger.injections, [])
})
