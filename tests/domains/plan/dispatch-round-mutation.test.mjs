/** dispatch-round 变异补齐：同轮占用只标记被路由到的那个主题，不误伤其他空闲主题。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { planDispatchRound } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { NOW, feature, plan, runtime, task, topic } = await import('../../fixtures/plan-builders.mjs')

function input(overrides = {}) {
  let n = 0
  return {
    projectId: 'proj',
    now: NOW,
    params: {
      maxActiveTopics: 3,
      blackoutWindows: [],
      utcOffsetMinutes: 480,
      deadlines: DEFAULT_RUN_PARAMS.deadlines,
      rotation: DEFAULT_RUN_PARAMS.rotation,
      safetyMarginTokens: 20_000,
    },
    plans: [plan()],
    features: [],
    tasks: [],
    assignments: [],
    topics: [],
    runtime: [],
    candidates: {},
    newAssignmentId: () => `A${++n}`,
    ...overrides,
  }
}

test('planDispatchRound：同轮标记 X 忙时，Y 仍保持空闲并被 reuse', () => {
  const round = planDispatchRound(input({
    features: [feature('F1'), feature('F2')],
    tasks: [task('T1', 'F1'), task('T2', 'F2')],
    topics: [topic('X'), topic('Y')],
    runtime: [runtime('X'), runtime('Y')],
    candidates: {
      T1: [{ topicId: 'X', score: 6 }],
      T2: [{ topicId: 'Y', score: 6 }],
    },
  }))

  assert.deepEqual(
    round.dispatches.map((dispatch) => [dispatch.taskId, dispatch.route.kind, dispatch.route.reason]),
    [
      ['T1', 'reuse', 'profile_match'],
      ['T2', 'reuse', 'profile_match'],
    ],
 )
})
