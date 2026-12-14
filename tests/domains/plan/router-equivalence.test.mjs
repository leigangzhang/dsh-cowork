/**
 * 路由规则的单一归宿：`src/domains/plan/router.ts` 的结构化选优与
 * `src/domains/routing/routing.ts` 的「≥ ROUTE_THRESHOLD 且领先 ≥ ROUTE_MARGIN」是同一条规则。
 *
 * V0.7 L4 的取舍：lab 的 `routeTask` 原样迁入（它消费调用方已算好的候选分数，不重复打分）；
 * 本用例直接引用 routing.ts 导出的阈值与领先量，锁住两条实现的分界点与标题长度。
 * L14 把 `matchTopic` 里重复的选优判断改为调用 routing.ts 导出的同一函数，规则只留一处。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { ROUTE_MARGIN, ROUTE_THRESHOLD, TOPIC_TITLE_MAX_CHARS } = await import('../../../src/domains/routing/routing.ts')
const { routeTask } = await import('../../../src/domains/plan/index.ts')
const { feature, task, topic } = await import('../../fixtures/plan-builders.mjs')

const PARAMS = {
  rotation: { softTokens: 800_000, hardTokens: 1_000_000 },
  safetyMarginTokens: 20_000,
}

function route(candidates, overrides = {}) {
  return routeTask({
    task: task('T1', 'F1'),
    feature: feature('F1'),
    topics: overrides.topics ?? [topic('T1'), topic('T2')],
    runtime: [],
    candidates,
    params: PARAMS,
  })
}

test('路由器：分数达到阈值且没有第二名时复用，低于阈值时新建（no_match）', () => {
  assert.equal(route([{ topicId: 'T1', score: ROUTE_THRESHOLD }]).kind, 'reuse')
  assert.equal(route([{ topicId: 'T1', score: ROUTE_THRESHOLD - 1 }]).kind, 'create')
  assert.equal(route([{ topicId: 'T1', score: ROUTE_THRESHOLD - 1 }]).reason, 'no_match')
})

test('路由器：领先量达到 ROUTE_MARGIN 时复用，少一分即 ambiguous 并新建', () => {
  const clear = route([
    { topicId: 'T1', score: ROUTE_THRESHOLD + 2 },
    { topicId: 'T2', score: ROUTE_THRESHOLD + 2 - ROUTE_MARGIN },
  ])
  assert.deepEqual([clear.kind, clear.reason], ['reuse', 'profile_match'])

  const ambiguous = route([
    { topicId: 'T1', score: ROUTE_THRESHOLD + 2 },
    { topicId: 'T2', score: ROUTE_THRESHOLD + 2 - (ROUTE_MARGIN - 1) },
  ])
  assert.deepEqual([ambiguous.kind, ambiguous.reason], ['create', 'ambiguous'])
})

test('路由器：新建画像的标题按 TOPIC_TITLE_MAX_CHARS 截断，scope 用 Feature 标题', () => {
  const title = '这是一个超过二十四个码点上限的 Feature 标题用于验证截断规则'
  const decision = route([], { topics: [] })
  assert.equal(decision.kind, 'create')
  const long = routeTask({
    task: task('T1', 'F1'),
    feature: feature('F1', { title, ownedScope: ['src/a.ts'] }),
    topics: [],
    runtime: [],
    candidates: [],
    params: PARAMS,
  })
  if (long.kind !== 'create') throw new Error('expected create')
  assert.equal(long.profile.title, Array.from(title).slice(0, TOPIC_TITLE_MAX_CHARS).join(''))
  assert.equal(long.profile.scope, title)
  assert.deepEqual(long.profile.ownedPaths, ['src/a.ts'])
})
