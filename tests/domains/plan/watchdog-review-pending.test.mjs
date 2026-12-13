/**
 * 看门狗：评审挂起与评审会话中止的终止路径（J-WATCH，KI-74 / KI-75 的宿主侧入口）。
 *
 * 任务进入 in_review / reported / merge_ready 后，看门狗不再按停滞或超时计时（评审与合并
 * 路径负责终止）；但评审会话已经不存在或已归档时，租约必须回收，不能永远停在
 * in_review。规则正文见 src/domains/plan/watchdog.ts 的文件头第二步。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { evaluateLeases } = await import('../../../src/domains/plan/index.ts')
const { NOW, assignment, plan, session, task } = await import('../../fixtures/plan-builders.mjs')

const at = (hhmm) => `2026-12-05T${hhmm}:00.000Z`

function input(overrides = {}) {
  return {
    now: NOW,
    plans: [plan()],
    tasks: [task('T1', 'A', { status: 'in_review' })],
    assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at('05:50') })],
    sessions: [session('S1')],
    handledKeys: [],
    openQueries: [],
    injections: [],
    suspensions: [],
    ...overrides,
  }
}

test('看门狗：in_review 任务在评审会话仍在时不计停滞与超时', () => {
  const findings = evaluateLeases(input({
    sessions: [session('S1', { running: true, lastEventAt: at('05:40') })],
  }))
  assert.deepEqual(findings, [])
})

test('看门狗：in_review 任务的评审会话被中止归档时仍 reclaim，评审挂起不越过租约回收', () => {
  const findings = evaluateLeases(input({ sessions: [session('S1', { archived: true })] }))
  assert.equal(findings.length, 1)
  assert.deepEqual(findings.map((finding) => [finding.kind, finding.action]), [['lost_session', 'reclaim']])
})

test('看门狗：reported 与 merge_ready 同样不计时，交给评审与合并路径终止', () => {
  for (const status of ['reported', 'merge_ready']) {
    const findings = evaluateLeases(input({
      tasks: [task('T1', 'A', { status })],
      sessions: [session('S1', { running: true, lastEventAt: at('05:00') })],
    }))
    assert.deepEqual(findings, [], `${status} 不应产生看门狗信号`)
  }
})
