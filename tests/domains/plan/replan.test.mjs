/**
 * 动态重规划（P5）：简报、cowork_plan replan、补丁通知。规则正文见 src/domains/plan/replan.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore, handleCoworkPlan, patchNotices, replanBrief } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('replan')
const START = '2026-12-05T06:00:00.000Z'
const MASTER = { role: 'master', sessionId: 's-master', delegationDepth: 0, topicId: null }

const FEATURES = [
  feature('A', { title: '收件箱', ownedScope: ['web/src/panel/inbox.tsx'] }),
  feature('B', { title: '推送', dependsOn: ['A'], ownedScope: [] }),
]
const TASKS = [
  task('T1', 'A', { status: 'running', title: '统一来源' }),
  task('T2', 'A', { status: 'pending', readySince: null, dependsOn: ['T1'], title: '截图基线' }),
  task('T3', 'B', { status: 'cancelled', title: '旧方案' }),
  task('T4', 'B', { status: 'ready', dependsOn: ['T1', 'T2'], title: '推送' }),
]

test('replan：简报格式', opts, () => {
  const brief = replanBrief(
    { plan: plan({ rev: 3, goal: '收件箱与推送' }), features: FEATURES, tasks: TASKS },
    { reason: '  T1 发现要拆分  ', taskIds: ['T1', 'T2'] },
 )
  assert.equal(
    brief,
    [
      '【重规划】计划 P1 rev 3：收件箱与推送',
      '原因：T1 发现要拆分',
      '相关任务：T1、T2',
      'Feature：',
      '- A｜收件箱｜依赖 无｜范围 web/src/panel/inbox.tsx',
      '- B｜推送｜依赖 A｜范围 无',
      '任务：',
      '- T1｜A｜running｜依赖 无｜统一来源',
      '- T2｜A｜pending｜依赖 T1｜截图基线',
      '- T4｜B｜ready｜依赖 T1、T2｜推送',
      '已取消（id 不能再用）：T3',
      '可改：pending、ready、replanning 的任务；其他未结束的任务只能 cancel。',
      "只提交增量：cowork_plan_submit { kind: 'patch', patch: { planId: 'P1', baseRev: 3, reason, ops } }",
    ].join('\n'),
 )
})

test('replan：没有原因、没有相关任务、没有已取消任务', opts, () => {
  const brief = replanBrief(
    { plan: plan(), features: [feature('A')], tasks: [task('T1', 'A')] },
    { reason: ' ', taskIds: [] },
 )
  const lines = brief.split('\n')
  assert.equal(lines[1], '原因：未说明')
  assert.equal(lines[2], '相关任务：无')
  assert.equal(lines.some((line) => line.startsWith('已取消')), false)
})

async function storeWithPlan(status) {
  const ports = createMemoryPorts(START)
  await ports.events.append([
    {
      at: START,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: { plan: plan({ status, rev: 2, goal: '收件箱与推送' }), features: FEATURES, tasks: TASKS },
    },
  ])
  return createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P9' })
}

test('replan：cowork_plan replan 返回简报，不改计划', opts, async () => {
  const store = await storeWithPlan('active')
  const before = await store.snapshot()
  const result = await handleCoworkPlan(store, MASTER, { action: 'replan', planId: 'P1', reason: '拆分 T1', taskIds: ['T1'] })
  assert.equal(result.ok, true)
  assert.equal(result.planId, 'P1')
  assert.equal(result.rev, 2)
  assert.equal(result.status, 'active')
  assert.deepEqual(result.issues, [])
  assert.equal(result.summary, '已准备重规划：P1 rev 2。派生 planner 子代理并把 plannerBrief 交给它。')
  assert.equal(
    result.plannerBrief,
    replanBrief({ plan: before.plans.get('P1'), features: FEATURES, tasks: TASKS }, { reason: '拆分 T1', taskIds: ['T1'] }),
 )
  assert.equal((await store.snapshot()).seq, before.seq)
})

test('replan：计划不存在、已结束、任务不在计划里', opts, async () => {
  const store = await storeWithPlan('active')
  const missing = await handleCoworkPlan(store, MASTER, { action: 'replan', planId: 'P7', reason: '' })
  assert.deepEqual(missing, { ok: false, planId: null, rev: null, status: null, summary: '计划不存在：P7', issues: [] })
  const unknown = await handleCoworkPlan(store, MASTER, { action: 'replan', planId: 'P1', reason: '', taskIds: ['T9', 'T1', 'T8'] })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.rev, 2)
  assert.equal(unknown.summary, '任务不在计划里：T9、T8')
  const closed = await handleCoworkPlan(await storeWithPlan('done'), MASTER, { action: 'replan', planId: 'P1', reason: '' })
  assert.equal(closed.ok, false)
  assert.equal(closed.status, 'done')
  assert.equal(closed.summary, '计划已结束：done')
})

test('replan：子代理不能调 cowork_plan replan', opts, async () => {
  const store = await storeWithPlan('active')
  const result = await handleCoworkPlan(store, { ...MASTER, role: 'subagent', delegationDepth: 1 }, { action: 'replan', planId: 'P1', reason: '' })
  assert.equal(result.ok, false)
  assert.equal(result.summary, '无权调用 cowork_plan')
})

test('replan：补丁应用后给被取消任务的会话投一句话', opts, () => {
  const patch = { planId: 'P1', baseRev: 3, reason: '方向变了\n细节', ops: [] }
  const notices = patchNotices(
    patch,
    4,
    { releases: [{ assignmentId: 'X1', reason: 'cancelled' }, { assignmentId: 'X2', reason: 'cancelled' }] },
    [assignment('X2', 'T2', { sessionId: null }), assignment('X1', 'T1', { sessionId: 's-1' })],
 )
  assert.deepEqual(notices, [
    { taskId: 'T1', sessionId: 's-1', mode: 'steer', text: '【取消】T1：计划补丁 rev 4 取消了这个任务（方向变了），请停止相关工作，不用再上报。' },
  ])
})
