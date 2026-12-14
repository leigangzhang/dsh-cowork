/**
 * inbox-resolve 变异补齐：缺失任务/计划、非 suspect/blocked 状态、无 live assignment、
 * 审批缺宿主/审批信息/会话、空操作的投递守卫、status_changed 的 note。
 * 规则见 src/domains/plan/inbox-resolve.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { InboxResolveError, createInboxResolver, createOrchestrator, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { contract } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')

const START = '2026-12-05T06:00:00.000Z'
const END = '2026-12-05T06:30:00.000Z'
const SESSION = 'mem-session-1'
const TOPIC = { topicId: 'topic-1', sessionId: SESSION }

function draft(review) {
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'], reviewPolicy: review })
  return {
    goal: '收件箱',
    features: [{ featureId: 'F1', title: 'F1', dependsOn: [], ownedScope: ['src/'] }],
    tasks: [{ taskId: 'T1', featureId: 'F1', title: 'Task T1', dependsOn: [], contract: c }],
  }
}

async function world(options = {}) {
  const ports = createMemoryPorts(START)
  let a = 0
  let m = 0
  let i = 0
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
    newInboxItemId: () => `I${++i}`,
  })
  const imported = await store.importPlan({ draft: draft(options.review ?? 'independent'), sourceRef: 'x' })
  assert.ok(imported.planId !== null)
  if (options.dispatch ?? true) {
    await store.setPlanStatus(imported.planId, 'approved', 'approved')
    await store.setPlanStatus(imported.planId, 'active', 'started')
    assert.equal((await orch.runRound()).dispatched.length, 1)
  }
  ports.clock.set(END)
  return { ports, store, orch, inbox: createInboxResolver({ projectId: 'proj', ports, store }) }
}

function item(itemId       , actions                  , extra                     = {})            {
  return {
    itemId,
    kind: 'alert',
    priority: 'high',
    title: 't',
    body: 'b',
    planId: 'plan-1',
    taskId: 'T1',
    msgId: null,
    actions: actions.map((actionId, n)              => ({ actionId, label: actionId, primary: n === 0 })),
    createdAt: START,
    resolvedAt: null,
    ...extra,
  }
}

async function addItem(ports            , entry          )                {
  await ports.events.append([{
    at: START,
    projectId: 'proj',
    type: 'inbox.item_added',
    actor: 'plugin',
    payload: { item: entry },
  }])
}

async function blocked(w      )                {
  const result = await w.orch.taskReport(TOPIC, { kind: 'blocked', taskId: 'T1', planRev: 1, body: '需要选接口' })
  assert.equal(result.inboxItemId, 'I1')
}

async function reviewFailed(w      )                {
  const result = await w.orch.taskReport(TOPIC, {
    kind: 'done',
    taskId: 'T1',
    planRev: 1,
    body: '完成',
    handoff: { summary: 's', head: null, changedPaths: [], commands: [], openQuestions: [], outputs: [] },
  })
  assert.equal(result.taskStatus, 'suspect')
  assert.equal(result.inboxItemId, 'I1')
}

async function releaseLive(w      )                {
  await w.ports.events.append([{
    at: START,
    projectId: 'proj',
    type: 'assignment.released',
    actor: 'watchdog',
    payload: { assignmentId: 'A1', reason: 'session_lost' },
  }])
}

async function resolveEvents(w      , input                                                    )                         {
  const head = await w.ports.events.head()
  assert.deepEqual(await w.inbox.resolve(input), { ok: true })
  return [...(await w.ports.events.read(head))]
}

async function rejects(w      , input                                                    , code       )                {
  await assert.rejects(w.inbox.resolve(input), (error        ) => error instanceof InboxResolveError && error.code === code)
}

test('resolve：批准时计划不存在 → illegal_state', async () => {
  const w = await world({ dispatch: false })
  await addItem(w.ports, item('P9', ['approve'], { kind: 'plan-approval', planId: 'P-missing', taskId: null }))
  await rejects(w, { itemId: 'P9', actionId: 'approve' }, 'illegal_state')
})

test('resolve：计划已 approved 时批准只做 approved → active', async () => {
  const w = await world({ dispatch: false })
  await w.store.setPlanStatus('plan-1', 'approved', 'ok')
  await addItem(w.ports, item('P1', ['approve'], { kind: 'plan-approval', planId: 'plan-1', taskId: null }))
  const events = await resolveEvents(w, { itemId: 'P1', actionId: 'approve' })
  assert.deepEqual(
    events.map((event) => event.type === 'plan.status_changed'
      ? `${event.payload.from}>${event.payload.to}`
      : event.type),
    ['inbox.item_resolved', 'approved>active'],
 )
})

test('resolve：回复的任务不存在 → illegal_state', async () => {
  const w = await world()
  await addItem(w.ports, item('I9', ['answer'], { taskId: 'T-missing' }))
  await rejects(w, { itemId: 'I9', actionId: 'answer', note: '好' }, 'illegal_state')
})

test('resolve：任务不是 blocked 时回复只关闭条目，不写状态转换', async () => {
  const w = await world()
  await addItem(w.ports, item('I2', ['answer']))
  const events = await resolveEvents(w, { itemId: 'I2', actionId: 'answer', note: '收到' })
  assert.deepEqual(events.map((event) => event.type), ['inbox.item_resolved'])
})

test('resolve：回复时没有 live assignment → 只写 blocked → running，不投递', async () => {
  const w = await world()
  await blocked(w)
  await releaseLive(w)
  const prompts            = []
  w.ports.sessions.prompt = async (prompt) => {
    prompts.push(prompt)
    return 'host-1'
  }
  const events = await resolveEvents(w, { itemId: 'I1', actionId: 'answer', note: '用 v2' })
  assert.deepEqual(events.map((event) => event.type), ['inbox.item_resolved', 'task.status_changed'])
  assert.deepEqual(prompts, [])
})

test('resolve：回复时 live assignment 没有会话 → 不投递', async () => {
  const w = await world()
  await blocked(w)
  await w.ports.events.append([{
    at: START,
    projectId: 'proj',
    type: 'assignment.reserved',
    actor: 'plugin',
    payload: {
      assignment: {
        assignmentId: 'A2', taskId: 'T1', topicId: null, sessionId: null, documentId: null,
        state: 'reserved', lockedPaths: [], reservedAt: START, dispatchedAt: null, startedAt: null,
        leaseUntil: START,
        deadlines: { dispatchToStartMinutes: 5, heartbeatMinutes: 15, startToDoneMinutes: 180, reportGraceMinutes: 10 },
        lastProgressAt: null, stalls: 0, resets: 0, tokensAtStart: null, tokensAtEnd: null, releasedAt: null,
      },
    },
  }])
  const prompts            = []
  w.ports.sessions.prompt = async (prompt) => {
    prompts.push(prompt)
    return 'host-1'
  }
  const events = await resolveEvents(w, { itemId: 'I1', actionId: 'answer', note: '用 v2' })
  assert.deepEqual(events.map((event) => event.type), ['inbox.item_resolved', 'task.status_changed'])
  assert.deepEqual(prompts, [])
})

test('resolve：取消的任务不存在 → illegal_state', async () => {
  const w = await world()
  await addItem(w.ports, item('I9', ['cancel'], { taskId: 'T-missing' }))
  await rejects(w, { itemId: 'I9', actionId: 'cancel' }, 'illegal_state')
})

test('resolve：已 done 的任务不能取消或重新派发 → illegal_state', async () => {
  const w = await world({ review: 'none' })
  await reviewFailed(w)
  await resolveEvents(w, { itemId: 'I1', actionId: 'accept' })
  await addItem(w.ports, item('W9', ['cancel', 'requeue']))
  await rejects(w, { itemId: 'W9', actionId: 'cancel' }, 'illegal_state')
  await rejects(w, { itemId: 'W9', actionId: 'requeue' }, 'illegal_state')
})

test('resolve：取消时没有 live assignment → 不释放、不投递', async () => {
  const w = await world()
  await blocked(w)
  await releaseLive(w)
  const prompts            = []
  w.ports.sessions.prompt = async (prompt) => {
    prompts.push(prompt)
    return 'host-1'
  }
  const events = await resolveEvents(w, { itemId: 'I1', actionId: 'cancel' })
  assert.deepEqual(
    events.map((event) => event.type === 'task.status_changed' ? `${event.payload.from}>${event.payload.to}` : event.type),
    ['inbox.item_resolved', 'blocked>cancelled'],
 )
  assert.deepEqual(prompts, [])
})

test('resolve：重新派发的任务不存在 → illegal_state', async () => {
  const w = await world()
  await addItem(w.ports, item('I9', ['requeue'], { taskId: 'T-missing' }))
  await rejects(w, { itemId: 'I9', actionId: 'requeue' }, 'illegal_state')
})

test('resolve：不评审接受时没有 live assignment → done 但不释放', async () => {
  const w = await world({ review: 'none' })
  await reviewFailed(w)
  await releaseLive(w)
  const events = await resolveEvents(w, { itemId: 'I1', actionId: 'accept' })
  assert.deepEqual(events.map((event) => event.type), [
    'inbox.item_resolved',
    'task.status_changed',
    'task.status_changed',
    'task.status_changed',
  ])
})

test('resolve：不是 suspect 的任务不能退回修改 → illegal_state', async () => {
  const w = await world()
  await addItem(w.ports, item('I2', ['revise']))
  await rejects(w, { itemId: 'I2', actionId: 'revise', note: '改' }, 'illegal_state')
})

test('resolve：退回修改时没有 live assignment → 不投递', async () => {
  const w = await world()
  await reviewFailed(w)
  await releaseLive(w)
  const prompts            = []
  w.ports.sessions.prompt = async (prompt) => {
    prompts.push(prompt)
    return 'host-1'
  }
  const events = await resolveEvents(w, { itemId: 'I1', actionId: 'revise', note: '补 HEAD' })
  assert.deepEqual(events.map((event) => event.type), ['inbox.item_resolved', 'task.status_changed'])
  assert.deepEqual(prompts, [])
})

test('resolve：status_changed 的 note 用原话，空意见写 null', async () => {
  const w = await world()
  await blocked(w)
  const answered = await resolveEvents(w, { itemId: 'I1', actionId: 'answer', note: '用 v2 接口' })
  const answerStatus = answered.find((event) => event.type === 'task.status_changed')
  assert.ok(answerStatus?.type === 'task.status_changed')
  assert.equal(answerStatus.payload.note, '用 v2 接口')
})

test('resolve：退回修改不写意见时 status_changed.note 为 null', async () => {
  const w = await world()
  await reviewFailed(w)
  const events = await resolveEvents(w, { itemId: 'I1', actionId: 'revise' })
  const status = events.find((event) => event.type === 'task.status_changed')
  assert.ok(status?.type === 'task.status_changed')
  assert.equal(status.payload.note, null)
})

test('resolve：无事件的 action 不向宿主投递 undefined', async () => {
  const w = await world()
  await addItem(w.ports, item('I2', ['open_session']))
  const prompts            = []
  w.ports.sessions.prompt = async (prompt) => {
    prompts.push(prompt)
    return 'host-1'
  }
  await resolveEvents(w, { itemId: 'I2', actionId: 'open_session' })
  assert.deepEqual(prompts, [])
})

async function approvalItem(w      , overrides                     = {})                {
  w.ports.sessions.approvalSignal({ kind: 'asked', sessionId: SESSION, requestId: 'R1', at: START, tool: 'bash', command: 'node x.mjs' })
  await addItem(w.ports, item('P1', ['allow_once', 'reject'], {
    kind: 'approval',
    taskId: null,
    sessionId: SESSION,
    approval: { requestId: 'R1', tool: 'bash', command: 'node x.mjs' },
    ...overrides,
  }))
}

test('resolve：宿主不支持审批时 → illegal_state', async () => {
  const w = await world()
  await approvalItem(w)
  Object.defineProperty(w.ports.sessions, 'decideApproval', { value: undefined, configurable: true })
  await rejects(w, { itemId: 'P1', actionId: 'allow_once' }, 'illegal_state')
})

test('resolve：条目缺审批信息时 → illegal_state', async () => {
  const w = await world()
  await approvalItem(w, { approval: undefined })
  await rejects(w, { itemId: 'P1', actionId: 'reject' }, 'illegal_state')
})

test('resolve：条目缺会话时 → illegal_state', async () => {
  const w = await world()
  await approvalItem(w, { sessionId: null })
  await rejects(w, { itemId: 'P1', actionId: 'allow_once' }, 'illegal_state')
})
