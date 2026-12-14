/**
 * notifications 变异补齐：缺失的任务/Feature/计划/提案回退、取消状态、轮换计数与事件排序、
 * 已读游标取最大值、limit 缺省、markRead 的等值边界。
 * 规则见 src/domains/plan/notifications.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { createMemoryPorts } = await import('../../fixtures/plan-memory.mjs')
const { createNotificationCommands, EMPTY_PROJECTION, notificationsView } = await import('../../../src/domains/plan/index.ts')

const { assignment, feature, plan, task, topic } = await import('../../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-10T10:00:00.000Z')
const at = (min) => new Date(T0 + min * 60_000).toISOString()

let seq = 0
const ev = (type, payload, actor = 'plugin') => {
  seq += 1
  return { seq, at: at(seq), projectId: 'proj', type, actor, payload }
}

function projection(overrides = {}) {
  return { ...EMPTY_PROJECTION, ...overrides }
}

test('notificationsView：任务或 Feature 不在投影里时回退到 taskId / null', () => {
  const view = notificationsView({
    events: [
      ev('task.status_changed', { taskId: 'T9', from: 'merge_ready', to: 'done', cause: 'merged', note: null }),
      ev('task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'done', cause: 'merged', note: null }),
    ],
    projection: projection({
      tasks: new Map([['T1', task('T1', 'F-missing', { title: '无 Feature' })]]),
    }),
    topics: [],
  })

  assert.deepEqual(
    view.entries.map((entry) => [entry.text, entry.planId, entry.taskId, entry.topicId]),
    [
      ['T1 无 Feature 合入 main', 'P1', 'T1', null],
      ['T9 合入 main', null, 'T9', null],
    ],
 )
})

test('notificationsView：任务缺失的派发仍出通知，rotate 按主题累计', () => {
  const view = notificationsView({
    events: [
      ev('assignment.dispatched', { assignmentId: 'AS1', topicId: 'tX', sessionId: 'S', route: 'create', sessionTokens: null }),
      ev('assignment.dispatched', { assignmentId: 'AS2', topicId: 'tX', sessionId: 'S', route: 'rotate', sessionTokens: null }),
      ev('assignment.dispatched', { assignmentId: 'AS3', topicId: 'tX', sessionId: 'S', route: 'rotate', sessionTokens: null }),
      ev('assignment.dispatched', { assignmentId: 'AS-missing', topicId: 'tX', sessionId: 'S', route: 'create', sessionTokens: null }),
    ],
    projection: projection({
      assignments: new Map([
        ['AS1', assignment('AS1', 'T-missing')],
        ['AS2', assignment('AS2', 'T-missing')],
        ['AS3', assignment('AS3', 'T-missing')],
      ]),
    }),
    topics: [],
  })

  assert.deepEqual(
    view.entries.map((entry) => [entry.kind, entry.text, entry.planId]),
    [
      ['rotated', 'tX 轮换到续 2', null],
      ['rotated', 'tX 轮换到续 1', null],
      ['started', 'tX 开工 T-missing', null],
    ],
 )
})

test('notificationsView：计划缺失回退 planId、取消文案、非终态与未应用补丁不出通知', () => {
  const view = notificationsView({
    events: [
      ev('plan.status_changed', { planId: 'PX', rev: 2, from: 'active', to: 'done', reason: '' }),
      ev('plan.status_changed', { planId: 'P1', rev: 1, from: 'active', to: 'cancelled', reason: '' }),
      ev('plan.status_changed', { planId: 'P1', rev: 3, from: 'active', to: 'active', reason: '' }),
      ev('plan.patch_resolved', { proposalId: 'PR-missing', status: 'applied', toRev: 4 }),
      ev('plan.patch_resolved', { proposalId: 'PR1', status: 'rejected', toRev: 5 }),
    ],
    projection: projection({
      plans: new Map([['P1', plan({ planId: 'P1', goal: '导出功能' })]]),
      proposals: new Map([['PR1', { proposalId: 'PR1', planId: 'P1' } ]]),
    }),
    topics: [],
  })

  assert.deepEqual(
    view.entries.map((entry) => [entry.kind, entry.text, entry.planId]),
    [
      ['patch_applied', '补丁已应用：计划 v4', null],
      ['plan_done', '计划 v1 · 导出功能 已取消', 'P1'],
      ['plan_done', '计划 v2 · PX 已完成', 'PX'],
    ],
 )
})

test('notificationsView：Feature 有 topicId 但主题不在 topics 时用任务标题', () => {
  const view = notificationsView({
    events: [
      ev('task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'done', cause: 'merged', note: null }),
    ],
    projection: projection({
      tasks: new Map([['T1', task('T1', 'F1', { title: '导出 API' })]]),
      features: new Map([['F1', feature('F1', { topicId: 'tZ' })]]),
    }),
    topics: [],
  })

  assert.equal(view.entries[0]?.text, 'T1 导出 API 合入 main')
  assert.equal(view.entries[0]?.topicId, 'tZ')
})

test('notificationsView：输入乱序时按 seq 处理，rotate 计数与 seq 一致', () => {
  seq = 0
  const first = ev('assignment.dispatched', { assignmentId: 'AS1', topicId: 'tX', sessionId: 'S', route: 'rotate', sessionTokens: null })
  const second = ev('assignment.dispatched', { assignmentId: 'AS2', topicId: 'tX', sessionId: 'S', route: 'rotate', sessionTokens: null })
  const view = notificationsView({
    events: [second, first],
    projection: projection({
      tasks: new Map([['T1', task('T1', 'F1')]]),
      assignments: new Map([['AS1', assignment('AS1', 'T1')], ['AS2', assignment('AS2', 'T1')]]),
    }),
    topics: [topic('tX')],
  })

  assert.deepEqual(view.entries.map((entry) => entry.text), ['主题 tX 轮换到续 2', '主题 tX 轮换到续 1'])
})

test('notificationsView：已读游标取所有 notification.read 的最大值', () => {
  seq = 0
  const later = ev('notification.read', { upToSeq: 5 }, 'user')
  const earlier = ev('notification.read', { upToSeq: 2 }, 'user')
  const view = notificationsView({ events: [later, earlier], projection: projection(), topics: [] })
  assert.equal(view.readUpToSeq, 5)
})

test('notificationsView：limit 缺省 20 只截条目', () => {
  seq = 0
  const events = Array.from({ length: 25 }, () =>
    ev('plan.status_changed', { planId: 'P1', rev: 1, from: 'active', to: 'done', reason: '' }),
 )
  const view = notificationsView({
    events,
    projection: projection({ plans: new Map([['P1', plan({ planId: 'P1' })]]) }),
    topics: [],
  })
  assert.equal(view.entries.length, 20)
  assert.equal(view.unread, 25)
})

test('markRead：游标相等时不重复写事件', async () => {
  const ports = createMemoryPorts(at(0))
  const commands = createNotificationCommands({ projectId: 'proj', ports })
  assert.deepEqual(await commands.markRead(5), { ok: true, readUpToSeq: 5 })
  assert.deepEqual(await commands.markRead(5), { ok: true, readUpToSeq: 5 })
  assert.equal((await ports.events.read()).length, 1)
  assert.equal(ports.publisher.published.length, 1)
})
