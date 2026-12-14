/**
 * router 变异补齐（T-0071）：上下文用量 / 窗口未知时按「放得下」处理。
 * 规则见 src/domains/plan/router.ts 文件头 A.6 与「上下文用量为 null…按空闲、放得下处理」。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { routeTask } = await import('../../../src/domains/plan/index.ts')
const { feature, runtime, task, topic } = await import('../../fixtures/plan-builders.mjs')

const SOFT_TOKENS = 350_000

function input(overrides = {}) {
  return {
    task: task('T1', 'F1', { scope: ['src/a.ts'] }),
    feature: feature('F1', { topicId: 'tA' }),
    topics: [topic('tA')],
    runtime: [runtime('tA', overrides)],
    candidates: [],
    params: { rotation: { softTokens: SOFT_TOKENS, hardTokens: 500_000 }, safetyMarginTokens: 0 },
  }
}

test('绑定主题：contextTokens 为 null 时按放得下处理，不轮换', () => {
  const decision = routeTask(input({ contextTokens: null, contextWindow: 10 }))
  assert.deepEqual(decision, { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' })
})

test('绑定主题：contextWindow 为 null 且用量低于轮换线时按放得下处理，不轮换', () => {
  const decision = routeTask(input({ contextTokens: 100, contextWindow: null }))
  assert.deepEqual(decision, { kind: 'reuse', topicId: 'tA', sessionId: 'S-tA', reason: 'feature_affinity' })
})

test('绑定主题：上下文用量达到轮换线仍然轮换（与窗口未知无关）', () => {
  const decision = routeTask(input({ contextTokens: SOFT_TOKENS, contextWindow: null }))
  assert.deepEqual(decision, { kind: 'rotate', topicId: 'tA', fromSessionId: 'S-tA', reason: 'context_full' })
})
