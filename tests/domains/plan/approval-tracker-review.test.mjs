/**
 * approval-tracker 等价复核（T-0074）：pendingApprovalSince 在挂起时间相等时的取值。
 * 规则见 src/domains/plan/approval-tracker.ts 文件头：该会话挂起请求里最早的 at。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_APPROVALS, foldApprovalSignal, pendingApprovalSince } = await import('../../../src/domains/plan/index.ts')

const FIRST = '2026-12-10T10:10:00Z'
const SAME_INSTANT = '2026-12-10T10:10:00.000Z'

function asked(requestId, at) {
  return { kind: 'asked', sessionId: 'S1', requestId, at }
}

test('pendingApprovalSince：两个请求表示同一瞬间时取先挂起的那条 at', () => {
  let state = foldApprovalSignal(EMPTY_APPROVALS, asked('R1', FIRST))
  state = foldApprovalSignal(state, asked('R2', SAME_INSTANT))
  assert.equal(pendingApprovalSince(state, 'S1'), FIRST)
})
