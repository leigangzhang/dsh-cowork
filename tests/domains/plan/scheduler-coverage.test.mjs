/**
 * scheduler 行覆盖：同一上游有两个未完成下游时，关键路径要取较长的分支。
 * 规则见 src/domains/plan/scheduler.ts 文件头第 4 节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { scheduleRound } = await import('../../../src/domains/plan/index.ts')
const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

test('scheduleRound：同一上游的第二个下游也要计入关键路径长度', () => {
  const features = ['FZ', 'FC', 'FB', 'FD', 'FQ'].map((id) => feature(id))
  // 处理顺序：Z1 先登记短分支 C1，再 push 长分支 B1→D1；关键路径 Z1 = 3。
  // Q1→R1 的长度是 2。若第二个下游没被 push，Z1 只有 2，会被 taskId 更小的 Q1 排在前面。
  const tasks = [
    task('Z1', 'FZ'),
    task('C1', 'FC', { dependsOn: ['Z1'] }),
    task('B1', 'FB', { dependsOn: ['Z1'] }),
    task('D1', 'FD', { dependsOn: ['B1'] }),
    task('Q1', 'FQ'),
    task('R1', 'FQ', { dependsOn: ['Q1'] }),
  ]

  const decision = scheduleRound({
    now: '2026-12-05T06:00:00.000Z',
    params: DEFAULT_RUN_PARAMS,
    plans: [plan()],
    features,
    tasks,
    assignments: [],
  })

  assert.deepEqual(decision.reservations.map((reservation) => reservation.taskId), ['Z1', 'Q1'])
  assert.deepEqual(
    decision.skipped.map((item) => [item.taskId, item.reason]),
    [
      ['B1', 'deps_unmet'],
      ['C1', 'deps_unmet'],
      ['D1', 'deps_unmet'],
      ['R1', 'deps_unmet'],
    ],
 )
})
