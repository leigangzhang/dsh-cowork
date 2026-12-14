/**
 * runtime-view 等价复核（T-0074）：health.oldestApprovalSince 在时间戳相等时的取值。
 * 规则见 src/domains/plan/runtime-view.ts 文件头第三节：待批准会话 pendingApprovalSince 的最小值。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, runtimeView } = await import('../../../src/domains/plan/index.ts')
const { session } = await import('../../fixtures/plan-builders.mjs')

const FIRST = '2026-12-13T06:00:00Z'
const SAME_INSTANT = '2026-12-13T06:00:00.000Z'

test('runtimeView：两个待批准会话表示同一瞬间时，oldestApprovalSince 取先出现的那条', () => {
  const view = runtimeView({
    now: '2026-12-13T07:00:00.000Z',
    projection: EMPTY_PROJECTION,
    topics: [],
    sessions: [
      session('S1', { pendingApprovalSince: FIRST }),
      session('S2', { pendingApprovalSince: SAME_INSTANT }),
    ],
    events: [],
  })
  assert.equal(view.health.awaitingApproval, 2)
  assert.equal(view.health.oldestApprovalSince, FIRST)
})
