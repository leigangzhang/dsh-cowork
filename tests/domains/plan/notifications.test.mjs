/**
 * 通知（P8，模块 notifications）。规则正文见 src/domains/plan/notifications.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createNotificationCommands, EMPTY_PROJECTION, notificationsView } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task, topic } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const opts = ruleOptions('notifications')
const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

let seq = 0
const ev = (type, payload, actor = 'plugin') => {
  seq += 1
  return { seq, at: at(seq), projectId: 'proj', type, actor, payload }
}

const PROPOSAL = { proposalId: 'PR1', planId: 'P1' }
const projection = {
  ...EMPTY_PROJECTION,
  plans: new Map([['P1', plan({ planId: 'P1', rev: 3, goal: '导出功能' })]]),
  features: new Map([['FA', feature('FA', { topicId: 'tA' })], ['FB', feature('FB')]]),
  tasks: new Map([['T1', task('T1', 'FA', { title: 'schema 扩展' })], ['T2', task('T2', 'FB', { title: 'export API' })]]),
  assignments: new Map([['AS1', assignment('AS1', 'T1')], ['AS2', assignment('AS2', 'T1')], ['AS3', assignment('AS3', 'T2')]]),
  proposals: new Map([['PR1', PROPOSAL]]),
}
const TOPICS = [topic('tA', { title: '导出 API' })]
const dispatched = (assignmentId, topicId, route) =>
  ev('assignment.dispatched', { assignmentId, topicId, sessionId: 'S', route, sessionTokens: null })
const status = (taskId, to, cause) => ev('task.status_changed', { taskId, from: 'merge_ready', to, cause, note: null })

seq = 0
const EVENTS = [
  dispatched('AS1', 'tA', 'create'),
  dispatched('AS2', 'tA', 'rotate'),
  dispatched('AS3', 'tB', 'reuse'),
  status('T1', 'done', 'merged'),
  status('T2', 'done', 'accepted'),
  status('T2', 'done', 'merged'),
  ev('notification.read', { upToSeq: 3 }, 'user'),
  ev('plan.patch_resolved', { proposalId: 'PR1', status: 'applied', toRev: 3 }),
  ev('plan.status_changed', { planId: 'P1', rev: 3, from: 'active', to: 'done', reason: '' }),
  dispatched('AS9', 'tA', 'create'),
]

const n = (s, kind, text, more = {}) =>
  ({ seq: s, at: at(s), kind, text, planId: 'P1', taskId: null, topicId: null, unread: s > 3, ...more })

const ALL = [
  n(9, 'plan_done', '计划 v3 · 导出功能 已完成'),
  n(8, 'patch_applied', '补丁已应用：计划 v3'),
  n(6, 'merged', 'T2 export API 合入 main', { taskId: 'T2' }),
  n(4, 'merged', '导出 API 合入 main', { taskId: 'T1', topicId: 'tA' }),
  n(3, 'started', 'tB 开工 T2', { taskId: 'T2', topicId: 'tB' }),
  n(2, 'rotated', '导出 API 轮换到续 1', { taskId: 'T1', topicId: 'tA' }),
  n(1, 'started', '导出 API 开工 T1', { taskId: 'T1', topicId: 'tA' }),
]

test('notificationsView：五种通知、文字、已读游标与未读计数', opts, () => {
  const view = notificationsView({ events: EVENTS, projection, topics: TOPICS, limit: 50 })
  assert.deepEqual(view.entries, ALL)
  assert.equal(view.unread, 4)
  assert.equal(view.readUpToSeq, 3)
})

test('notificationsView：limit 只截条目，不截未读计数；缺省 20', opts, () => {
  const view = notificationsView({ events: EVENTS, projection, topics: TOPICS, limit: 3 })
  assert.deepEqual(view.entries, ALL.slice(0, 3))
  assert.equal(view.unread, 4)
  assert.equal(notificationsView({ events: EVENTS, projection, topics: TOPICS }).entries.length, 7)
})

test('markRead：只前进不后退；不前进时不写事件', opts, async () => {
  const ports = createMemoryPorts(at(0))
  const commands = createNotificationCommands({ projectId: 'proj', ports })
  assert.deepEqual(await commands.markRead(5), { ok: true, readUpToSeq: 5 })
  assert.deepEqual(await commands.markRead(3), { ok: true, readUpToSeq: 5 })
  const events = await ports.events.read()
  assert.deepEqual(events.map((e) => [e.type, e.actor, e.payload]), [['notification.read', 'user', { upToSeq: 5 }]])
  assert.equal(ports.publisher.published.length, 1)
})
