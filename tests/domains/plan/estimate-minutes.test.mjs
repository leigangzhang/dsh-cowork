/**
 * 分钟估时（P8，1.8.0）：taskEstimateMinutes、甘特条长、观测的 estimateMinutes、派发时限。规则见 src/domains/plan/plan-observe.ts。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { ganttLayout, observePlan, taskEstimateMinutes } = await import('../../../src/domains/plan/index.ts')
const { NOW, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

test('taskEstimateMinutes：有 minutes 用它，否则按规模', () => {
  assert.equal(taskEstimateMinutes({ size: 'M', tokens: 1 }), 90)
  assert.equal(taskEstimateMinutes({ size: 'M', tokens: 1, minutes: 45 }), 45)
  assert.equal(taskEstimateMinutes({ size: 'S', tokens: 1 }), 30)
})

test('甘特估位与观测用分钟估时', () => {
  const tasks = [task('T6', 'A', { status: 'pending', contract: { estimate: { size: 'L', tokens: 1, minutes: 50 } } })]
  const layout = ganttLayout({ now: NOW, features: [feature('A')], tasks, assignments: [] })
  assert.deepEqual(layout.rows[0]?.bar, { kind: 'estimated', start: NOW, end: new Date(Date.parse(NOW) + 50 * 60_000).toISOString() })
  const obs = observePlan({ now: NOW, plan: plan(), features: [feature('A')], tasks, assignments: [], suspensions: [] })
  assert.equal(obs.tasks[0]?.estimateMinutes, 50)
})
