/**
 * replan 变异补充：replan 不传 taskIds 时按空列表处理。
 * 规则见 src/domains/plan/replan.ts 文件头第二节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore, replanAction } = await import('../../../src/domains/plan/index.ts')
const { feature, plan, task } = await import('../../fixtures/plan-builders.mjs')

const AT = '2026-12-05T06:00:00.000Z'

test('replanAction：taskIds 缺省时简报的相关任务为「无」', async () => {
  const ports = createMemoryPorts(AT)
  await ports.events.append([
    {
      at: AT,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ status: 'active', rev: 2, goal: '拆 T1' }),
        features: [feature('A')],
        tasks: [task('T1', 'A', { status: 'pending', readySince: null })],
      },
    },
  ])
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })

  const result = await replanAction(store, { action: 'replan', planId: 'P1', reason: '拆 T1' })

  assert.equal(result.ok, true)
  assert.match(result.plannerBrief ?? '', /^相关任务：无$/m)
})
