/**
 * 项目记忆（P8，模块 project-memory）：规则的来源、送达与违反，约定与所有权，计划摘要，以及面板的新增 / 移除命令。
 * 规则正文见 src/domains/document/project-memory.ts 的文件头。期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createMemoryCommands, MemoryCommandError, projectMemoryView } = await import('../../../src/domains/document/index.ts')
const { createInterjections, createPlanStore, EMPTY_PROJECTION, handleCoworkPlan } = await import('../../../src/domains/plan/index.ts')

const { assignment, contract, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('../plan/pending.mjs')

const opts = ruleOptions('project-memory')
const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

let seq = 0
const ev = (min, type, payload, actor = 'plugin') =>
  ({ seq: ++seq, at: at(min), projectId: 'proj', type, actor, payload })

const pol = (policyId, min, text = policyId) => ({ policyId, text, enforcedBy: null, createdAt: at(min) })
const QUOTE = '以后子代理除了 reviewer 只用 deepseek-flash。'

const P_PLAN = pol('pPlan', 0)
const P_MASTER = pol('pMaster', 2)
const P_USER = { ...pol('pUser', 4, '派生子代理时，除 reviewer 外只用 deepseek-flash'), enforcedBy: 'subagentModel' }
const P_PANEL = pol('pPanel', 6, '每个 PR 合并前跑 npm run check:repo-rules')

const PLANS = [
  plan({ planId: 'P1', status: 'active', policiesRev: 2, policies: [P_PANEL, P_USER, P_PLAN] }),
  plan({ planId: 'P2', status: 'done', policiesRev: 1, policies: [P_MASTER], updatedAt: at(31) }),
  plan({ planId: 'P3', status: 'cancelled', policies: [pol('pX', 1)], updatedAt: at(40) }),
]
const FEATURES = [
  feature('FA', { planId: 'P1', topicId: 'tA', ownedScope: ['src/a/', 'src/b.ts'] }),
  feature('FB', { planId: 'P1', status: 'cancelled', ownedScope: ['docs/'] }),
  feature('F21', { planId: 'P2', status: 'done', ownedScope: ['src/x/'] }),
  feature('F31', { planId: 'P3', ownedScope: ['z/'] }),
]
const TASKS = [
  task('T1', 'FA', { status: 'running', contract: { policiesRev: 0 } }),
  task('T2', 'FA', { status: 'running', contract: { policiesRev: 0 } }),
  task('T3', 'FA', { status: 'done', contract: { policiesRev: 0 } }),
  task('T4', 'FA', { status: 'running', contract: { policiesRev: 1 } }),
  task('T5', 'FA', { status: 'reserved', contract: { policiesRev: 0 } }),
  task('T21', 'F21', { planId: 'P2', status: 'done' }),
  task('T22', 'F21', { planId: 'P2', status: 'cancelled' }),
]
const ASSIGNMENTS = [
  assignment('AS1', 'T1', { sessionId: 'S1' }),
  assignment('AS2', 'T2', { sessionId: 'S2' }),
  assignment('AS3', 'T3', { sessionId: 'S3', state: 'released', releasedAt: at(1) }),
  assignment('AS4', 'T4', { sessionId: 'S4' }),
  assignment('AS5', 'T5', { sessionId: null, state: 'reserved', dispatchedAt: null }),
  assignment('AS21', 'T21', { sessionId: 'S21', state: 'released', reservedAt: at(10), dispatchedAt: at(10), releasedAt: at(25), tokensAtStart: 1_000, tokensAtEnd: 41_000 }),
]
const inbox = (itemId, planId, taskId, min, resolved) => ({
  itemId, kind: 'question', priority: 'normal', title: itemId, body: '', planId, taskId, msgId: null, actions: [], createdAt: at(min), resolvedAt: resolved ? at(min + 1) : null,
})

function projection() {
  return {
    ...EMPTY_PROJECTION,
    plans: new Map(PLANS.map((p) => [p.planId, p])),
    features: new Map(FEATURES.map((f) => [f.featureId, f])),
    tasks: new Map(TASKS.map((t) => [t.taskId, t])),
    assignments: new Map(ASSIGNMENTS.map((a) => [a.assignmentId, a])),
    inbox: new Map([inbox('IN1', 'P2', null, 20, false), inbox('IN2', null, 'T22', 15, false), inbox('IN3', 'P2', null, 5, true), inbox('IN4', 'P1', null, 5, false)].map((i) => [i.itemId, i])),
    suspensions: [{ from: at(12), to: at(14) }],
  }
}

const INTERJECTION = {
  interjectionId: 'IJ1', planId: 'P1', kind: 'policy', text: QUOTE, taskId: null,
  effect: { kind: 'policy_added', policyId: 'pUser' }, createdAt: at(4), sessionId: 'S-master',
}
const signal = (key, action, dryRun, assignmentId, policyId) => ({
  kind: policyId === undefined ? 'policies_behind' : 'session_pattern', taskId: null, assignmentId, evidence: '', key, action,
  sessionId: null, dryRun, inboxItemId: null, ...(policyId === undefined ? {} : { policyId }),
})
const conv = (conventionId, min) => ({ conventionId, text: conventionId, paths: [], topicId: null, createdAt: at(min) })

seq = 0
const EVENTS = [
  ev(2, 'plan.policy_changed', { planId: 'P2', rev: 2, policiesRev: 1, added: P_MASTER, removedPolicyId: null }, 'master'),
  ev(4, 'plan.policy_changed', { planId: 'P1', rev: 2, policiesRev: 1, added: P_USER, removedPolicyId: null }, 'master'),
  ev(4, 'interjection.classified', { interjection: INTERJECTION }, 'master'),
  ev(6, 'plan.policy_changed', { planId: 'P1', rev: 3, policiesRev: 2, added: P_PANEL, removedPolicyId: null }, 'user'),
  ev(7, 'watchdog.signal', signal('policies_behind:AS2@2', 'resend_policies', false, 'AS2'), 'watchdog'),
  ev(7, 'watchdog.signal', signal('policies_behind:AS4@2', 'resend_policies', true, 'AS4'), 'watchdog'),
  ev(7, 'watchdog.signal', signal('policies_behind:AS4@1', 'resend_policies', false, 'AS4'), 'watchdog'),
  ev(8, 'watchdog.signal', signal('pattern:1', 'hint', false, 'AS1', 'pUser'), 'watchdog'),
  ev(8, 'watchdog.signal', signal('pattern:2', 'hint', true, 'AS1', 'pUser'), 'watchdog'),
  ev(9, 'project.convention_changed', { added: conv('C1', 7), removedConventionId: null }, 'user'),
  ev(9, 'project.convention_changed', { added: conv('C2', 8), removedConventionId: null }, 'user'),
  ev(9, 'project.convention_changed', { added: null, removedConventionId: 'C1' }, 'user'),
  ev(9, 'project.convention_changed', { added: conv('C3', 5), removedConventionId: null }, 'user'),
  ev(20, 'plan.patched', { planId: 'P2', fromRev: 2, toRev: 3, patch: { planId: 'P2', baseRev: 2, reason: '', ops: [] }, features: [], tasks: [] }),
  ev(21, 'plan.patched', { planId: 'P2', fromRev: 3, toRev: 4, patch: { planId: 'P2', baseRev: 3, reason: '', ops: [] }, features: [], tasks: [] }),
  ev(22, 'plan.patched', { planId: 'P1', fromRev: 3, toRev: 4, patch: { planId: 'P1', baseRev: 3, reason: '', ops: [] }, features: [], tasks: [] }),
  ev(30, 'plan.status_changed', { planId: 'P2', rev: 4, from: 'active', to: 'done', reason: 'all done' }),
]

const view = () => projectMemoryView({ now: at(50), projection: projection(), events: EVENTS })
const NO_SOURCE = { sessionId: null, quote: null, interjectionId: null }

test('projectMemoryView：规则的版本、来源、送达与违反（已取消的计划不算）', opts, () => {
  assert.deepEqual(view().rules, [
    { policy: P_PLAN, planId: 'P1', rev: 0, source: { kind: 'plan', ...NO_SOURCE }, delivered: 3, inFlight: 3, violations: 0 },
    { policy: P_MASTER, planId: 'P2', rev: 1, source: { kind: 'master', ...NO_SOURCE }, delivered: 0, inFlight: 0, violations: 0 },
    {
      policy: P_USER, planId: 'P1', rev: 1,
      source: { kind: 'user', sessionId: 'S-master', quote: QUOTE, interjectionId: 'IJ1' },
      delivered: 2, inFlight: 3, violations: 1,
    },
    { policy: P_PANEL, planId: 'P1', rev: 2, source: { kind: 'panel', ...NO_SOURCE }, delivered: 1, inFlight: 3, violations: 0 },
  ])
})

test('projectMemoryView：约定按事件折叠、按创建时间排序；所有权来自未取消的 Feature 写集合', opts, () => {
  const v = view()
  assert.deepEqual(v.conventions, [conv('C3', 5), conv('C2', 8)])
  assert.deepEqual(v.ownership, [
    { path: 'src/a/', featureId: 'FA', planId: 'P1', topicId: 'tA' },
    { path: 'src/b.ts', featureId: 'FA', planId: 'P1', topicId: 'tA' },
    { path: 'src/x/', featureId: 'F21', planId: 'P2', topicId: null },
  ])
})

test('projectMemoryView：结束的计划出摘要，按结束时间降序', opts, () => {
  assert.deepEqual(view().planSummaries, [
    { planId: 'P3', goal: '测试计划', status: 'cancelled', finishedAt: at(40), activeMinutes: null, tokensUsed: 0, replans: 0, tasksDone: 0, tasksCancelled: 0, openInboxItemIds: [] },
    { planId: 'P2', goal: '测试计划', status: 'done', finishedAt: at(30), activeMinutes: 13, tokensUsed: 40_000, replans: 2, tasksDone: 1, tasksCancelled: 1, openInboxItemIds: ['IN2', 'IN1'] },
  ])
})

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

async function world() {
  const ports = createMemoryPorts(at(0))
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'P1' })
  const { policiesRev: _p, ...c } = contract()
  const r = await store.importPlan({
    draft: { goal: 'g', features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: [] }], tasks: [{ taskId: 'T1', featureId: 'F1', title: 'T1', dependsOn: [], contract: c }] },
    sourceRef: 'x',
  })
  assert.equal(r.planId, 'P1')
  let p = 0
  let k = 0
  const commands = createMemoryCommands({ projectId: 'proj', ports, store, newPolicyId: () => `POL${++p}`, newConventionId: () => `CV${++k}` })
  return { ports, store, commands }
}

test('addPolicy / removePolicy：写 plan.policy_changed（actor user），空文本与未知计划拒绝', opts, async () => {
  const { ports, store, commands } = await world()
  ports.clock.set(at(3))
  assert.deepEqual(await commands.addPolicy({ text: '  ' }), { ok: false, policyId: null, rev: null })
  assert.deepEqual(await commands.addPolicy({ planId: 'P9', text: 'x' }), { ok: false, policyId: null, rev: null })
  assert.deepEqual(await commands.addPolicy({ text: ' 每个 PR 合并前跑 npm run check:repo-rules ' }), { ok: true, policyId: 'POL1', rev: 2 })
  assert.deepEqual((await store.snapshot()).plans.get('P1')?.policies, [
    { policyId: 'POL1', text: '每个 PR 合并前跑 npm run check:repo-rules', enforcedBy: null, createdAt: at(3) },
  ])
  assert.deepEqual(await commands.removePolicy('nope'), { ok: false })
  assert.deepEqual(await commands.removePolicy('POL1'), { ok: true })
  const changes = (await ports.events.read()).filter((e) => e.type === 'plan.policy_changed')
  assert.deepEqual(changes.map((e) => [e.actor, e.payload]), [
    ['user', { planId: 'P1', rev: 2, policiesRev: 1, added: { policyId: 'POL1', text: '每个 PR 合并前跑 npm run check:repo-rules', enforcedBy: null, createdAt: at(3) }, removedPolicyId: null }],
    ['user', { planId: 'P1', rev: 3, policiesRev: 2, added: null, removedPolicyId: 'POL1' }],
  ])

  await store.setPlanStatus('P1', 'cancelled', 'stop')
  assert.deepEqual(await commands.addPolicy({ text: 'x' }), { ok: false, policyId: null, rev: null })
})

test('addConvention / removeConvention：写 project.convention_changed；空文本抛错；重复移除回 ok false', opts, async () => {
  const { ports, commands } = await world()
  ports.clock.set(at(4))
  await assert.rejects(commands.addConvention({ text: ' ' }), MemoryCommandError)
  assert.deepEqual(await commands.addConvention({ text: 'schema.ts 归后端主题', paths: ['src/store/schema.ts'] }), { conventionId: 'CV1' })
  assert.deepEqual(await commands.removeConvention('CV1'), { ok: true })
  assert.deepEqual(await commands.removeConvention('CV1'), { ok: false })
  const changes = (await ports.events.read()).filter((e) => e.type === 'project.convention_changed')
  assert.deepEqual(changes.map((e) => [e.actor, e.at, e.payload]), [
    ['user', at(4), { added: { conventionId: 'CV1', text: 'schema.ts 归后端主题', paths: ['src/store/schema.ts'], topicId: null, createdAt: at(4) }, removedConventionId: null }],
    ['user', at(4), { added: null, removedConventionId: 'CV1' }],
  ])
  assert.equal(ports.publisher.published.filter((p) => p.event.type === 'event' && p.event.event.type === 'project.convention_changed').length, 2)
})

test('插话记下说话的会话：handleCoworkPlan 传 caller.sessionId', opts, async () => {
  const { ports, store } = await world()
  await store.setPlanStatus('P1', 'approved', 'ok')
  await store.setPlanStatus('P1', 'active', 'go')
  const ij = createInterjections({ projectId: 'proj', ports, store, newInterjectionId: () => 'IJ1', newPolicyId: () => 'pol-1' })
  const master             = { role: 'master', sessionId: 'S-master', delegationDepth: 0, topicId: null }
  const r = await handleCoworkPlan(store, master, { action: 'interject', planId: 'P1', kind: 'policy', text: QUOTE }, { interjections: ij })
  assert.equal(r.ok, true)
  const classified = (await ports.events.read()).find((e) => e.type === 'interjection.classified')
  assert.equal(classified?.type === 'interjection.classified' ? classified.payload.interjection.sessionId : undefined, 'S-master')
})
