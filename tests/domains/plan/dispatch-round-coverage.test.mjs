/** 派发轮覆盖补齐（T-0068）：调度结果引用不存在的 Feature 时立即报错。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { planDispatchRound } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { plan, task } = await import('../../fixtures/plan-builders.mjs')

test('planDispatchRound：任务引用了不存在的 Feature → 抛出带 taskId 的错误，不分配 assignment', () => {
  let assigned = 0
  assert.throws(
    () => planDispatchRound({
      projectId: 'proj',
      now: '2026-12-05T06:00:00.000Z',
      params: {
        maxActiveTopics: 3,
        blackoutWindows: [],
        utcOffsetMinutes: 480,
        deadlines: DEFAULT_RUN_PARAMS.deadlines,
        rotation: DEFAULT_RUN_PARAMS.rotation,
        safetyMarginTokens: 20_000,
      },
      plans: [plan({ status: 'active' })],
      features: [],
      tasks: [task('T1', 'F-missing', { status: 'ready' })],
      assignments: [],
      topics: [],
      runtime: [],
      candidates: {},
      newAssignmentId: () => {
        assigned++
        return 'A1'
      },
    }),
    /调度结果引用了不存在的任务或 Feature：T1/,
 )
  assert.equal(assigned, 0)
})
