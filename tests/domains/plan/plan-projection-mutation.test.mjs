/**
 * plan-projection 变异补充：plan.run_params_changed 未带 autonomy 时保留计划当前批准模式。
 * 规则见 src/domains/plan/plan-projection.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, projectEvents } = await import('../../../src/domains/plan/index.ts')

const { plan } = await import('../../fixtures/plan-builders.mjs')

const NOW = '2026-12-05T06:00:00.000Z'

function event(seq, type, payload) {
  return { seq, at: NOW, projectId: 'proj', type, actor: 'plugin', payload }
}

test('projectEvents：plan.run_params_changed 载荷没有 autonomy 时保留计划当前值', () => {
  const base = {
    ...EMPTY_PROJECTION,
    seq: 1,
    plans: new Map([['P1', plan({ autonomy: 'auto', rev: 1 })]]),
  }

  const projection = projectEvents(base, [
    event(2, 'plan.run_params_changed', { planId: 'P1', rev: 2, runParams: { maxActiveTopics: 2 } }),
  ])

  assert.equal(projection.plans.get('P1')?.autonomy, 'auto')
  assert.equal(projection.plans.get('P1')?.rev, 2)
  assert.equal(projection.plans.get('P1')?.runParams.maxActiveTopics, 2)
})
