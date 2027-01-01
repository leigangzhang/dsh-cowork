/**
 * 事件 → 投影：每条用例从空投影开始折叠一串事件。规则正文见 src/domains/plan/plan-projection.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, ProjectionError, projectEvents } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const T0 = Date.parse('2026-12-05T06:00:00.000Z')

/** 第 seq 条事件，时间为 T0 + seq 分钟。 */
function ev (seq, type, payload) {
  return { seq, at: at(seq), projectId: 'proj', type, actor: 'plugin', payload }
}
function at(seq) {
  return new Date(T0 + seq * 60_000).toISOString()
}

/** 一份计划：P1（approved, rev 1）、Feature A、任务 T1（pending）与 T2（ready）。 */
function created(seq = 1) {
  return ev(seq, 'plan.created', {
    plan: plan({ status: 'approved' }),
    features: [feature('A')],
    tasks: [task('T1', 'A', { status: 'pending', readySince: null }), task('T2', 'A', { dependsOn: ['T1'] })],
  })
}

function inboxItem(itemId) {
  return {
    itemId,
    kind: 'question',
    priority: 'high',
    title: '要不要拆分 T1',
    body: '',
    planId: 'P1',
    taskId: 'T1',
    msgId: null,
    actions: [],
    createdAt: at(0),
    resolvedAt: null,
  }
}

function project(events, base = EMPTY_PROJECTION) {
  return projectEvents(base, events)
}

function throwsAt(seq, events, base) {
  assert.throws(
    () => project(events, base),
    (error) => error instanceof ProjectionError && error.seq === seq,
    `应在事件 #${seq} 抛 ProjectionError`,
 )
}

const CASES                  = [
  // --- 基本 ------------------------------------------------------------------
  {
    name: 'plan.created 插入计划、Feature 和任务，seq 取最后一条',
    run: () => {
      const p = project([created(3)])
      assert.equal(p.seq, 3)
      assert.equal(p.plans.get('P1')?.status, 'approved')
      assert.deepEqual([...p.features.keys()], ['A'])
      assert.deepEqual([...p.tasks.keys()].sort(), ['T1', 'T2'])
    },
  },
  {
    name: '空事件列表原样返回',
    run: () => {
      const base = project([created()])
      const p = project([], base)
      assert.equal(p.seq, 1)
      assert.equal(p.tasks.size, 2)
    },
  },
  {
    name: '不修改 base',
    run: () => {
      const base = project([created()])
      project([ev(2, 'plan.status_changed', { planId: 'P1', rev: 2, from: 'approved', to: 'active', reason: '' })], base)
      assert.equal(base.seq, 1)
      assert.equal(base.plans.get('P1')?.status, 'approved')
      assert.equal(EMPTY_PROJECTION.plans.size, 0)
    },
  },
  {
    name: 'seq 不递增抛错（等于前一条）',
    run: () => throwsAt(1, [created(1), ev(1, 'timer.cleared', { timerId: 'x' })]),
  },
  {
    name: 'seq 不大于 base.seq 抛错',
    run: () => throwsAt(1, [ev(1, 'timer.cleared', { timerId: 'x' })], project([created(5)])),
  },
  {
    name: '不进投影的事件只推进 seq',
    run: () => {
      const p = project([
        created(),
        ev(2, 'timer.set', {
          timer: { timerId: 'w', kind: 'watchdog', dueAt: at(9), everySeconds: 60, target: { kind: 'project' }, wakesMaster: false },
        }),
        ev(3, 'watchdog.signal', {
          kind: 'stalled',
          taskId: 'T1',
          assignmentId: null,
          evidence: '',
          key: 'stalled:X',
          action: 'status_query',
          sessionId: null,
          dryRun: true,
          inboxItemId: null,
        }),
        ev(4, 'plan.validated', { planId: 'P1', rev: 1, issues: [] }),
      ])
      assert.equal(p.seq, 4)
      assert.equal(p.plans.get('P1')?.rev, 1)
    },
  },

  // --- 计划 ------------------------------------------------------------------
  {
    name: 'plan.created 的 id 已存在抛错',
    run: () => throwsAt(2, [created(1), created(2)]),
  },
  {
    name: 'plan.status_changed 改状态、rev 和 updatedAt',
    run: () => {
      const p = project([created(), ev(2, 'plan.status_changed', { planId: 'P1', rev: 2, from: 'approved', to: 'active', reason: '批准' })])
      const got = p.plans.get('P1')
      assert.equal(got?.status, 'active')
      assert.equal(got?.rev, 2)
      assert.equal(got?.updatedAt, at(2))
    },
  },
  {
    name: 'plan.status_changed 的 from 与当前不符抛错',
    run: () => throwsAt(2, [created(), ev(2, 'plan.status_changed', { planId: 'P1', rev: 2, from: 'active', to: 'paused', reason: '' })]),
  },
  {
    name: '引用不存在的计划抛错',
    run: () => throwsAt(1, [ev(1, 'plan.status_changed', { planId: 'P9', rev: 2, from: 'draft', to: 'approved', reason: '' })]),
  },
  {
    name: 'plan.patched 覆盖已有、插入新增，rev 前进',
    run: () => {
      const p = project([
        created(),
        ev(2, 'plan.patched', {
          planId: 'P1',
          fromRev: 1,
          toRev: 2,
          patch: { planId: 'P1', baseRev: 1, reason: '拆分', ops: [] },
          features: [feature('B')],
          tasks: [task('T1', 'A', { status: 'pending', readySince: null, title: '改名' }), task('T3', 'B', { status: 'pending', readySince: null })],
        }),
      ])
      assert.equal(p.plans.get('P1')?.rev, 2)
      assert.equal(p.plans.get('P1')?.updatedAt, at(2))
      assert.equal(p.tasks.get('T1')?.title, '改名')
      assert.deepEqual([...p.tasks.keys()].sort(), ['T1', 'T2', 'T3'])
      assert.deepEqual([...p.features.keys()].sort(), ['A', 'B'])
    },
  },
  {
    name: 'plan.patched 基于过期版本抛错',
    run: () =>
      throwsAt(2, [
        created(),
        ev(2, 'plan.patched', {
          planId: 'P1',
          fromRev: 3,
          toRev: 4,
          patch: { planId: 'P1', baseRev: 3, reason: '', ops: [] },
          features: [],
          tasks: [],
        }),
      ]),
  },
  {
    name: 'P5 plan.patch_proposed 插入提案，plan.patch_resolved 结束它',
    run: () => {
      const proposal = {
        proposalId: 'PP1',
        planId: 'P1',
        patch: { planId: 'P1', baseRev: 1, reason: '拆分', ops: [] },
        features: [],
        tasks: [],
        cancelledTaskIds: [],
        approvalReasons: ['manual'         ],
        issues: [],
        inboxItemId: 'I1',
        status: 'open'        ,
        createdAt: at(2),
        resolvedAt: null,
      }
      const p1 = project([created(), ev(2, 'plan.patch_proposed', { proposal })])
      assert.deepEqual(p1.proposals.get('PP1'), proposal)
      assert.equal(p1.plans.get('P1')?.rev, 1)
      const p2 = project([ev(3, 'plan.patch_resolved', { proposalId: 'PP1', status: 'rejected', toRev: null })], p1)
      assert.equal(p2.proposals.get('PP1')?.status, 'rejected')
      assert.equal(p2.proposals.get('PP1')?.resolvedAt, at(3))
      throwsAt(4, [ev(4, 'plan.patch_resolved', { proposalId: 'PP1', status: 'stale', toRev: null })], p2)
      throwsAt(4, [ev(4, 'plan.patch_resolved', { proposalId: 'PP9', status: 'stale', toRev: null })], p2)
      throwsAt(3, [ev(3, 'plan.patch_proposed', { proposal })], p1)
      throwsAt(1, [ev(1, 'plan.patch_proposed', { proposal })])
    },
  },
  {
    name: 'plan.policy_changed 先加后删',
    run: () => {
      const policy = { policyId: 'pol-1', text: '子代理只用 flash', enforcedBy: null, createdAt: at(2) }
      const p1 = project([created(), ev(2, 'plan.policy_changed', { planId: 'P1', rev: 2, policiesRev: 1, added: policy, removedPolicyId: null })])
      assert.deepEqual(p1.plans.get('P1')?.policies, [policy])
      assert.equal(p1.plans.get('P1')?.policiesRev, 1)
      assert.equal(p1.plans.get('P1')?.rev, 2)
      const p2 = project([ev(3, 'plan.policy_changed', { planId: 'P1', rev: 3, policiesRev: 2, added: null, removedPolicyId: 'pol-1' })], p1)
      assert.deepEqual(p2.plans.get('P1')?.policies, [])
      assert.equal(p2.plans.get('P1')?.policiesRev, 2)
      assert.equal(p2.plans.get('P1')?.updatedAt, at(3))
    },
  },
  {
    name: '删除不存在的 policy 抛错',
    run: () => throwsAt(2, [created(), ev(2, 'plan.policy_changed', { planId: 'P1', rev: 2, policiesRev: 1, added: null, removedPolicyId: 'nope' })]),
  },
  {
    name: 'feature.topic_bound 绑定主题',
    run: () => {
      const p = project([created(), ev(2, 'feature.topic_bound', { featureId: 'A', topicId: 'topic-a' })])
      assert.equal(p.features.get('A')?.topicId, 'topic-a')
    },
  },
  {
    name: '绑定不存在的 Feature 抛错',
    run: () => throwsAt(2, [created(), ev(2, 'feature.topic_bound', { featureId: 'Z', topicId: 't' })]),
  },

  // --- 任务状态 --------------------------------------------------------------
  {
    name: '进入 ready 记 readySince，之后保持；进入 dispatched 时 attempts + 1',
    run: () => {
      const p = project([
        created(),
        ev(2, 'task.status_changed', { taskId: 'T1', from: 'pending', to: 'ready', cause: 'deps_met', note: null }),
        ev(3, 'task.status_changed', { taskId: 'T1', from: 'ready', to: 'reserved', cause: 'scheduled', note: null }),
        ev(4, 'task.status_changed', { taskId: 'T1', from: 'reserved', to: 'dispatched', cause: 'delivered', note: null }),
      ])
      const t = p.tasks.get('T1')
      assert.equal(t?.status, 'dispatched')
      assert.equal(t?.readySince, at(2))
      assert.equal(t?.attempts, 1)
    },
  },
  {
    name: '回到 pending 清空 readySince',
    run: () => {
      const p = project([created(), ev(2, 'task.status_changed', { taskId: 'T2', from: 'ready', to: 'pending', cause: 'deps_reopened', note: null })])
      assert.equal(p.tasks.get('T2')?.readySince, null)
      assert.equal(p.tasks.get('T2')?.status, 'pending')
    },
  },
  {
    name: '重新派发再加一次 attempts',
    run: () => {
      const p = project([
        created(),
        ev(2, 'task.status_changed', { taskId: 'T2', from: 'ready', to: 'reserved', cause: 'scheduled', note: null }),
        ev(3, 'task.status_changed', { taskId: 'T2', from: 'reserved', to: 'dispatched', cause: 'delivered', note: null }),
        ev(4, 'task.status_changed', { taskId: 'T2', from: 'dispatched', to: 'ready', cause: 'dispatch_failed', note: null }),
        ev(5, 'task.status_changed', { taskId: 'T2', from: 'ready', to: 'reserved', cause: 'scheduled', note: null }),
        ev(6, 'task.status_changed', { taskId: 'T2', from: 'reserved', to: 'dispatched', cause: 'delivered', note: null }),
      ])
      assert.equal(p.tasks.get('T2')?.attempts, 2)
      assert.equal(p.tasks.get('T2')?.readySince, at(4))
    },
  },
  {
    name: '非法转换抛错',
    run: () => throwsAt(2, [created(), ev(2, 'task.status_changed', { taskId: 'T1', from: 'pending', to: 'running', cause: 'first_turn', note: null })]),
  },
  {
    name: 'from 与当前状态不符抛错',
    run: () => throwsAt(2, [created(), ev(2, 'task.status_changed', { taskId: 'T1', from: 'ready', to: 'reserved', cause: 'scheduled', note: null })]),
  },
  {
    name: '不存在的任务抛错',
    run: () => throwsAt(2, [created(), ev(2, 'task.status_changed', { taskId: 'T9', from: 'ready', to: 'reserved', cause: 'scheduled', note: null })]),
  },

  // --- 指派 ------------------------------------------------------------------
  {
    name: '指派全流程：预留 → 派发 → 首次进展 → 后续进展 → 释放',
    run: () => {
      const reserved = assignment('X1', 'T2', {
        state: 'reserved',
        dispatchedAt: null,
        startedAt: null,
        lastProgressAt: null,
        tokensAtStart: null,
        lockedPaths: ['src/a.ts'],
      })
      const p = project([
        created(),
        ev(2, 'assignment.reserved', { assignment: reserved }),
        ev(3, 'assignment.dispatched', { assignmentId: 'X1', topicId: 'topic-a', sessionId: 'S1', route: 'create', sessionTokens: null }),
        ev(4, 'assignment.progress', { assignmentId: 'X1', at: at(4), sessionTokens: 1000 }),
        ev(5, 'assignment.progress', { assignmentId: 'X1', at: at(5), sessionTokens: 5000 }),
      ])
      const a = p.assignments.get('X1')
      assert.equal(a?.state, 'running')
      assert.equal(a?.topicId, 'topic-a')
      assert.equal(a?.branch, null)
      assert.equal(a?.sessionId, 'S1')
      assert.equal(a?.dispatchedAt, at(3))
      assert.equal(a?.startedAt, at(4))
      assert.equal(a?.lastProgressAt, at(5))
      assert.equal(a?.tokensAtStart, 1000)
      assert.deepEqual(a?.lockedPaths, ['src/a.ts'])
      const released = project([ev(6, 'assignment.released', { assignmentId: 'X1', reason: 'done' })], p)
      assert.equal(released.assignments.get('X1')?.state, 'released')
    },
  },
  {
    name: '指派分支在进度和释放后保留，分批重放与完整重放一致',
    run: () => {
      const branch = 'task/P1-2-work'
      const events = [
        created(),
        ev(2, 'assignment.reserved', { assignment: assignment('X1', 'T2', { state: 'reserved' }) }),
        ev(3, 'assignment.dispatched', {
          assignmentId: 'X1', topicId: 'topic-a', sessionId: 'S1', route: 'create', sessionTokens: null, branch,
        }),
        ev(4, 'assignment.progress', { assignmentId: 'X1', at: at(4), sessionTokens: 1000 }),
        ev(5, 'assignment.released', { assignmentId: 'X1', reason: 'done' }),
      ]
      let state = project(events.slice(0, 2))
      for (const event of events.slice(2)) {
        state = project([event], state)
        assert.equal(state.assignments.get('X1').branch, branch)
      }
      assert.deepEqual(state, project(events))
    },
  },
  {
    name: '首次进展没有 token 读数时 tokensAtStart 留空，下一次再记',
    run: () => {
      const p = project([
        created(),
        ev(2, 'assignment.reserved', { assignment: assignment('X1', 'T2', { state: 'dispatched', startedAt: null, tokensAtStart: null }) }),
        ev(3, 'assignment.progress', { assignmentId: 'X1', at: at(3), sessionTokens: null }),
        ev(4, 'assignment.progress', { assignmentId: 'X1', at: at(4), sessionTokens: 700 }),
      ])
      const a = p.assignments.get('X1')
      assert.equal(a?.startedAt, at(3))
      assert.equal(a?.tokensAtStart, 700)
    },
  },
  {
    name: '重复的 assignmentId 抛错',
    run: () =>
      throwsAt(3, [
        created(),
        ev(2, 'assignment.reserved', { assignment: assignment('X1', 'T2', { state: 'reserved' }) }),
        ev(3, 'assignment.reserved', { assignment: assignment('X1', 'T2', { state: 'reserved' }) }),
      ]),
  },
  {
    name: '不是 reserved 的指派不能派发',
    run: () =>
      throwsAt(3, [
        created(),
        ev(2, 'assignment.reserved', { assignment: assignment('X1', 'T2', { state: 'running' }) }),
        ev(3, 'assignment.dispatched', { assignmentId: 'X1', topicId: 't', sessionId: 's', route: 'reuse', sessionTokens: null }),
      ]),
  },
  {
    name: '已释放的指派不能再有进展，也不能再释放',
    run: () => {
      const base = project([
        created(),
        ev(2, 'assignment.reserved', { assignment: assignment('X1', 'T2', { state: 'reserved' }) }),
        ev(3, 'assignment.released', { assignmentId: 'X1', reason: 'cancelled' }),
      ])
      throwsAt(4, [ev(4, 'assignment.progress', { assignmentId: 'X1', at: at(4), sessionTokens: null })], base)
      throwsAt(4, [ev(4, 'assignment.released', { assignmentId: 'X1', reason: 'cancelled' })], base)
    },
  },

  // --- 收件箱 ----------------------------------------------------------------
  {
    name: '收件箱条目加入与解决',
    run: () => {
      const p = project([created(), ev(2, 'inbox.item_added', { item: inboxItem('I1') }), ev(3, 'inbox.item_resolved', { itemId: 'I1', resolution: 'approve' })])
      assert.equal(p.inbox.get('I1')?.resolvedAt, at(3))
    },
  },
  {
    name: '重复解决抛错',
    run: () =>
      throwsAt(4, [
        created(),
        ev(2, 'inbox.item_added', { item: inboxItem('I1') }),
        ev(3, 'inbox.item_resolved', { itemId: 'I1', resolution: 'approve' }),
        ev(4, 'inbox.item_resolved', { itemId: 'I1', resolution: 'approve' }),
      ]),
  },
  {
    name: '重复加入同一条目抛错',
    run: () => throwsAt(3, [created(), ev(2, 'inbox.item_added', { item: inboxItem('I1') }), ev(3, 'inbox.item_added', { item: inboxItem('I1') })]),
  },
]

for (const c of CASES) {
  test(`投影：${c.name}`, ruleOptions('plan-projection'), c.run)
}
