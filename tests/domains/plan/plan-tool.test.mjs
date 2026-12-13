/**
 * cowork_plan 处理：用内存适配器 + 真实 PlanStore 跑。规则正文见 src/domains/plan/plan-tool.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPlanStore, handleCoworkPlan } = await import('../../../src/domains/plan/index.ts')

const { contract } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('plan-tool')
const START = '2026-12-05T06:00:00.000Z'
const MASTER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }

function setup() {
  const ports = createMemoryPorts(START)
  let n = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `plan-${++n}` })
  return { ports, store }
}

function fd(featureId       )               {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}
function td(taskId       , featureId       , extra                                                  = {})            {
  const { policiesRev: _p, ...c } = contract({ risk: extra.risk ?? 'low' })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: extra.dependsOn ?? [], contract: c }
}
const DRAFT            = {
  goal: 'R2 第五波',
  features: [fd('A'), fd('B')],
  tasks: [td('T1', 'A'), td('T2', 'A', { dependsOn: ['T1'] }), td('T3', 'B', { risk: 'high' })],
}

async function run(store          , params                 , caller             = MASTER) {
  return handleCoworkPlan(store, caller, params)
}

test('cowork_plan：import 成功只回摘要', opts, async () => {
  const { store } = setup()
  const r = await run(store, { action: 'import', draft: DRAFT, sourceRef: 'prompt-r2-w5.md' })
  assert.equal(r.ok, true)
  assert.equal(r.planId, 'plan-1')
  assert.equal(r.rev, 1)
  assert.equal(r.status, 'draft')
  assert.equal(r.summary, '已导入计划 plan-1「R2 第五波」：2 个 Feature、3 个任务，1 条提醒。批准后开始调度。')
  assert.deepEqual(r.issues.map((i) => i.code), ['high_risk_gate'])
})

test('cowork_plan：import 被拒列出错误', opts, async () => {
  const { store, ports } = setup()
  const bad            = { ...DRAFT, tasks: [td('T1', 'A', { dependsOn: ['T9'] }), td('T2', 'Z')] }
  const r = await run(store, { action: 'import', draft: bad, sourceRef: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.planId, null)
  assert.equal(r.rev, null)
  assert.equal(r.status, null)
  const errors = r.issues.filter((i) => i.severity === 'error')
  assert.equal(errors.length, 2)
  assert.equal(r.summary, ['计划未导入：2 个错误', ...errors.map((e) => `- ${e.message}`)].join('\n'))
  assert.equal((await ports.events.read()).length, 0)
})

test('cowork_plan：门禁拒绝子代理和主题', opts, async () => {
  const { store, ports } = setup()
  for (const caller of [
    { ...MASTER, delegationDepth: 1 },
    { role: 'topic', sessionId: 'S-X', delegationDepth: 0, topicId: 'X' },
    { role: 'subagent', sessionId: 'S-p', delegationDepth: 1, topicId: null },
  ]        ) {
    const r = await run(store, { action: 'import', draft: DRAFT, sourceRef: 'x' }, caller)
    assert.deepEqual(r, { ok: false, planId: null, rev: null, status: null, summary: '无权调用 cowork_plan', issues: [] })
  }
  assert.equal((await ports.events.read()).length, 0)
})

test('cowork_plan：approve 后计划进入 active，写两条状态事件', opts, async () => {
  const { store, ports } = setup()
  await run(store, { action: 'import', draft: DRAFT, sourceRef: 'x' })
  const r = await run(store, { action: 'approve', planId: 'plan-1', rev: 1 })
  assert.deepEqual(r, { ok: true, planId: 'plan-1', rev: 1, status: 'active', summary: '已批准并开始调度：「R2 第五波」', issues: [] })
  const changes = (await ports.events.read()).filter((e) => e.type === 'plan.status_changed')
  assert.deepEqual(
    changes.map((e) => (e.type === 'plan.status_changed' ? [e.payload.from, e.payload.to, e.payload.reason] : [])),
    [
      ['draft', 'approved', 'approved'],
      ['approved', 'active', 'started'],
    ],
 )
})

test('cowork_plan：approve 的拒绝情形', opts, async () => {
  const { store } = setup()
  await run(store, { action: 'import', draft: DRAFT, sourceRef: 'x' })
  assert.deepEqual(await run(store, { action: 'approve', planId: 'nope', rev: 1 }), {
    ok: false, planId: 'nope', rev: null, status: null, summary: '计划不存在：nope', issues: [],
  })
  assert.deepEqual(await run(store, { action: 'approve', planId: 'plan-1', rev: 2 }), {
    ok: false, planId: 'plan-1', rev: 1, status: 'draft', summary: '计划版本已变：当前 rev 1', issues: [],
  })
  await run(store, { action: 'approve', planId: 'plan-1', rev: 1 })
  assert.deepEqual(await run(store, { action: 'approve', planId: 'plan-1', rev: 1 }), {
    ok: false, planId: 'plan-1', rev: 1, status: 'active', summary: '计划不是草稿：active', issues: [],
  })
})

test('cowork_plan：pause / resume / cancel', opts, async () => {
  const { store, ports } = setup()
  await run(store, { action: 'import', draft: DRAFT, sourceRef: 'x' })
  assert.deepEqual(await run(store, { action: 'pause', planId: 'plan-1', reason: '高峰' }), {
    ok: false, planId: 'plan-1', rev: 1, status: 'draft', summary: '不能从 draft 变为 paused', issues: [],
  })
  await run(store, { action: 'approve', planId: 'plan-1', rev: 1 })
  assert.equal((await run(store, { action: 'pause', planId: 'plan-1', reason: '高峰' })).summary, '已暂停')
  const resumed = await run(store, { action: 'resume', planId: 'plan-1' })
  assert.deepEqual([resumed.ok, resumed.status, resumed.summary], [true, 'active', '已恢复'])
  const cancelled = await run(store, { action: 'cancel', planId: 'plan-1', reason: '不做了' })
  assert.deepEqual([cancelled.ok, cancelled.status, cancelled.summary], [true, 'cancelled', '已取消'])
  const reasons = (await ports.events.read()).flatMap((e) => (e.type === 'plan.status_changed' ? [e.payload.reason] : []))
  assert.deepEqual(reasons, ['approved', 'started', '高峰', 'resumed', '不做了'])
})

test('cowork_plan：status 每个计划一行', opts, async () => {
  const { store, ports } = setup()
  assert.equal((await run(store, { action: 'status' })).summary, '没有计划')
  await run(store, { action: 'import', draft: DRAFT, sourceRef: 'x' })
  await run(store, { action: 'approve', planId: 'plan-1', rev: 1 })
  ports.clock.advance(60)
  await run(store, { action: 'import', draft: { goal: '第二个', features: [fd('C')], tasks: [td('T9', 'C')] }, sourceRef: 'y' })
  await ports.events.append([
    { projectId: 'proj', at: START, actor: 'plugin', type: 'task.status_changed', payload: { taskId: 'T1', from: 'pending', to: 'ready', cause: 'deps_met', note: null } },
    {
      projectId: 'proj', at: START, actor: 'plugin', type: 'inbox.item_added',
      payload: { item: { itemId: 'I1', kind: 'blocker', priority: 'high', title: 't', body: 'b', planId: 'plan-1', taskId: 'T1', msgId: null, actions: [], createdAt: START, resolvedAt: null } },
    },
  ])
  const all = await run(store, { action: 'status' })
  assert.equal(all.ok, true)
  assert.equal(all.planId, null)
  assert.equal(all.summary, 'plan-1 active rev1：完成 0/3，待决 1\nplan-2 draft rev1：完成 0/1，待决 0')
  assert.deepEqual(all.snapshot, [
    { planId: 'plan-1', goal: 'R2 第五波', status: 'active', rev: 1, counts: { ready: 1, pending: 2 }, pendingDecisions: 1 },
    { planId: 'plan-2', goal: '第二个', status: 'draft', rev: 1, counts: { pending: 1 }, pendingDecisions: 0 },
  ])
  const one = await run(store, { action: 'status', planId: 'plan-2' })
  assert.deepEqual([one.planId, one.rev, one.status, one.snapshot?.length], ['plan-2', 1, 'draft', 1])
  assert.equal((await run(store, { action: 'status', planId: 'nope' })).summary, '计划不存在：nope')
})

test('cowork_plan：摘要超过 600 字符截断', opts, async () => {
  const { store } = setup()
  const bad            = { goal: 'g', features: [fd('A')], tasks: Array.from({ length: 30 }, (_, i) => td(`T${i}`, 'A', { dependsOn: [`missing-${i}`] })) }
  const r = await run(store, { action: 'import', draft: bad, sourceRef: 'x' })
  assert.equal(r.summary.length, 600)
  assert.ok(r.summary.endsWith('…'))
})

test('cowork_plan：propose 与 policy 在 P1 不支持', opts, async () => {
  const { store } = setup()
  assert.deepEqual(await run(store, { action: 'propose', goal: 'x' }), {
    ok: false, planId: null, rev: null, status: null, summary: 'P1 还不支持 propose', issues: [],
  })
  assert.equal((await run(store, { action: 'policy', planId: 'p', add: { text: 'x' } })).summary, 'P1 还不支持 policy')
})
