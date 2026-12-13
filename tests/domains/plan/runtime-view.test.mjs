/**
 * 主题与会话运行态（P8，模块 runtime-view）。规则正文见 src/domains/plan/runtime-view.ts 的文件头。
 * 场景照设计稿：导出 API 运行中（续 1）、导出按钮受阻、导出文档等审批且疑似停滞、测试补全排队、网站结构讨论空闲。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_PROJECTION, runtimeChanged, runtimeView } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, message, session, task, topic } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('runtime-view')
const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()
const NOW = at(60)

let seq = 0
const ev = (min, type, payload, actor = 'plugin') =>
  ({ seq: ++seq, at: at(min), projectId: 'proj', type, actor, payload })

const inbox = (itemId, taskId, resolved) => ({
  itemId,
  kind: 'blocker',
  priority: 'normal',
  title: itemId,
  body: '',
  planId: 'P1',
  taskId,
  msgId: null,
  actions: [],
  createdAt: at(1),
  resolvedAt: resolved ? at(2) : null,
})

const FEATURES = [
  feature('FA', { topicId: 'tA' }),
  feature('FB', { topicId: 'tB' }),
  feature('FC', { topicId: 'tC' }),
  feature('FD', { topicId: 'tD' }),
  feature('FG', { topicId: 'tG' }),
]
const TASKS = [
  task('T1', 'FA', { status: 'done' }),
  task('T2', 'FA', { status: 'running' }),
  task('T4', 'FB', { status: 'blocked' }),
  task('T5', 'FC', { status: 'suspect' }),
  task('T6', 'FD', { status: 'ready' }),
  task('T7', 'FG', { status: 'done' }),
]
const ASSIGNMENTS = [
  assignment('AS1', 'T1', { topicId: 'tA', sessionId: 'S-A0', state: 'released', reservedAt: at(0), dispatchedAt: at(0), releasedAt: at(19) }),
  assignment('AS2', 'T2', { topicId: 'tA', sessionId: 'S-A', reservedAt: at(19), dispatchedAt: at(20) }),
  assignment('AS4', 'T4', { topicId: 'tB', sessionId: 'S-B', reservedAt: at(5), dispatchedAt: at(6) }),
  assignment('AS5', 'T5', { topicId: 'tC', sessionId: 'S-C', reservedAt: at(7), dispatchedAt: at(8) }),
  assignment('AS7', 'T7', { topicId: 'tG', sessionId: 'S-G', state: 'released', reservedAt: at(1), dispatchedAt: at(1), releasedAt: at(9) }),
]

function projection() {
  return {
    ...EMPTY_PROJECTION,
    seq: 42,
    features: new Map(FEATURES.map((f) => [f.featureId, f])),
    tasks: new Map(TASKS.map((t) => [t.taskId, t])),
    assignments: new Map(ASSIGNMENTS.map((a) => [a.assignmentId, a])),
    inbox: new Map([inbox('IN1', 'T4', false), inbox('IN2', 'T5', false), inbox('IN3', 'T5', true), inbox('IN4', null, false)].map((i) => [i.itemId, i])),
  }
}

const TOPICS = [
  topic('tA', { title: '导出 API', sessionId: 'S-A' }),
  topic('tB', { title: '导出按钮', sessionId: 'S-B' }),
  topic('tC', { title: '导出文档', sessionId: 'S-C' }),
  topic('tD', { title: '测试补全', sessionId: null }),
  topic('tE', { title: '网站结构讨论', sessionId: 'S-E' }),
  topic('tF', { title: '旧主题', sessionId: 'S-F', archived: true }),
  topic('tG', { title: '已完成主题', sessionId: 'S-G' }),
]

const SESSIONS = [
  session('S-A', { running: true, contextTokens: 161_000, contextWindow: 350_000 }),
  session('S-B', { running: false, contextTokens: 108_500, contextWindow: 350_000 }),
  session('S-C', { running: false, contextTokens: 63_000, contextWindow: 350_000, pendingApprovalSince: at(45) }),
  session('S-E', { running: false, contextTokens: null, contextWindow: null }),
  session('S-G', { running: false, contextTokens: 20_000, contextWindow: null }),
]

seq = 0
const EVENTS = [
  ev(0, 'assignment.dispatched', { assignmentId: 'AS1', topicId: 'tA', sessionId: 'S-A0', route: 'create', sessionTokens: null }),
  ev(20, 'assignment.dispatched', { assignmentId: 'AS2', topicId: 'tA', sessionId: 'S-A', route: 'rotate', sessionTokens: 0 }),
  ev(10, 'session.observed', { sessionId: 'S-E', running: false, pendingApprovalSince: null, lastEventAt: at(9) }),
  ev(21, 'session.observed', { sessionId: 'S-A', running: true, pendingApprovalSince: null, lastEventAt: at(21) }),
  ev(30, 'message.posted', { message: message('M1', { from: { role: 'topic', topicId: 'tA', sessionId: 'S-A' }, body: '  评审通过，合并队列第 1 位  \n第二行' }) }),
  ev(35, 'session.observed', { sessionId: 'S-B', running: false, pendingApprovalSince: null, lastEventAt: at(35) }),
  ev(36, 'session.observed', { sessionId: 'S-B', running: true, pendingApprovalSince: null, lastEventAt: at(36) }),
  ev(38, 'session.observed', { sessionId: 'S-B', running: false, pendingApprovalSince: null, lastEventAt: at(38) }),
  ev(39, 'message.posted', { message: message('M2', { from: { role: 'topic', topicId: 'tB', sessionId: 'S-B' }, body: 'x'.repeat(70) }) }),
  ev(39, 'message.posted', { message: message('M3', { from: { role: 'master' }, to: { role: 'topic', topicId: 'tC', sessionId: 'S-C' }, kind: 'steer', body: '下行不算' }) }),
  ev(40, 'task.status_changed', { taskId: 'T5', from: 'running', to: 'suspect', cause: 'lease_expired', note: null }),
]

const row = (overrides) => ({
  sessionId: null,
  sessionState: 'none',
  sessionStateSince: null,
  group: 'idle',
  currentTaskId: null,
  featureIds: [],
  resumeCount: 0,
  summary: '',
  contextTokens: null,
  contextWindow: null,
  pendingInbox: 0,
  archived: false,
  ...overrides,
})

const EXPECTED_TOPICS = [
  row({ topicId: 'tB', title: '导出按钮', sessionId: 'S-B', sessionState: 'idle', sessionStateSince: at(38), group: 'blocked', currentTaskId: 'T4', featureIds: ['FB'], summary: `${'x'.repeat(59)}…`, contextTokens: 108_500, contextWindow: 350_000, pendingInbox: 1 }),
  row({ topicId: 'tC', title: '导出文档', sessionId: 'S-C', sessionState: 'awaiting_approval', sessionStateSince: at(45), group: 'running', currentTaskId: 'T5', featureIds: ['FC'], contextTokens: 63_000, contextWindow: 350_000, pendingInbox: 1 }),
  row({ topicId: 'tA', title: '导出 API', sessionId: 'S-A', sessionState: 'running', sessionStateSince: at(21), group: 'running', currentTaskId: 'T2', featureIds: ['FA'], resumeCount: 1, summary: '评审通过，合并队列第 1 位', contextTokens: 161_000, contextWindow: 350_000 }),
  row({ topicId: 'tD', title: '测试补全', group: 'queued', currentTaskId: 'T6', featureIds: ['FD'] }),
  row({ topicId: 'tE', title: '网站结构讨论', sessionId: 'S-E', sessionState: 'idle', sessionStateSince: at(10) }),
  row({ topicId: 'tF', title: '旧主题', sessionId: 'S-F', sessionState: 'archived', group: 'resolved', archived: true }),
  row({ topicId: 'tG', title: '已完成主题', sessionId: 'S-G', sessionState: 'idle', group: 'resolved', featureIds: ['FG'], contextTokens: 20_000 }),
]

const view = (sessions = SESSIONS)              =>
  runtimeView({ now: NOW, projection: projection(), topics: TOPICS, sessions, events: EVENTS })

test('runtimeView：主题行、分组与排序', opts, () => {
  const result = view()
  assert.equal(result.at, NOW)
  assert.equal(result.seq, 42)
  assert.deepEqual(result.topics, EXPECTED_TOPICS)
})

test('runtimeView：健康、上下文最高、轮换次数', opts, () => {
  const result = view()
  assert.deepEqual(result.health, { inFlight: 3, normal: 2, suspect: 1, awaitingApproval: 1, oldestApprovalSince: at(45) })
  assert.deepEqual(result.maxContext, { topicId: 'tA', tokens: 161_000, window: 350_000 })
  assert.equal(result.rotations, 1)
})

test('runtimeView：没有审批时，suspect 任务的会话是 unresponsive，起点是转 suspect 的时间', opts, () => {
  const sessions = SESSIONS.map((s) => (s.sessionId === 'S-C' ? { ...s, pendingApprovalSince: null } : s))
  const result = view(sessions)
  const c = result.topics.find((t) => t.topicId === 'tC')
  assert.equal(c?.sessionState, 'unresponsive')
  assert.equal(c?.sessionStateSince, at(40))
  assert.equal(result.health.awaitingApproval, 0)
  assert.equal(result.health.oldestApprovalSince, null)
})

test('runtimeView：会话不在 session/list 里算 archived；没有任何上下文读数时 maxContext 为 null', opts, () => {
  const result = view([])
  assert.equal(result.topics.find((t) => t.topicId === 'tA')?.sessionState, 'archived')
  assert.equal(result.maxContext, null)
  assert.equal(result.health.awaitingApproval, 0)
})

test('runtimeChanged：只看 at、seq 以外的字段', opts, () => {
  const a = view()
  assert.equal(runtimeChanged(null, a), true)
  assert.equal(runtimeChanged(a, { ...a, at: at(61), seq: 43 }), false)
  assert.equal(runtimeChanged(a, { ...a, rotations: 2 }), true)
  assert.equal(runtimeChanged(a, { ...a, topics: a.topics.map((t, i) => (i === 0 ? { ...t, summary: '变了' } : t)) }), true)
})
