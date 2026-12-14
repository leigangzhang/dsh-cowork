/**
 * 规划器出整份计划（P7，协议 1.2.0，模块 plan-propose）。规则正文见 src/domains/plan/plan-propose.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createPatchCommands, createPlanProposals, createPlanStore, handleCoworkPlan, handlePlanSubmit } = await import('../../../src/domains/plan/index.ts')

const { contract } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('plan-propose')
const START = '2026-12-06T06:00:00.000Z'
const MASTER = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }
const PLANNER = { role: 'subagent', sessionId: 'S-planner', delegationDepth: 1, topicId: null }

function setup() {
  const ports = createMemoryPorts(START)
  let n = 0
  let inbox = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `import-${++n}` })
  const proposals = createPlanProposals({
    projectId: 'proj',
    ports,
    store,
    newPlanId: () => `plan-${++n}`,
    newInboxItemId: () => `IB${++inbox}`,
  })
  return { ports, store, proposals }
}

function fd(featureId       )               {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: [] }
}
function td(taskId       , featureId       , risk                 = 'low')            {
  const { policiesRev: _p, ...c } = contract({ risk })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: [], contract: c }
}
const LOW            = { goal: '导出功能', features: [fd('A')], tasks: [td('T1', 'A'), td('T2', 'A')], budgets: { tokens: 200_000 } }

test('propose：空目标不写事件；成功写 plan.proposed 并给 plannerBrief', opts, async () => {
  const { ports, store, proposals } = setup()
  const empty = await handleCoworkPlan(store, MASTER, { action: 'propose', goal: '  ' }, { proposals })
  assert.deepEqual(empty, { ok: false, planId: null, rev: null, status: null, summary: '目标不能为空', issues: [] })
  assert.equal(await ports.events.head(), 0)

  await store.importPlan({ draft: { goal: '旧计划', features: [fd('Z')], tasks: [td('T9', 'Z')] }, sourceRef: 'x' })
  const r = await handleCoworkPlan(store, MASTER, { action: 'propose', goal: ' 导出功能 ', approval: 'auto' }, { proposals })
  assert.equal(r.ok, true)
  assert.equal(r.planId, 'plan-2')
  assert.equal(r.summary, '已准备规划：plan-2（按风险与预算自动）。派生 planner 子代理并把 plannerBrief 交给它。')
  assert.equal(r.plannerBrief, [
    '【规划】新计划 plan-2：导出功能',
    '自治：manual；批准：按风险与预算自动',
    '已有计划：',
    '- import-1｜draft｜旧计划',
    '已占用的 id（Feature 与任务 id 在项目内唯一）：T9、Z',
    "只提交整份计划：cowork_plan_submit { kind: 'plan', planId: 'plan-2', draft: { goal, autonomy, budgets, features, tasks } }",
  ].join('\n'))
  const last = (await ports.events.read()).at(-1)
  assert.equal(last?.type, 'plan.proposed')
  assert.equal(last?.actor, 'master')
  assert.deepEqual(last?.payload, { planId: 'plan-2', goal: '导出功能', autonomy: 'manual', approval: 'auto' })
})

test('submit plan：没预留、重复提交、草稿被拒', opts, async () => {
  const { ports, store, proposals } = setup()
  const patches = createPatchCommands({ projectId: 'proj', ports, pathExists: () => true, newProposalId: () => 'PP', newInboxItemId: () => 'IBX' })
  const unknown = await handlePlanSubmit(PLANNER, { kind: 'plan', planId: 'plan-9', draft: LOW }, patches, proposals)
  assert.deepEqual(unknown, { ok: false, planId: 'plan-9', rev: null, issues: [], summary: '没有预留这个计划 id：plan-9，先调 cowork_plan propose' })

  const { planId } = await proposals.propose({ goal: '导出功能' })
  assert.ok(planId !== null)
  const bad = await handlePlanSubmit(PLANNER, { kind: 'plan', planId, draft: { ...LOW, tasks: [td('T1', 'NOPE')] } }, patches, proposals)
  assert.equal(bad.ok, false)
  assert.match(bad.summary, /^计划未通过：1 个错误\n- /)
  assert.equal((await store.snapshot()).plans.has(planId), false)

  const ok = await handlePlanSubmit(PLANNER, { kind: 'plan', planId, draft: LOW }, patches, proposals)
  assert.equal(ok.ok, true)
  const again = await handlePlanSubmit(PLANNER, { kind: 'plan', planId, draft: LOW }, patches, proposals)
  assert.deepEqual(again, { ok: false, planId, rev: null, issues: [], summary: `计划已提交过：${planId}` })
})

test('submit plan：always → 草稿 + 收件箱 plan-approval；source 为 planner', opts, async () => {
  const { ports, store, proposals } = setup()
  const { planId } = await proposals.propose({ goal: '导出功能', autonomy: 'auto-low', approval: 'always' })
  assert.ok(planId !== null)
  const outcome = await proposals.submitPlan(planId, LOW)
  assert.equal(outcome.status, 'awaiting_approval')
  const plan = (await store.snapshot()).plans.get(planId)
  assert.equal(plan?.status, 'draft')
  assert.equal(plan?.autonomy, 'auto-low')
  assert.deepEqual(plan?.source, { kind: 'planner', ref: `propose:${planId}` })
  const added = (await ports.events.read()).at(-1)
  assert.equal(added?.type, 'inbox.item_added')
  assert.deepEqual(added?.payload, {
    item: {
      itemId: 'IB1',
      kind: 'plan-approval',
      priority: 'normal',
      title: '新计划：导出功能',
      body: '1 个 Feature、2 个任务\n需要批准：批准模式为总要批准',
      planId,
      taskId: null,
      msgId: null,
      actions: [{ actionId: 'approve', label: '批准并开始', primary: true }],
      createdAt: START,
      resolvedAt: null,
    },
  })
})

test('submit plan：auto 且低风险有预算 → 直接 active；高风险或无预算 → 等批准并列出原因', opts, async () => {
  const { store, proposals } = setup()
  const a = await proposals.propose({ goal: 'A', approval: 'auto' })
  assert.deepEqual(await proposals.submitPlan(a.planId ?? '', LOW), { status: 'started', rev: 1, issues: [] })
  assert.equal((await store.snapshot()).plans.get(a.planId ?? '')?.status, 'active')

  const b = await proposals.propose({ goal: 'B', approval: 'auto' })
  const risky            = { goal: 'B', features: [fd('B1')], tasks: [td('U1', 'B1', 'high')] }
  const outcome = await proposals.submitPlan(b.planId ?? '', risky)
  assert.equal(outcome.status, 'awaiting_approval')
  assert.deepEqual(outcome.status === 'awaiting_approval' ? outcome.reasons : null, ['high_risk', 'no_budget'])
})

test('propose（1.6.0）：批准模式缺省跟「计划与补丁的批准」走；autonomy 缺省取项目默认', opts, async () => {
  const { ports, store, proposals } = setup()
  const payloadOf = async ()                   => (await ports.events.read()).at(-1)?.payload
  await proposals.propose({ goal: 'A' })
  assert.deepEqual(await payloadOf(), { planId: 'plan-1', goal: 'A', autonomy: 'manual', approval: 'always' })
  await proposals.propose({ goal: 'B', autonomy: 'auto-low' })
  assert.deepEqual(await payloadOf(), { planId: 'plan-2', goal: 'B', autonomy: 'auto-low', approval: 'auto' })
  await ports.events.append([{ at: START, projectId: 'proj', type: 'project.run_params_changed', actor: 'user', payload: { runParams: { autonomy: 'auto' } } }])
  assert.equal((await store.snapshot()).projectRunParams.autonomy, 'auto')
  await proposals.propose({ goal: 'C' })
  assert.deepEqual(await payloadOf(), { planId: 'plan-3', goal: 'C', autonomy: 'auto', approval: 'auto' })
})

test('submit plan（1.6.0）：全自动不因高风险进收件箱，没有 token 预算仍进', opts, async () => {
  const { proposals } = setup()
  const a = await proposals.propose({ goal: 'A', autonomy: 'auto' })
  const risky            = { ...LOW, tasks: [td('T1', 'A', 'high'), td('T2', 'A')] }
  const started = await proposals.submitPlan(a.planId ?? '', risky)
  assert.equal(started.status, 'started')
  const b = await proposals.propose({ goal: 'B', autonomy: 'auto' })
  const outcome = await proposals.submitPlan(b.planId ?? '', { goal: 'B', features: [fd('B1')], tasks: [td('U1', 'B1', 'high')] })
  assert.equal(outcome.status, 'awaiting_approval')
  assert.deepEqual(outcome.status === 'awaiting_approval' ? outcome.reasons : null, ['no_budget'])
})
