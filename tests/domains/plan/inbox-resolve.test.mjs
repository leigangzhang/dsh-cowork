/**
 * 收件箱操作：内存端口 + 真实 PlanStore + 编排器。规则正文见 src/domains/plan/inbox-resolve.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { InboxResolveError, createInboxResolver, createOrchestrator, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { contract } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('inbox-resolve')
const START = '2026-12-05T06:00:00.000Z'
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

/** dispatch = true：计划批准并派发 T1（A1 → mem-session-1）；false：计划停在 draft。 */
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
  const r = await store.importPlan({ draft: draft(options.review ?? 'independent'), sourceRef: 'x' })
  assert.ok(r.planId !== null)
  if (options.dispatch ?? true) {
    await store.setPlanStatus(r.planId, 'approved', 'approved')
    await store.setPlanStatus(r.planId, 'active', 'started')
    assert.equal((await orch.runRound()).dispatched.length, 1)
  }
  ports.clock.set('2026-12-05T06:30:00.000Z')
  return { ports, store, orch, inbox: createInboxResolver({ projectId: 'proj', ports, store }) }
}

async function blocked(w      )                {
  const r = await w.orch.taskReport(TOPIC, { kind: 'blocked', taskId: 'T1', planRev: 1, body: '需要选接口' })
  assert.equal(r.inboxItemId, 'I1')
}

async function reviewFailed(w      )                {
  const r = await w.orch.taskReport(TOPIC, {
    kind: 'done',
    taskId: 'T1',
    planRev: 1,
    body: '完成',
    handoff: { summary: 's', head: null, changedPaths: [], commands: [], openQuestions: [], outputs: [] },
  })
  assert.equal(r.taskStatus, 'suspect')
  assert.equal(r.inboxItemId, 'I1')
}

function item(itemId       , kind                  , actions                  , extra                     = {})            {
  return {
    itemId,
    kind,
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

/** 看门狗把 T1 标为 suspect 并写收件箱「疑似停滞」（直接写事件，不依赖对账实现）。 */
async function watchdogSuspect(w      , releaseFirst = false)                {
  await w.ports.events.append([
    ...(releaseFirst
      ? [{ at: START, projectId: 'proj', type: 'assignment.released'        , actor: 'watchdog'        , payload: { assignmentId: 'A1', reason: 'session_lost'          } }]
      : []),
    { at: START, projectId: 'proj', type: 'task.status_changed', actor: 'watchdog', payload: { taskId: 'T1', from: 'dispatched', to: 'suspect', cause: 'lease_expired', note: null } },
    { at: START, projectId: 'proj', type: 'inbox.item_added', actor: 'watchdog', payload: { item: item('W1', 'alert', ['requeue', 'cancel'], { sessionId: SESSION }) } },
  ])
}

function brief(events                       )           {
  return events.map((e) => {
    if (e.type === 'inbox.item_resolved') return `resolved:${e.payload.itemId}:${e.payload.resolution}`
    if (e.type === 'task.status_changed') return `${e.payload.taskId}:${e.payload.from}>${e.payload.to}:${e.payload.cause}`
    if (e.type === 'assignment.released') return `released:${e.payload.assignmentId}:${e.payload.reason}`
    if (e.type === 'plan.status_changed') return `plan:${e.payload.from}>${e.payload.to}:${e.payload.reason}`
    return e.type
  })
}

async function resolve(w      , itemId       , actionId       , note        )                    {
  const head = await w.ports.events.head()
  const r = await w.inbox.resolve(note === undefined ? { itemId, actionId } : { itemId, actionId, note })
  assert.deepEqual(r, { ok: true })
  const written = await w.ports.events.read(head)
  for (const e of written) {
    assert.equal(e.actor, 'user')
    assert.equal(e.at, '2026-12-05T06:30:00.000Z')
  }
  return brief(written)
}

function lastPrompt(w      )                                             {
  return w.ports.sessions.sessions.get(SESSION)?.inbox.at(-1)
}

async function rejects(w      , input                                                    , code       )                {
  const head = await w.ports.events.head()
  const prompts = w.ports.sessions.sessions.get(SESSION)?.inbox.length
  await assert.rejects(w.inbox.resolve(input), (e        ) => e instanceof InboxResolveError && e.code === code)
  assert.equal(await w.ports.events.head(), head)
  assert.equal(w.ports.sessions.sessions.get(SESSION)?.inbox.length, prompts)
}

// --- 拒绝 ------------------------------------------------------------------

test('收件箱操作：条目不存在 → unknown_item', opts, async () => {
  const w = await world()
  await rejects(w, { itemId: 'nope', actionId: 'cancel' }, 'unknown_item')
})

test('收件箱操作：已关闭的条目 → already_resolved', opts, async () => {
  const w = await world()
  await blocked(w)
  await resolve(w, 'I1', 'cancel')
  await rejects(w, { itemId: 'I1', actionId: 'cancel' }, 'already_resolved')
})

test('收件箱操作：条目没有这个操作 → unknown_action', opts, async () => {
  const w = await world()
  await blocked(w)
  await rejects(w, { itemId: 'I1', actionId: 'accept' }, 'unknown_action')
})

test('收件箱操作：回复没有正文 → note_required', opts, async () => {
  const w = await world()
  await blocked(w)
  await rejects(w, { itemId: 'I1', actionId: 'answer', note: '  ' }, 'note_required')
  await rejects(w, { itemId: 'I1', actionId: 'answer' }, 'note_required')
})

test('收件箱操作：任务状态不允许 → illegal_state', opts, async () => {
  const w = await world()
  await blocked(w)
  await w.ports.events.append([
    { at: START, projectId: 'proj', type: 'inbox.item_added', actor: 'watchdog', payload: { item: item('W2', 'alert', ['accept']) } },
  ])
  await rejects(w, { itemId: 'W2', actionId: 'accept' }, 'illegal_state')
})

// --- 受阻 ------------------------------------------------------------------

test('收件箱操作：回复受阻 → blocked 回到 running，原话排队投给主题', opts, async () => {
  const w = await world()
  await blocked(w)
  assert.deepEqual(await resolve(w, 'I1', 'answer', '用 v2 接口'), ['resolved:I1:answer：用 v2 接口', 'T1:blocked>running:answered'])
  assert.deepEqual(lastPrompt(w) && { text: lastPrompt(w) .text, mode: lastPrompt(w) .mode }, { text: '【用户回复】T1：用 v2 接口', mode: 'queue' })
})

test('收件箱操作：取消任务 → 释放租约、cancelled，steer 通知主题停下', opts, async () => {
  const w = await world()
  await blocked(w)
  assert.deepEqual(await resolve(w, 'I1', 'cancel'), ['resolved:I1:cancel', 'released:A1:cancelled', 'T1:blocked>cancelled:cancelled'])
  assert.equal(lastPrompt(w)?.text, '【取消】T1：用户在收件箱取消了这个任务，请停止相关工作，不用再上报。')
  assert.equal(lastPrompt(w)?.mode, 'steer')
})

// --- 复核未过 --------------------------------------------------------------

test('收件箱操作：复核未过仍然接受（独立评审）→ 进评审', opts, async () => {
  const w = await world()
  await reviewFailed(w)
  assert.deepEqual(await resolve(w, 'I1', 'accept'), [
    'resolved:I1:accept',
    'T1:suspect>running:answered',
    'T1:running>reported:reported_done',
    'T1:reported>in_review:review_requested',
  ])
})

test('收件箱操作：复核未过仍然接受（不评审）→ done 并释放租约', opts, async () => {
  const w = await world({ review: 'none' })
  await reviewFailed(w)
  assert.deepEqual(await resolve(w, 'I1', 'accept'), [
    'resolved:I1:accept',
    'T1:suspect>running:answered',
    'T1:running>reported:reported_done',
    'T1:reported>done:accepted',
    'released:A1:done',
  ])
})

test('收件箱操作：退回修改 → running，意见排队投给主题', opts, async () => {
  const w = await world()
  await reviewFailed(w)
  assert.deepEqual(await resolve(w, 'I1', 'revise', '补上 HEAD'), ['resolved:I1:revise：补上 HEAD', 'T1:suspect>running:needs_revision'])
  assert.equal(lastPrompt(w)?.text, '【退回修改】T1：补上 HEAD')
  assert.equal(lastPrompt(w)?.mode, 'queue')
})

test('收件箱操作：退回修改不写意见 → 用默认提示', opts, async () => {
  const w = await world()
  await reviewFailed(w)
  assert.deepEqual(await resolve(w, 'I1', 'revise'), ['resolved:I1:revise', 'T1:suspect>running:needs_revision'])
  assert.equal(lastPrompt(w)?.text, '【退回修改】T1：请按复核意见修改后重新上报 done。')
})

// --- 看门狗告警 ------------------------------------------------------------

test('收件箱操作：疑似停滞重新派发 → 释放租约回 ready，下一轮重新派发', opts, async () => {
  const w = await world()
  await watchdogSuspect(w)
  assert.deepEqual(await resolve(w, 'W1', 'requeue'), ['resolved:W1:requeue', 'released:A1:requeued', 'T1:suspect>ready:requeued'])
  assert.equal(lastPrompt(w)?.mode, 'steer')
  assert.ok(lastPrompt(w)?.text.startsWith('【取消】T1：'))
  const round = await w.orch.runRound()
  assert.deepEqual(round.dispatched.map((d) => [d.taskId, d.assignmentId]), [['T1', 'A2']])
})

test('收件箱操作：会话已丢失时重新派发 → 不再释放、不投递', opts, async () => {
  const w = await world()
  await watchdogSuspect(w, true)
  const before = w.ports.sessions.sessions.get(SESSION)?.inbox.length
  assert.deepEqual(await resolve(w, 'W1', 'requeue'), ['resolved:W1:requeue', 'T1:suspect>ready:requeued'])
  assert.equal(w.ports.sessions.sessions.get(SESSION)?.inbox.length, before)
})

test('收件箱操作：打开会话只关闭条目', opts, async () => {
  const w = await world()
  await w.ports.events.append([
    { at: START, projectId: 'proj', type: 'inbox.item_added', actor: 'watchdog', payload: { item: item('W3', 'alert', ['open_session'], { sessionId: SESSION }) } },
  ])
  assert.deepEqual(await resolve(w, 'W3', 'open_session'), ['resolved:W3:open_session'])
})

// --- 计划批准 --------------------------------------------------------------

test('收件箱操作：批准计划 → draft → approved → active', opts, async () => {
  const w = await world({ dispatch: false })
  await w.ports.events.append([
    { at: START, projectId: 'proj', type: 'inbox.item_added', actor: 'plugin', payload: { item: item('P1', 'plan-approval', ['approve', 'open'], { taskId: null }) } },
  ])
  assert.deepEqual(await resolve(w, 'P1', 'approve'), ['resolved:P1:approve', 'plan:draft>approved:inbox_approved', 'plan:approved>active:inbox_approved'])
  const plan = (await w.store.snapshot()).plans.get('plan-1')
  assert.equal(plan?.status, 'active')
})

// --- 推送与容错 ------------------------------------------------------------

test('收件箱操作：写入的每条事件都推给面板', opts, async () => {
  const w = await world()
  await blocked(w)
  const before = w.ports.publisher.published.length
  await resolve(w, 'I1', 'cancel')
  assert.equal(w.ports.publisher.published.length, before + 3)
})

test('收件箱操作：投递失败不影响结果', opts, async () => {
  const w = await world()
  await blocked(w)
  w.ports.sessions.prompt = async () => {
    throw new Error('宿主拒绝')
  }
  assert.deepEqual(await resolve(w, 'I1', 'answer', '好'), ['resolved:I1:answer：好', 'T1:blocked>running:answered'])
})

// --- 1.10.0：权限审批 ---------------------------------------------------------

/** 会话挂起一条审批，并放一个 kind = approval 的收件箱条目。 */
async function approvalItem(w      )                {
  w.ports.sessions.approvalSignal({ kind: 'asked', sessionId: SESSION, requestId: 'R1', at: START, tool: 'bash', command: 'node x.mjs' })
  await w.ports.events.append([{
    at: START, projectId: 'proj', type: 'inbox.item_added', actor: 'watchdog',
    payload: {
      item: item('P1', 'approval', ['allow_once', 'reject', 'open_session'], {
        sessionId: SESSION, approval: { requestId: 'R1', tool: 'bash', command: 'node x.mjs' },
      }),
    },
  }])
}

for (const decision of ['allow_once', 'reject']        ) {
  test(`收件箱操作：审批 ${decision} → 决定交给宿主，条目记下处理结果`, opts, async () => {
    const w = await world()
    await approvalItem(w)
    assert.deepEqual(await resolve(w, 'P1', decision), [`resolved:P1:${decision}`])
    assert.deepEqual(w.ports.sessions.approvalDecisions, [{ sessionId: SESSION, requestId: 'R1', decision }])
    assert.deepEqual((await w.store.snapshot()).inbox.get('P1')?.resolution, { actionId: decision, note: null })
  })
}

test('收件箱操作：审批请求已在会话里处理过 → approval_gone，条目保持打开', opts, async () => {
  const w = await world()
  await approvalItem(w)
  w.ports.sessions.approvalSignal({ kind: 'decided', sessionId: SESSION, requestId: 'R1', at: START })
  await rejects(w, { itemId: 'P1', actionId: 'allow_once' }, 'approval_gone')
  assert.equal((await w.store.snapshot()).inbox.get('P1')?.resolvedAt, null)
})

test('收件箱操作：回复的原话记在处理结果里', opts, async () => {
  const w = await world()
  await blocked(w)
  await resolve(w, 'I1', 'answer', '放 docs/export.md')
  assert.deepEqual((await w.store.snapshot()).inbox.get('I1')?.resolution, { actionId: 'answer', note: '放 docs/export.md' })
})
