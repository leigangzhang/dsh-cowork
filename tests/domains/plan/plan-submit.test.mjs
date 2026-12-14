/**
 * 补丁入库与提案批准（P5）：用内存适配器跑。规则正文见 src/domains/plan/plan-submit.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { PatchCommandError, createPatchCommands, handlePlanSubmit, patchInput } = await import('../../../src/domains/plan/index.ts')
const { projectEvents, EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { assignment, contract, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const START = '2026-12-05T06:00:00.000Z'
const opts = ruleOptions('plan-submit')

/** P1（active，rev 1）：A: T1 running(X1) → T2 pending；P2（active）：F: U1 ready。 */
function seed(autonomy) {
  return [
    {
      at: START,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ autonomy }),
        features: [feature('A')],
        tasks: [task('T1', 'A', { status: 'running' }), task('T2', 'A', { status: 'pending', readySince: null, dependsOn: ['T1'] })],
      },
    },
    {
      at: START,
      projectId: 'proj',
      type: 'plan.created',
      actor: 'plugin',
      payload: {
        plan: plan({ planId: 'P2', autonomy }),
        features: [feature('F', { planId: 'P2' })],
        tasks: [task('U1', 'F', { planId: 'P2' })],
      },
    },
    { at: START, projectId: 'proj', type: 'assignment.reserved', actor: 'plugin', payload: { assignment: assignment('X1', 'T1') } },
  ]
}

async function setup(autonomy) {
  const ports = createMemoryPorts(START)
  await ports.events.append(seed(autonomy))
  let p = 0
  let i = 0
  const commands = createPatchCommands({
    projectId: 'proj',
    ports,
    pathExists: () => true,
    newProposalId: () => `PP${++p}`,
    newInboxItemId: () => `I${++i}`,
  })
  return { ports, commands, seeded: (await ports.events.read()).length }
}

function td(taskId       , dependsOn                    = [])            {
  const { policiesRev: _ignored, ...c } = contract()
  return { taskId, featureId: 'A', title: `Task ${taskId}`, dependsOn, contract: c }
}

const ADD_T3            = { planId: 'P1', baseRev: 1, reason: '补一个收尾任务\n第二行不进标题', ops: [{ op: 'add', tasks: [td('T3', ['T2'])] }] }
const CANCEL_ALL            = { planId: 'P1', baseRev: 1, reason: '方向变了', ops: [{ op: 'cancel', taskIds: ['T1', 'T2'], reason: '' }] }

async function newEvents(ports            , seeded       )                         {
  return (await ports.events.read()).slice(seeded)
}

test('plan-submit：patchInput 取本计划的对象、其他计划的 id、已应用补丁数', opts, async () => {
  const ports = createMemoryPorts(START)
  await ports.events.append(seed('auto'))
  await ports.events.append([
    {
      at: START,
      projectId: 'proj',
      type: 'plan.patched',
      actor: 'planner',
      payload: { planId: 'P1', fromRev: 1, toRev: 2, patch: { planId: 'P1', baseRev: 1, reason: '', ops: [] }, features: [], tasks: [] },
    },
  ])
  const events = await ports.events.read()
  const snap = projectEvents(EMPTY_PROJECTION, events)
  const input = patchInput(snap, events, 'P1')
  assert.equal(input.plan.rev, 2)
  assert.deepEqual(input.features.map((f) => f.featureId), ['A'])
  assert.deepEqual(input.tasks.map((t) => t.taskId), ['T1', 'T2'])
  assert.deepEqual(input.assignments.map((a) => a.assignmentId), ['X1'])
  assert.deepEqual([...input.takenIds].sort(), ['F', 'U1'])
  assert.equal(input.replans, 1)
})

test('plan-submit：auto 计划直接应用，事件顺序 plan.patched → released → status_changed', opts, async () => {
  const { ports, commands, seeded } = await setup('auto')
  const result = await commands.submitPatch(CANCEL_ALL, 'planner')
  assert.deepEqual(result, { status: 'applied', rev: 2, proposalId: null, issues: [] })
  const events = await newEvents(ports, seeded)
  assert.deepEqual(events.map((e) => e.type), ['plan.patched', 'assignment.released', 'task.status_changed', 'task.status_changed'])
  for (const e of events) {
    assert.equal(e.actor, 'planner')
    assert.equal(e.at, START)
  }
  const [patched, released, s1, s2] = events
  assert.ok(patched?.type === 'plan.patched')
  assert.deepEqual(
    { fromRev: patched.payload.fromRev, toRev: patched.payload.toRev, features: patched.payload.features, tasks: patched.payload.tasks },
    { fromRev: 1, toRev: 2, features: [], tasks: [] },
 )
  assert.deepEqual(patched.payload.patch, CANCEL_ALL)
  assert.ok(released?.type === 'assignment.released')
  assert.deepEqual(released.payload, { assignmentId: 'X1', reason: 'cancelled' })
  assert.ok(s1?.type === 'task.status_changed' && s2?.type === 'task.status_changed')
  assert.deepEqual(s1.payload, { taskId: 'T1', from: 'running', to: 'cancelled', cause: 'patch_applied', note: '方向变了' })
  assert.deepEqual(s2.payload, { taskId: 'T2', from: 'pending', to: 'cancelled', cause: 'patch_applied', note: '方向变了' })
  const snap = projectEvents(EMPTY_PROJECTION, await ports.events.read())
  assert.equal(snap.plans.get('P1')?.rev, 2)
  assert.equal(snap.tasks.get('T1')?.status, 'cancelled')
  assert.equal(snap.assignments.get('X1')?.state, 'released')
  assert.equal(ports.publisher.published.length, events.length)
})

test('plan-submit：有错误的补丁被拒，不写事件', opts, async () => {
  const { ports, commands, seeded } = await setup('auto')
  const result = await commands.submitPatch({ ...ADD_T3, baseRev: 7 }, 'planner')
  assert.equal(result.status, 'rejected')
  assert.equal(result.rev, null)
  assert.equal(result.proposalId, null)
  assert.deepEqual(result.issues.map((i) => i.code), ['stale_rev'])
  assert.equal((await newEvents(ports, seeded)).length, 0)
  assert.equal(ports.publisher.published.length, 0)
})

test('plan-submit：计划不存在抛 PlanCommandError', opts, async () => {
  const { commands } = await setup('auto')
  await assert.rejects(commands.submitPatch({ ...ADD_T3, planId: 'P9' }, 'planner'), (e        ) => e instanceof Error && e.name === 'PlanCommandError')
})

test('plan-submit：需要批准时写提案与收件箱条目', opts, async () => {
  const { ports, commands, seeded } = await setup('manual')
  const result = await commands.submitPatch(ADD_T3, 'planner')
  assert.deepEqual(result, { status: 'proposed', rev: 1, proposalId: 'PP1', issues: [] })
  const events = await newEvents(ports, seeded)
  assert.deepEqual(events.map((e) => e.type), ['plan.patch_proposed', 'inbox.item_added'])
  const [proposed, added] = events
  assert.ok(proposed?.type === 'plan.patch_proposed')
  const proposal = proposed.payload.proposal
  assert.equal(proposal.proposalId, 'PP1')
  assert.equal(proposal.planId, 'P1')
  assert.deepEqual(proposal.patch, ADD_T3)
  assert.deepEqual(proposal.tasks.map((t) => [t.taskId, t.status, t.planRev]), [['T3', 'pending', 2]])
  assert.deepEqual(proposal.cancelledTaskIds, [])
  assert.deepEqual(proposal.approvalReasons, ['manual'])
  assert.equal(proposal.inboxItemId, 'I1')
  assert.equal(proposal.status, 'open')
  assert.equal(proposal.createdAt, START)
  assert.equal(proposal.resolvedAt, null)
  assert.ok(added?.type === 'inbox.item_added')
  assert.deepEqual(added.payload.item, {
    itemId: 'I1',
    kind: 'replan',
    priority: 'normal',
    title: '重规划：补一个收尾任务',
    body: '新增 1 个任务：T3\n需要批准：计划设为手动批准',
    planId: 'P1',
    taskId: null,
    msgId: null,
    actions: [
      { actionId: 'apply_patch', label: '批准补丁', primary: true },
      { actionId: 'reject_patch', label: '驳回', primary: false },
    ],
    createdAt: START,
    resolvedAt: null,
  })
  const snap = projectEvents(EMPTY_PROJECTION, await ports.events.read())
  assert.equal(snap.plans.get('P1')?.rev, 1, '提案不改计划')
  assert.equal(snap.tasks.has('T3'), false)
})

test('plan-submit：提案正文列出新增、修改、取消与批准原因', opts, async () => {
  const { ports, commands, seeded } = await setup('auto-low')
  const patch            = {
    planId: 'P1',
    baseRev: 1,
    reason: '  ',
    ops: [
      { op: 'cancel', taskIds: ['T1'], reason: '' },
      { op: 'add', tasks: [td('T3'), td('T4', ['T3'])] },
      { op: 'reorder', taskId: 'T2', dependsOn: ['T4'] },
    ],
  }
  const result = await commands.submitPatch(patch, 'master')
  assert.equal(result.status, 'proposed')
  const added = (await newEvents(ports, seeded))[1]
  assert.ok(added?.type === 'inbox.item_added')
  assert.equal(added.payload.item.title, '重规划：未说明原因')
  assert.equal(
    added.payload.item.body,
    '新增 2 个任务：T3、T4\n修改 1 个任务：T2\n取消 1 个任务：T1\n需要批准：会取消已开工的任务',
 )
  assert.equal(added.actor, 'master')
})

test('plan-submit：标题超过 40 字符截断', opts, async () => {
  const { ports, commands, seeded } = await setup('manual')
  await commands.submitPatch({ ...ADD_T3, reason: '一'.repeat(45) }, 'planner')
  const added = (await newEvents(ports, seeded))[1]
  assert.ok(added?.type === 'inbox.item_added')
  assert.equal(added.payload.item.title, `重规划：${'一'.repeat(39)}…`)
})

test('plan-submit：批准提案 → 关闭条目、应用、提案 applied', opts, async () => {
  const { ports, commands } = await setup('manual')
  await commands.submitPatch(ADD_T3, 'planner')
  const before = (await ports.events.read()).length
  const result = await commands.resolveProposal('PP1', 'apply', '  可以 ')
  assert.deepEqual(result, { status: 'applied', rev: 2, issues: [] })
  const events = (await ports.events.read()).slice(before)
  assert.deepEqual(events.map((e) => e.type), ['inbox.item_resolved', 'plan.patched', 'plan.patch_resolved'])
  for (const e of events) assert.equal(e.actor, 'user')
  const [resolved,, done] = events
  assert.ok(resolved?.type === 'inbox.item_resolved')
  assert.deepEqual(resolved.payload, { itemId: 'I1', resolution: 'apply_patch：可以' })
  assert.ok(done?.type === 'plan.patch_resolved')
  assert.deepEqual(done.payload, { proposalId: 'PP1', status: 'applied', toRev: 2 })
  const snap = projectEvents(EMPTY_PROJECTION, await ports.events.read())
  assert.equal(snap.tasks.get('T3')?.status, 'pending')
  assert.equal(snap.proposals.get('PP1')?.status, 'applied')
  assert.notEqual(snap.inbox.get('I1')?.resolvedAt, null)
})

test('plan-submit：驳回提案', opts, async () => {
  const { ports, commands } = await setup('manual')
  await commands.submitPatch(ADD_T3, 'planner')
  const before = (await ports.events.read()).length
  const result = await commands.resolveProposal('PP1', 'reject', '')
  assert.deepEqual(result, { status: 'rejected', rev: null, issues: [] })
  const events = (await ports.events.read()).slice(before)
  assert.deepEqual(events.map((e) => e.type), ['inbox.item_resolved', 'plan.patch_resolved'])
  const [resolved, done] = events
  assert.ok(resolved?.type === 'inbox.item_resolved' && done?.type === 'plan.patch_resolved')
  assert.equal(resolved.payload.resolution, 'reject_patch')
  assert.deepEqual(done.payload, { proposalId: 'PP1', status: 'rejected', toRev: null })
})

test('plan-submit：计划在等待期间变了，批准时提案作废', opts, async () => {
  const { ports, commands } = await setup('manual')
  await commands.submitPatch(ADD_T3, 'planner')
  await ports.events.append([
    { at: START, projectId: 'proj', type: 'plan.run_params_changed', actor: 'user', payload: { planId: 'P1', rev: 2, runParams: {} } },
  ])
  const before = (await ports.events.read()).length
  const result = await commands.resolveProposal('PP1', 'apply', '')
  assert.equal(result.status, 'stale')
  assert.equal(result.rev, null)
  assert.deepEqual(result.issues.map((i) => i.code), ['stale_rev'])
  const events = (await ports.events.read()).slice(before)
  assert.deepEqual(events.map((e) => e.type), ['inbox.item_resolved', 'plan.patch_resolved'])
  const done = events[1]
  assert.ok(done?.type === 'plan.patch_resolved')
  assert.deepEqual(done.payload, { proposalId: 'PP1', status: 'stale', toRev: null })
})

test('plan-submit：提案不存在或已结束时抛 PatchCommandError，不写事件', opts, async () => {
  const { ports, commands } = await setup('manual')
  await commands.submitPatch(ADD_T3, 'planner')
  await commands.resolveProposal('PP1', 'reject', '')
  const before = (await ports.events.read()).length
  await assert.rejects(commands.resolveProposal('PP9', 'apply', ''), (e        ) => e instanceof PatchCommandError && e.code === 'unknown_proposal')
  await assert.rejects(commands.resolveProposal('PP1', 'apply', ''), (e        ) => e instanceof PatchCommandError && e.code === 'proposal_closed')
  assert.equal((await ports.events.read()).length, before)
})

const PLANNER             = { role: 'subagent', sessionId: 's-master', delegationDepth: 1, topicId: null }

test('plan-submit：cowork_plan_submit 门禁与四种结果', opts, async () => {
  const { commands } = await setup('manual')
  const denied = await handlePlanSubmit({ role: 'topic', sessionId: 's1', delegationDepth: 0, topicId: 't1' }, { kind: 'patch', patch: ADD_T3 }, commands)
  assert.deepEqual(denied, { ok: false, planId: 'P1', rev: null, issues: [], summary: '无权调用 cowork_plan_submit' })
  const deep = await handlePlanSubmit({ ...PLANNER, delegationDepth: 2 }, { kind: 'patch', patch: ADD_T3 }, commands)
  assert.equal(deep.ok, false)

  const wholePlan = await handlePlanSubmit(PLANNER, { kind: 'plan', planId: 'P1', draft: { goal: 'x', features: [], tasks: [] } }, commands)
  assert.deepEqual(wholePlan, { ok: false, planId: 'P1', rev: null, issues: [], summary: 'P5 还不支持提交整份计划，请用 cowork_plan import' })

  const missing = await handlePlanSubmit(PLANNER, { kind: 'patch', patch: { ...ADD_T3, planId: 'P9' } }, commands)
  assert.deepEqual(missing, { ok: false, planId: 'P9', rev: null, issues: [], summary: '计划不存在：P9' })

  const rejected = await handlePlanSubmit(PLANNER, { kind: 'patch', patch: { ...ADD_T3, ops: [{ op: 'cancel', taskIds: ['T8'], reason: '' }] } }, commands)
  assert.equal(rejected.ok, false)
  assert.equal(rejected.rev, null)
  assert.deepEqual(rejected.issues.map((i) => i.code), ['unknown_task'])
  assert.equal(rejected.summary, `补丁未通过：1 个错误\n- ${rejected.issues[0]?.message}`)

  const proposed = await handlePlanSubmit(PLANNER, { kind: 'patch', patch: ADD_T3 }, commands)
  assert.deepEqual(proposed, { ok: true, planId: 'P1', rev: 1, issues: [], summary: '补丁待批准（PP1），已进收件箱' })
})

test('plan-submit：cowork_plan_submit 直接应用', opts, async () => {
  const { commands } = await setup('auto')
  const applied = await handlePlanSubmit(PLANNER, { kind: 'patch', patch: ADD_T3 }, commands)
  assert.deepEqual(applied, { ok: true, planId: 'P1', rev: 2, issues: [], summary: '补丁已应用：rev 2' })
})
