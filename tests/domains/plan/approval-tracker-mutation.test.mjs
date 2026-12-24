/**
 * approval-tracker 变异补齐（T-0071）：最早挂起请求的选择、会话过滤、缺省 tool / command。
 * 规则见 src/domains/plan/approval-tracker.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_APPROVALS, foldApprovalSignal, pendingApproval, pendingApprovalSince } = await import('../../../src/domains/plan/index.ts')

const at = (minute) => `2026-12-10T10:${String(minute).padStart(2, '0')}:00.000Z`

const asked = (overrides                                                      = {})                 => ({
  kind: 'asked',
  sessionId: 'S1',
  requestId: 'R1',
  at: at(10),
  ...overrides,
})

test('asked 没带 tool：pendingApproval 为 null（tool 记为 null 而不是 undefined）', () => {
  const state = foldApprovalSignal(EMPTY_APPROVALS, asked({ requestId: 'R1' }))
  assert.equal(pendingApproval(state, 'S1'), null)
})

test('asked 没带 command：pendingApproval 的 command 为 null', () => {
  const state = foldApprovalSignal(EMPTY_APPROVALS, asked({ requestId: 'R1', tool: 'shell' }))
  assert.deepEqual(pendingApproval(state, 'S1'), { requestId: 'R1', tool: 'shell', command: null })
})

test('host_restarted：挂起表本来就空时原样返回状态', () => {
  assert.equal(foldApprovalSignal(EMPTY_APPROVALS, { kind: 'host_restarted', at: at(20) }), EMPTY_APPROVALS)
})

test('pendingApprovalSince：同一会话多条挂起取最早的 at（与插入顺序无关）', () => {
  let state = foldApprovalSignal(EMPTY_APPROVALS, asked({ requestId: 'R1', at: at(10) }))
  state = foldApprovalSignal(state, asked({ requestId: 'R2', at: at(30) }))
  assert.equal(pendingApprovalSince(state, 'S1'), at(10))
})

test('pendingApprovalSince：只看本会话，其他会话更早的请求不算', () => {
  let state = foldApprovalSignal(EMPTY_APPROVALS, asked({ sessionId: 'S2', requestId: 'R2', at: at(5) }))
  state = foldApprovalSignal(state, asked({ sessionId: 'S1', requestId: 'R1', at: at(10) }))
  assert.equal(pendingApprovalSince(state, 'S1'), at(10))
  assert.equal(pendingApprovalSince(state, 'S2'), at(5))
})

test('pendingApprovalSince：没有本会话的挂起请求为 null', () => {
  const state = foldApprovalSignal(EMPTY_APPROVALS, asked({ sessionId: 'S2', requestId: 'R2' }))
  assert.equal(pendingApprovalSince(state, 'S1'), null)
})

test('pendingApproval：同一会话多条挂起取最早的请求（与插入顺序无关）', () => {
  let state = foldApprovalSignal(EMPTY_APPROVALS, asked({ requestId: 'R1', at: at(10), tool: 'shell' }))
  state = foldApprovalSignal(state, asked({ requestId: 'R2', at: at(30), tool: 'write' }))
  assert.equal(pendingApproval(state, 'S1')?.requestId, 'R1')
})

test('pendingApproval：只看本会话，其他会话更早的请求不算', () => {
  let state = foldApprovalSignal(EMPTY_APPROVALS, asked({ sessionId: 'S2', requestId: 'R2', at: at(5), tool: 'write' }))
  state = foldApprovalSignal(state, asked({ sessionId: 'S1', requestId: 'R1', at: at(10), tool: 'shell' }))
  assert.equal(pendingApproval(state, 'S1')?.requestId, 'R1')
  assert.equal(pendingApproval(state, 'S2')?.requestId, 'R2')
})

test('pendingApproval：同一时刻的挂起请求按插入顺序取靠前的一条', () => {
  let state = foldApprovalSignal(EMPTY_APPROVALS, asked({ requestId: 'R1', at: at(10), tool: 'shell' }))
  state = foldApprovalSignal(state, asked({ requestId: 'R2', at: at(10), tool: 'write' }))
  assert.equal(pendingApproval(state, 'S1')?.requestId, 'R1')
})

test('pendingApproval：带 tool 的请求返回完整对象', () => {
  const state = foldApprovalSignal(EMPTY_APPROVALS, asked({ requestId: 'R1', tool: 'shell', command: 'npm run check:repo-rules' }))
  assert.deepEqual(pendingApproval(state, 'S1'), { requestId: 'R1', tool: 'shell', command: 'npm run check:repo-rules' })
})
