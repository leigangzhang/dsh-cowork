/**
 * watchdog 变异补充：silent_idle 的前置条件、进展时间回退、丢失会话的证据、
 * startedAt 为空时不报 overrun、计划找不到时跳过 policies。
 * 规则见 src/domains/plan/watchdog.ts 文件头第二节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { evaluateLeases } = await import('../../../src/domains/plan/index.ts')
const { assignment, plan, session, task } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'

function input(overrides) {
  return {
    now: NOW,
    plans: [plan()],
    tasks: [task('T1', 'A', { status: 'running' })],
    assignments: [assignment('X1', 'T1', { sessionId: 'S1' })],
    sessions: [session('S1')],
    openQueries: [],
    injections: [],
    handledKeys: [],
    suspensions: [],
    ...overrides,
  }
}

test('watchdog：dispatched 未到期时不因旧 lastEventAt 报 silent_idle', () => {
  const findings = evaluateLeases(input({
    assignments: [assignment('X1', 'T1', {
      sessionId: 'S1',
      state: 'dispatched',
      dispatchedAt: '2026-12-05T05:59:00.000Z',
      startedAt: null,
      lastProgressAt: null,
    })],
    sessions: [session('S1', { running: false, lastEventAt: '2026-12-05T05:50:00.000Z' })],
  }))

  assert.deepEqual(findings, [])
})

test('watchdog：会话在跑时不报 silent_idle，报 stalled', () => {
  const findings = evaluateLeases(input({
    assignments: [assignment('X1', 'T1', {
      sessionId: 'S1',
      lastProgressAt: '2026-12-05T05:30:00.000Z',
    })],
    sessions: [session('S1', { running: true, lastEventAt: '2026-12-05T05:40:00.000Z' })],
  }))

  assert.deepEqual(findings.map((finding) => [finding.kind, finding.key]), [['stalled', 'stalled:X1']])
})

test('watchdog：进展时间等于空闲起点时不算「空闲后没上报」', () => {
  const findings = evaluateLeases(input({
    assignments: [assignment('X1', 'T1', {
      sessionId: 'S1',
      lastProgressAt: '2026-12-05T05:50:00.000Z',
    })],
    sessions: [session('S1', { running: false, lastEventAt: '2026-12-05T05:50:00.000Z' })],
  }))

  assert.deepEqual(findings, [])
})

test('watchdog：lastProgressAt 为空时心跳回退到 startedAt', () => {
  const findings = evaluateLeases(input({
    assignments: [assignment('X1', 'T1', {
      sessionId: 'S1',
      lastProgressAt: null,
      startedAt: '2026-12-05T05:40:00.000Z',
      dispatchedAt: '2026-12-05T05:50:00.000Z',
    })],
    sessions: [session('S1', { running: true })],
  }))

  assert.deepEqual(findings.map((finding) => [finding.kind, finding.key]), [['stalled', 'stalled:X1']])
})

test('watchdog：lastProgressAt 与 startedAt 都为空时心跳回退到 dispatchedAt', () => {
  const findings = evaluateLeases(input({
    assignments: [assignment('X1', 'T1', {
      sessionId: 'S1',
      lastProgressAt: null,
      startedAt: null,
      dispatchedAt: '2026-12-05T05:40:00.000Z',
    })],
    sessions: [session('S1', { running: true })],
  }))

  assert.deepEqual(findings.map((finding) => [finding.kind, finding.key]), [['stalled', 'stalled:X1']])
})

test('watchdog：sessionId 为 null 时丢失会话证据写「未绑定」', () => {
  const findings = evaluateLeases(input({
    assignments: [assignment('X1', 'T1', { sessionId: null })],
    sessions: [],
  }))

  assert.equal(findings.length, 1)
  assert.equal(findings[0]?.kind, 'lost_session')
  assert.match(findings[0]?.evidence ?? '', /（未绑定）/)
})

test('watchdog：state 是 running 但 startedAt 为空时不报 overrun', () => {
  const findings = evaluateLeases(input({
    assignments: [assignment('X1', 'T1', {
      sessionId: 'S1',
      startedAt: null,
      lastProgressAt: '2026-12-05T05:58:00.000Z',
    })],
    sessions: [session('S1', { running: true })],
  }))

  assert.deepEqual(findings, [])
})

test('watchdog：计划找不到时跳过 policies 检查，不抛错', () => {
  const findings = evaluateLeases(input({
    plans: [],
    tasks: [task('T1', 'A', { status: 'running', planId: 'P9' })],
    assignments: [assignment('X1', 'T1', {
      sessionId: 'S1',
      lastProgressAt: '2026-12-05T05:58:00.000Z',
    })],
    sessions: [session('S1', { running: true })],
  }))

  assert.deepEqual(findings, [])
})
