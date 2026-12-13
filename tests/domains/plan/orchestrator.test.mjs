/**
 * 编排器：内存端口 + 真实 PlanStore + 主题目录替身。规则正文见 src/domains/plan/orchestrator.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { IllegalTransitionError, TaskReportError, createOrchestrator, createPlanStore } = await import('../../../src/domains/plan/index.ts')
const { DEFAULT_RUN_PARAMS } = await import('../../../src/protocol/index.ts')
const { contract } = await import('../../fixtures/plan-builders.mjs')
const { FakeTopicDirectory } = await import('../../fixtures/plan-topics.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('orchestrator')
const START = '2026-12-05T06:00:00.000Z'

function world() {
  const ports = createMemoryPorts(START)
  let p = 0
  let a = 0
  let m = 0
  let i = 0
  const store = createPlanStore('proj', ports, { pathExists: () => true, newPlanId: () => `plan-${++p}` })
  const topics = new FakeTopicDirectory()
  const orch = createOrchestrator({
    projectId: 'proj',
    ports,
    store,
    topics,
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
  return { ports, store, topics, orch }
}

function fd(featureId       , extra                        = {})               {
  return { featureId, title: `Feature ${featureId}`, dependsOn: [], ownedScope: ['src/'], ...extra }
}
function td(taskId       , featureId       , extra                                                            = {})            {
  const { policiesRev: _p, ...c } = contract({ inScope: ['src/'], reviewPolicy: extra.review ?? 'independent' })
  return { taskId, featureId, title: `Task ${taskId}`, dependsOn: extra.dependsOn ?? [], contract: c }
}

async function activePlan(w      , draft          )                {
  const r = await w.store.importPlan({ draft, sourceRef: 'x' })
  assert.ok(r.planId !== null)
  await w.store.setPlanStatus(r.planId, 'approved', 'approved')
  await w.store.setPlanStatus(r.planId, 'active', 'started')
}

async function eventsAfter(w      , seq       )                                  {
  return w.ports.events.read(seq)
}

function brief(events                       )           {
  return events.map((e) => {
    if (e.type === 'task.status_changed') return `${e.payload.taskId}:${e.payload.from}>${e.payload.to}:${e.payload.cause}`
    if (e.type === 'assignment.dispatched') return `dispatched:${e.payload.assignmentId}:${e.payload.route}:${e.payload.topicId}:${e.payload.sessionId}`
    if (e.type === 'assignment.released') return `released:${e.payload.assignmentId}:${e.payload.reason}`
    if (e.type === 'feature.topic_bound') return `bound:${e.payload.featureId}:${e.payload.topicId}`
    if (e.type === 'assignment.reserved') return `reserved:${e.payload.assignment.assignmentId}`
    if (e.type === 'review.recorded') return `review:${e.payload.taskId}:${e.payload.verdict}`
    return e.type
  })
}

const SERIAL            = { goal: '串行', features: [fd('F1')], tasks: [td('T1', 'F1'), td('T2', 'F1', { dependsOn: ['T1'] })] }

test('编排器：第一轮新建主题与会话，种子是投递正文', opts, async () => {
  const w = world()
  await activePlan(w, SERIAL)
  const head = await w.ports.events.head()
  const report = await w.orch.runRound()
  assert.deepEqual(report.dispatched, [{ taskId: 'T1', assignmentId: 'A1', topicId: 'topic-1', sessionId: 'mem-session-1', route: 'create' }])
  assert.deepEqual(report.failed, [])
  assert.deepEqual(report.skipped, [{ taskId: 'T2', reason: 'deps_unmet' }])
  assert.deepEqual(brief(await eventsAfter(w, head)), [
    'T1:pending>ready:deps_met',
    'reserved:A1',
    'T1:ready>reserved:scheduled',
    'bound:F1:topic-1',
    'dispatched:A1:create:topic-1:mem-session-1',
    'T1:reserved>dispatched:delivered',
  ])
  const session = w.ports.sessions.sessions.get('mem-session-1')
  assert.equal(session.topicId, 'topic-1')
  assert.match(session.inbox[0] .text, /^【调度会话 S-master】任务 T1：Task T1\n/)
  assert.equal(w.topics.topics.get('topic-1')?.sessionId, 'mem-session-1')
  assert.equal(w.topics.topics.get('topic-1')?.title, 'Feature F1')
})

test('编排器：事件都推给面板，actor 与时间正确', opts, async () => {
  const w = world()
  await activePlan(w, SERIAL)
  const before = w.ports.publisher.published.length
  const head = await w.ports.events.head()
  await w.orch.runRound()
  const written = await eventsAfter(w, head)
  const pushed = w.ports.publisher.published.slice(before)
  assert.deepEqual(pushed.map((p) => (p.event.type === 'event' ? p.event.event.seq : -1)), written.map((e) => e.seq))
  for (const e of written) {
    assert.equal(e.actor, 'plugin')
    assert.equal(e.at, START)
  }
})

test('编排器：只给未绑定 Feature 的待调度任务打分', opts, async () => {
  const w = world()
  await activePlan(w, {
    goal: 'g',
    features: [fd('F1'), fd('F2', { topicId: 'X', ownedScope: ['web/'] })],
    tasks: [td('T1', 'F1'), td('T2', 'F2')],
  })
  w.topics.topics.set('X', { topicId: 'X', title: '主题 X', scope: '', ownedPaths: [], aliases: [], sessionId: 'S-X', archived: false })
  await w.orch.runRound()
  assert.deepEqual(w.topics.scored, ['T1'])
})

test('编排器：已绑定主题空闲 → 投递到现有会话（queue）', opts, async () => {
  const w = world()
  await activePlan(w, { goal: 'g', features: [fd('F1', { topicId: 'X' })], tasks: [td('T1', 'F1')] })
  const sessionId = await w.ports.sessions.createTopicSession({ topicId: 'X', title: '主题 X', seed: '起始' })
  w.topics.topics.set('X', { topicId: 'X', title: '主题 X', scope: '', ownedPaths: [], aliases: [], sessionId, archived: false })
  const report = await w.orch.runRound()
  assert.deepEqual(report.dispatched.map((d) => [d.route, d.topicId, d.sessionId]), [['reuse', 'X', sessionId]])
  const inbox = w.ports.sessions.sessions.get(sessionId) .inbox
  assert.equal(inbox.length, 2)
  assert.equal(inbox[1] .mode, 'queue')
  assert.match(inbox[1] .text, /^【调度会话 S-master】任务 T1/)
})

test('编排器：上下文超线 → 轮换到新会话，沿用主题标题', opts, async () => {
  const w = world()
  await activePlan(w, { goal: 'g', features: [fd('F1', { topicId: 'X' })], tasks: [td('T1', 'F1')] })
  w.topics.topics.set('X', { topicId: 'X', title: '主题 X', scope: '', ownedPaths: [], aliases: [], sessionId: 'S-old', archived: false })
  w.topics.runtimes.set('X', { topicId: 'X', running: false, pendingReview: false, contextTokens: 600_000, contextWindow: 1_000_000, inFlightPaths: [] })
  const head = await w.ports.events.head()
  const report = await w.orch.runRound()
  assert.deepEqual(report.dispatched, [{ taskId: 'T1', assignmentId: 'A1', topicId: 'X', sessionId: 'mem-session-1', route: 'rotate' }])
  assert.equal(w.topics.topics.get('X')?.sessionId, 'mem-session-1')
  assert.deepEqual(brief((await eventsAfter(w, head)).slice(3)), ['dispatched:A1:rotate:X:mem-session-1', 'T1:reserved>dispatched:delivered'])
})

test('编排器：投递失败 → 释放并退回 ready，下一轮可重试', opts, async () => {
  const w = world()
  await activePlan(w, SERIAL)
  w.topics.failCreate = true
  const head = await w.ports.events.head()
  const report = await w.orch.runRound()
  assert.deepEqual(report.dispatched, [])
  assert.deepEqual(report.failed, [{ taskId: 'T1', assignmentId: 'A1', error: '建主题失败' }])
  const tail = (await eventsAfter(w, head)).slice(3)
  assert.deepEqual(brief(tail), ['released:A1:dispatch_failed', 'T1:reserved>ready:dispatch_failed'])
  const change = tail[1]
  assert.ok(change.type === 'task.status_changed')
  assert.equal(change.payload.note, '建主题失败')
  w.topics.failCreate = false
  const again = await w.orch.runRound()
  assert.deepEqual(again.dispatched.map((d) => [d.taskId, d.assignmentId]), [['T1', 'A2']])
})

test('编排器：路由等待的任务原样报告', opts, async () => {
  const w = world()
  await activePlan(w, { goal: 'g', features: [fd('F1', { topicId: 'X' })], tasks: [td('T1', 'F1')] })
  w.topics.topics.set('X', { topicId: 'X', title: '主题 X', scope: '', ownedPaths: [], aliases: [], sessionId: 'S-X', archived: false })
  w.topics.runtimes.set('X', { topicId: 'X', running: true, pendingReview: false, contextTokens: 1, contextWindow: 1_000_000, inFlightPaths: [] })
  const report = await w.orch.runRound()
  assert.deepEqual(report.waiting, [{ taskId: 'T1', topicId: 'X', reason: 'busy' }])
  assert.deepEqual(report.dispatched, [])
})

test('编排器：上报 done → in_review，评审通过 → done 并放行下游', opts, async () => {
  const w = world()
  await activePlan(w, SERIAL)
  await w.orch.runRound()
  const sessionId = 'mem-session-1'
  const s = w.ports.sessions.sessions.get(sessionId)
  w.ports.sessions.sessions.set(sessionId, { ...s, totalTokens: 42_000 })
  const result = await w.orch.taskReport(
    { topicId: 'topic-1', sessionId },
    { kind: 'done', taskId: 'T1', planRev: 1, body: '完成', handoff: { summary: 's', head: 'abc', changedPaths: ['src/a.ts'], commands: [], openQuestions: [], outputs: [] } },
 )
  assert.equal(result.taskStatus, 'in_review')
  const progress = (await w.ports.events.read()).find((e) => e.type === 'assignment.progress')
  assert.ok(progress?.type === 'assignment.progress')
  assert.equal(progress.payload.sessionTokens, 42_000)
  assert.equal(progress.actor, 'topic')
  assert.deepEqual((await w.orch.runRound()).skipped, [{ taskId: 'T2', reason: 'deps_unmet' }])
  const head = await w.ports.events.head()
  await w.orch.recordReview('T1', 'pass', '')
  assert.deepEqual(brief(await eventsAfter(w, head)), ['review:T1:pass', 'T1:in_review>merge_ready:review_pass', 'T1:merge_ready>done:merged', 'released:A1:done'])
  const next = await w.orch.runRound()
  assert.deepEqual(next.dispatched.map((d) => [d.taskId, d.route, d.topicId, d.sessionId]), [['T2', 'reuse', 'topic-1', 'mem-session-1']])
})

test('编排器：评审退回 → running，并把意见投给主题会话', opts, async () => {
  const w = world()
  await activePlan(w, SERIAL)
  await w.orch.runRound()
  await w.orch.taskReport(
    { topicId: 'topic-1', sessionId: 'mem-session-1' },
    { kind: 'done', taskId: 'T1', planRev: 1, body: '完成', handoff: { summary: 's', head: 'abc', changedPaths: [], commands: [], openQuestions: [], outputs: [] } },
 )
  const head = await w.ports.events.head()
  await w.orch.recordReview('T1', 'needs_revision', '缺测试')
  assert.deepEqual(brief(await eventsAfter(w, head)), ['review:T1:needs_revision', 'T1:in_review>running:needs_revision'])
  const inbox = w.ports.sessions.sessions.get('mem-session-1') .inbox
  assert.deepEqual(inbox.at(-1), { hostMessageId: inbox.at(-1) .hostMessageId, text: '【评审退回】T1：缺测试', mode: 'queue' })
  await assert.rejects(w.orch.recordReview('T1', 'pass', ''), IllegalTransitionError)
  await assert.rejects(w.orch.recordReview('T9', 'pass', ''), IllegalTransitionError)
})

test('编排器：上报唤醒 master；被拒的上报不写事件', opts, async () => {
  const w = world()
  await activePlan(w, SERIAL)
  await w.orch.runRound()
  const result = await w.orch.taskReport({ topicId: 'topic-1', sessionId: 'mem-session-1' }, { kind: 'question', taskId: 'T1', planRev: 1, body: '用哪个接口？' })
  assert.equal(result.disposition, 'woke_master')
  assert.deepEqual(w.ports.sessions.masterWakes, ['【任务上报】T1 question：用哪个接口？'])
  const head = await w.ports.events.head()
  await assert.rejects(
    w.orch.taskReport({ topicId: 'topic-9', sessionId: 'mem-session-1' }, { kind: 'progress', taskId: 'T1', planRev: 1, body: 'x' }),
    TaskReportError,
 )
  assert.equal(await w.ports.events.head(), head)
})
