/**
 * 对账：watchdogLedger 的表格用例 + createReconciler 的集成用例（内存端口 + 真实 PlanStore + 编排器派发）。
 * 规则正文见 src/domains/plan/reconcile.ts 的文件头。期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createOrchestrator, createPlanStore, createReconciler, watchdogLedger } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { assignment, contract } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('reconcile')
const START = '2026-12-05T06:00:00.000Z'
const at = (min) => new Date(Date.parse(START) + min * 60_000).toISOString()

// ---------------------------------------------------------------------------
// watchdogLedger
// ---------------------------------------------------------------------------

let seq = 0
function signal(
  min,
  action,
  key,
  extra = {},
) {
  return {
    seq: ++seq,
    at: at(min),
    projectId: 'proj',
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: 'stalled',
      taskId: 'T1',
      assignmentId: extra.assignmentId ?? 'X1',
      evidence: 'e',
      key,
      action,
      sessionId: extra.sessionId === undefined ? 'S1' : extra.sessionId,
      dryRun: extra.dryRun ?? false,
      inboxItemId: extra.inboxItemId ?? null,
    },
  }
}

function inboxItem(itemId, resolvedAt) {
  return {
    itemId,
    kind: 'alert',
    priority: 'high',
    title: 't',
    body: 'b',
    planId: 'P1',
    taskId: 'T1',
    msgId: null,
    actions: [],
    createdAt: START,
    resolvedAt,
  }
}

const X1 = assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: null })
const EMPTY = { openQueries: [], injections: [], handledKeys: [] }

const LEDGER = [
  { name: '没有信号', input: {}, expect: EMPTY },
  {
    name: '状态询问：记为未回应的询问和一次注入',
    input: { events: [signal(1, 'status_query', 'stalled:X1')] },
    expect: { openQueries: [{ assignmentId: 'X1', at: at(1) }], injections: [{ sessionId: 'S1', at: at(1) }], handledKeys: [] },
  },
  {
    name: '询问之后有进展：询问已回应，注入仍计入',
    input: {
      events: [signal(1, 'status_query', 'stalled:X1')],
      assignments: [assignment('X1', 'T1', { sessionId: 'S1', lastProgressAt: at(1) })],
    },
    expect: { openQueries: [], injections: [{ sessionId: 'S1', at: at(1) }], handledKeys: [] },
  },
  {
    name: 'assignment 已 released：询问作废',
    input: {
      events: [signal(1, 'status_query', 'stalled:X1')],
      assignments: [assignment('X1', 'T1', { sessionId: 'S1', state: 'released' })],
    },
    expect: { openQueries: [], injections: [{ sessionId: 'S1', at: at(1) }], handledKeys: [] },
  },
  {
    name: '同一 assignment 询问两次：只留最晚一条',
    input: { events: [signal(1, 'status_query', 'stalled:X1'), signal(20, 'status_query', 'silent_idle:X1')] },
    expect: {
      openQueries: [{ assignmentId: 'X1', at: at(20) }],
      injections: [
        { sessionId: 'S1', at: at(1) },
        { sessionId: 'S1', at: at(20) },
      ],
      handledKeys: [],
    },
  },
  {
    name: '补发 policies：计入注入和已处理',
    input: { events: [signal(2, 'resend_policies', 'policies_behind:X1@2')] },
    expect: { openQueries: [], injections: [{ sessionId: 'S1', at: at(2) }], handledKeys: ['policies_behind:X1@2'] },
  },
  {
    name: '告警条目未关闭：已处理；已关闭：不算',
    input: {
      events: [signal(1, 'alert', 'overrun:X1', { inboxItemId: 'I1' }), signal(2, 'alert', 'approval_pending:X1', { inboxItemId: 'I2' })],
      inbox: [inboxItem('I1', null), inboxItem('I2', at(3))],
    },
    expect: { openQueries: [], injections: [], handledKeys: ['overrun:X1'] },
  },
  {
    name: 'dry-run 的告警（没有条目）也算已处理，避免重复记信号',
    input: { dryRun: true, events: [signal(1, 'alert', 'overrun:X1', { dryRun: true, inboxItemId: null })] },
    expect: { openQueries: [], injections: [], handledKeys: ['overrun:X1'] },
  },
  {
    name: 'dry-run 的询问同样计入',
    input: { dryRun: true, events: [signal(1, 'status_query', 'stalled:X1', { dryRun: true })] },
    expect: { openQueries: [{ assignmentId: 'X1', at: at(1) }], injections: [{ sessionId: 'S1', at: at(1) }], handledKeys: [] },
  },
  {
    name: 'mark_suspect、reclaim 不进 ledger；其他事件忽略',
    input: {
      events: [
        signal(1, 'mark_suspect', 'stalled:X1', { inboxItemId: 'I1' }),
        signal(2, 'reclaim', 'lost_session:X1'),
        { seq: ++seq, at: at(3), projectId: 'proj', type: 'timer.cleared', actor: 'plugin', payload: { timerId: 'w' } },
      ],
      inbox: [inboxItem('I1', null)],
    },
    expect: EMPTY,
  },
  {
    name: 'handledKeys 去重，按首次出现的顺序',
    input: {
      events: [
        signal(1, 'resend_policies', 'policies_behind:X1@2'),
        signal(2, 'alert', 'overrun:X1', { inboxItemId: null }),
        signal(30, 'resend_policies', 'policies_behind:X1@2'),
      ],
    },
    expect: {
      openQueries: [],
      injections: [
        { sessionId: 'S1', at: at(1) },
        { sessionId: 'S1', at: at(30) },
      ],
      handledKeys: ['policies_behind:X1@2', 'overrun:X1'],
    },
  },
]

for (const c of LEDGER) {
  test(`对账 ledger：${c.name}`, opts, () => {
    assert.deepEqual(watchdogLedger({ events: [], assignments: [X1], inbox: [], dryRun: false, ...c.input }), c.expect)
  })
}

// ---------------------------------------------------------------------------
// createReconciler
// ---------------------------------------------------------------------------

async function world(readOnly = false)                 {
  const ports = createMemoryPorts(START)
  let i = 0
  let a = 0
  let m = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => 'plan-1' })
  const orch = createOrchestrator({
    projectId: 'proj',
    ports,
    store,
    topics: new FakeTopicDirectory(),
    masterSessionId: 'S-master',
    params: {
      maxActiveTopics: 3,
      blackoutWindows: [],
      utcOffsetMinutes: 480,
      deadlines: DEFAULT_RUN_PARAMS.deadlines,
      rotation: DEFAULT_RUN_PARAMS.rotation,
      safetyMarginTokens: 20_000,
    },
    newAssignmentId: () => `A${++a}`,
    newMsgId: () => `M${++m}`,
    newInboxItemId: () => `I-orch-${++i}`,
  })
  const { policiesRev: _p, ...c } = contract({ inScope: readOnly ? [] : ['src/'] })
  const draft            = {
    goal: '对账',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'Task T1', dependsOn: [], contract: c }],
  }
  const r = await store.importPlan({ draft, sourceRef: 'x' })
  assert.ok(r.planId !== null)
  await store.setPlanStatus(r.planId, 'approved', 'approved')
  await store.setPlanStatus(r.planId, 'active', 'started')
  const round = await orch.runRound()
  assert.equal(round.dispatched.length, 1)
  let n = 0
  const rec = createReconciler({ projectId: 'proj', ports, store, newInboxItemId: () => `I${++n}` })
  return { ports, store, rec }
}

const SESSION = 'mem-session-1'

function brief(events                       )           {
  return events.map((e) => {
    if (e.type === 'watchdog.signal') return `signal:${e.payload.kind}:${e.payload.action}:${e.payload.dryRun ? 'dry' : 'live'}:${e.payload.inboxItemId ?? '-'}`
    if (e.type === 'task.status_changed') return `${e.payload.taskId}:${e.payload.from}>${e.payload.to}:${e.payload.cause}`
    if (e.type === 'assignment.released') return `released:${e.payload.assignmentId}:${e.payload.reason}`
    if (e.type === 'inbox.item_added') return `inbox:${e.payload.item.itemId}`
    return e.type
  })
}

async function step(w      , minutesFromStart       , dryRun = false)                                                             {
  w.ports.clock.set(at(minutesFromStart))
  const head = await w.ports.events.head()
  await w.rec.reconcile({ dryRun })
  const raw = await w.ports.events.read(head)
  return { events: brief(raw), raw }
}

function sessionInbox(w      )                                            {
  const s = w.ports.sessions.sessions.get(SESSION)
  assert.ok(s !== undefined)
  return s.inbox
}

function addedItem(raw                       )            {
  const e = raw.find((x) => x.type === 'inbox.item_added')
  assert.ok(e !== undefined && e.type === 'inbox.item_added')
  return e.payload.item
}

test('对账：投递 6 分钟没开工 → 记信号并 steer 一条状态询问', opts, async () => {
  const w = await world()
  const r = await step(w, 6)
  assert.deepEqual(r.events, ['signal:stale_dispatch:status_query:live:-'])
  const sig = r.raw[0]
  assert.ok(sig !== undefined && sig.type === 'watchdog.signal')
  assert.equal(sig.actor, 'watchdog')
  assert.equal(sig.at, at(6))
  assert.equal(sig.payload.key, 'stale_dispatch:A1')
  assert.equal(sig.payload.sessionId, SESSION)
  assert.equal(sig.payload.assignmentId, 'A1')
  const last = sessionInbox(w).at(-1)
  assert.equal(last?.mode, 'steer')
  assert.equal(last?.text, '【状态询问】T1：看门狗发现 stale_dispatch。请调用 cowork_task_report 报告当前状态（progress / blocked / done）。')
})

test('对账：dry-run 只记信号，不注入', opts, async () => {
  const w = await world()
  const before = sessionInbox(w).length
  const r = await step(w, 6, true)
  assert.deepEqual(r.events, ['signal:stale_dispatch:status_query:dry:-'])
  assert.equal(sessionInbox(w).length, before)
})

test('对账：询问后 5 分钟不重复询问；10 分钟仍无回应 → suspect 并进收件箱', opts, async () => {
  const w = await world()
  await step(w, 6)
  assert.deepEqual((await step(w, 11)).events, [])
  const r = await step(w, 16)
  assert.deepEqual(r.events, ['signal:stale_dispatch:mark_suspect:live:I1', 'T1:dispatched>suspect:lease_expired', 'inbox:I1'])
  const item = addedItem(r.raw)
  assert.equal(item.kind, 'alert')
  assert.equal(item.priority, 'high')
  assert.ok(item.title.startsWith('T1 疑似停滞：'))
  assert.equal(item.sessionId, SESSION)
  assert.equal(item.planId, 'plan-1')
  assert.equal(item.createdAt, at(16))
  assert.deepEqual(
    item.actions.map((x) => [x.actionId, x.label, x.primary]),
    [
      ['requeue', '重新派发', true],
      ['cancel', '取消任务', false],
    ],
 )
  assert.deepEqual((await step(w, 40)).events, [])
})

test('对账：写任务的会话丢失 → 释放租约、suspect、收件箱', opts, async () => {
  const w = await world()
  await w.ports.sessions.archiveSession(SESSION)
  const r = await step(w, 1)
  assert.deepEqual(r.events, ['signal:lost_session:reclaim:live:I1', 'released:A1:session_lost', 'T1:dispatched>suspect:session_lost', 'inbox:I1'])
  assert.ok(addedItem(r.raw).title.startsWith('T1 会话丢失：'))
  assert.deepEqual((await step(w, 2)).events, [])
})

test('对账：只读任务的会话丢失 → 释放租约、回到 ready，不进收件箱', opts, async () => {
  const w = await world(true)
  await w.ports.sessions.archiveSession(SESSION)
  const r = await step(w, 1)
  assert.deepEqual(r.events, ['signal:lost_session:reclaim:live:-', 'released:A1:session_lost', 'T1:dispatched>ready:session_lost'])
})

test('对账：审批挂起 3 分钟 → 收件箱带会话入口；关闭前不重复，关闭后仍挂起再告警', opts, async () => {
  const w = await world()
  const s = w.ports.sessions.sessions.get(SESSION)
  assert.ok(s !== undefined)
  w.ports.sessions.sessions.set(SESSION, { ...s, running: true, pendingApprovalSince: at(1) })
  const r = await step(w, 4)
  assert.deepEqual(r.events, ['signal:approval_pending:alert:live:I1', 'inbox:I1'])
  const item = addedItem(r.raw)
  assert.ok(item.title.startsWith('T1 审批挂起：'))
  assert.equal(item.sessionId, SESSION)
  assert.deepEqual(item.actions.map((x) => [x.actionId, x.label, x.primary]), [['open_session', '打开会话', true]])
  assert.deepEqual((await step(w, 30)).events, [])
  await w.ports.events.append([
    { at: at(31), projectId: 'proj', type: 'inbox.item_resolved', actor: 'user', payload: { itemId: 'I1', resolution: 'dismissed' } },
  ])
  assert.deepEqual((await step(w, 32)).events, ['signal:approval_pending:alert:live:I2', 'inbox:I2'])
})

test('对账：policies 更新 → 补发一次', opts, async () => {
  const w = await world()
  await w.ports.events.append([
    {
      at: at(1),
      projectId: 'proj',
      type: 'plan.policy_changed',
      actor: 'master',
      payload: {
        planId: 'plan-1',
        rev: 2,
        policiesRev: 1,
        added: { policyId: 'p1', text: '不要改 docs/', enforcedBy: null, createdAt: at(1) },
        removedPolicyId: null,
      },
    },
  ])
  const r = await step(w, 2)
  assert.deepEqual(r.events, ['signal:policies_behind:resend_policies:live:-'])
  assert.equal(sessionInbox(w).at(-1)?.text, '【规则更新】policies rev 1：\n- 不要改 docs/')
  assert.equal(sessionInbox(w).at(-1)?.mode, 'steer')
  assert.deepEqual((await step(w, 3)).events, [])
})

test('对账：写入的每条事件都推给面板，返回 findings', opts, async () => {
  const w = await world()
  const published = w.ports.publisher.published.length
  w.ports.clock.set(at(6))
  const report = await w.rec.reconcile({ dryRun: false })
  assert.equal(report.dryRun, false)
  assert.deepEqual(
    report.findings.map((f) => f.key),
    ['stale_dispatch:A1'],
 )
  assert.equal(w.ports.publisher.published.length, published + 1)
})

test('对账：注入失败不中断，信号已记下', opts, async () => {
  const w = await world()
  w.ports.sessions.prompt = async () => {
    throw new Error('宿主拒绝')
  }
  const r = await step(w, 6)
  assert.deepEqual(r.events, ['signal:stale_dispatch:status_query:live:-'])
})

test('对账：审批挂起且宿主给出请求内容 → 审批条目，可允许一次或拒绝', opts, async () => {
  const w = await world()
  const s = w.ports.sessions.sessions.get(SESSION)
  assert.ok(s !== undefined)
  w.ports.sessions.sessions.set(SESSION, {
    ...s, running: true, pendingApprovalSince: at(1),
    pendingApproval: { requestId: 'R1', tool: 'bash', command: 'node x.mjs' },
  })
  const r = await step(w, 4)
  const item = addedItem(r.raw)
  assert.equal(item.kind, 'approval')
  assert.deepEqual(item.approval, { requestId: 'R1', tool: 'bash', command: 'node x.mjs' })
  assert.deepEqual(item.actions.map((x) => [x.actionId, x.label, x.primary]), [
    ['allow_once', '允许一次', true], ['reject', '拒绝', false], ['open_session', '打开会话', false],
  ])
})
