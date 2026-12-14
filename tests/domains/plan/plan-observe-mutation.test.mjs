/**
 * plan-observe 变异补充：多段互不重叠的睡眠只扣一次、嵌套睡眠取并集、
 * 已完成计划取最晚的 finishedAt、没有任何 finishedAt 时截到 now。
 * 规则见 src/domains/plan/plan-observe.ts 文件头第一节、第五节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { activeMinutes, observePlan } = await import('../../../src/domains/plan/index.ts')
const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const at = (hhmm) => `2026-12-05T${hhmm}:00.000Z`

test('activeMinutes：两段不相邻的睡眠都扣掉', () => {
  assert.equal(
    activeMinutes(at('00:00'), at('01:00'), [
      { from: at('00:10'), to: at('00:20') },
      { from: at('00:40'), to: at('00:50') },
    ]),
    40,
 )
})

test('activeMinutes：嵌套的睡眠按并集只扣一次', () => {
  assert.equal(
    activeMinutes(at('00:00'), at('01:00'), [
      { from: at('00:00'), to: at('00:40') },
      { from: at('00:10'), to: at('00:20') },
    ]),
    20,
 )
})

test('observePlan：已完成计划取最后完成的那条 finishedAt', () => {
  const obs = observePlan({
    now: at('06:00'),
    plan: plan({ status: 'done' }),
    features: [feature('A')],
    tasks: [
      task('T1', 'A', { status: 'done' }),
      task('T2', 'A', { status: 'done' }),
    ],
    assignments: [
      assignment('A1', 'T1', { dispatchedAt: at('05:00'), reservedAt: at('05:00'), releasedAt: at('05:40') }),
      assignment('A2', 'T2', { dispatchedAt: at('05:20'), reservedAt: at('05:20'), releasedAt: at('05:30') }),
    ],
    suspensions: [],
  })

  assert.equal(obs.activeMinutes, 40)
})

test('observePlan：已完成计划没有任何 finishedAt 时截到 now', () => {
  const obs = observePlan({
    now: at('06:00'),
    plan: plan({ status: 'done' }),
    features: [feature('A')],
    tasks: [task('T1', 'A', { status: 'done' })],
    assignments: [
      assignment('A1', 'T1', { dispatchedAt: at('04:00'), reservedAt: at('04:00'), releasedAt: null }),
    ],
    suspensions: [],
  })

  assert.equal(obs.activeMinutes, 120)
})
