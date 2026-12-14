/**
 * activity 变异补充：插话处置、批准文案、看门狗信号与缺失投影的兜底。
 * 规则见 src/domains/document/activity.ts 文件头。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { EMPTY_DOCUMENTS, activityEntries } = await import('../../../src/domains/document/index.ts')
const { EMPTY_PROJECTION } = await import('../../../src/domains/plan/index.ts')

const { assignment } = await import('../../fixtures/plan-builders.mjs')

const AT = '2026-12-05T06:00:00.000Z'
let seq = 0
const ev = (type, payload, actor = 'plugin') => ({
  seq: ++seq, at: AT, projectId: 'proj', type, actor, payload,
})

function interjection(overrides = {}) {
  return {
    interjectionId: 'IJ1',
    planId: 'P1',
    kind: 'request',
    text: '加导出',
    taskId: null,
    effect: { kind: 'replan_requested' },
    createdAt: AT,
    ...overrides,
  }
}

function context(plans = {}, documents = {}) {
  return {
    plans: { ...EMPTY_PROJECTION, ...plans },
    documents: { ...EMPTY_DOCUMENTS, ...documents },
  }
}

test('activityEntries：插话转发的补充写明任务，记为规则的写明规则', () => {
  seq = 0
  const entries = activityEntries([
    ev('interjection.classified', {
      interjection: interjection({ effect: { kind: 'forwarded', taskId: 'T1', sessionId: 'S1' } }),
    }, 'master'),
    ev('interjection.classified', {
      interjection: interjection({ interjectionId: 'IJ2', effect: { kind: 'policy_added', policyId: 'R1' } }),
    }, 'master'),
  ], context())
  assert.deepEqual(entries.map((entry) => entry.detail), ['主会话 · 已记为规则', '主会话 · 已转发给 T1'])
})

test('activityEntries：plan.proposed 总要批准时写明', () => {
  seq = 0
  const entries = activityEntries([
    ev('plan.proposed', { planId: 'P1', goal: '导出', autonomy: 'manual', approval: 'always' }, 'planner'),
  ], context())
  assert.equal(entries[0]?.detail, '规划器 · 批准：总要批准')
})

test('activityEntries：任务不在投影里时 planId 仍写 null', () => {
  seq = 0
  const entries = activityEntries([
    ev('task.status_changed', { taskId: 'T9', from: 'running', to: 'done', cause: 'merged', note: null, attempts: 1 }),
  ], context())
  assert.equal(entries[0]?.planId, null)
  assert.equal(entries[0]?.text, 'T9 已合并')
})

test('activityEntries：指派的任务不在投影里时 planId 仍写 null', () => {
  seq = 0
  const entries = activityEntries([
    ev('assignment.dispatched', { assignmentId: 'A1', topicId: 'tp', sessionId: 'S1', route: 'create', sessionTokens: null }),
  ], context({ assignments: new Map([['A1', assignment('A1', 'T9')]]) }))
  assert.equal(entries[0]?.planId, null)
  assert.equal(entries[0]?.text, 'T9 新开主题会话')
})

test('activityEntries：非 session_pattern 的看门狗信号不生成条目', () => {
  seq = 0
  const entries = activityEntries([
    ev('watchdog.signal', {
      kind: 'stalled', taskId: 'T1', assignmentId: null, rule: 'R1', evidence: '无进展', key: 'k', action: 'alert',
      sessionId: null, dryRun: false, inboxItemId: null,
    }, 'watchdog'),
  ], context())
  assert.deepEqual(entries, [])
})

test('activityEntries：看门狗 dry-run 写「只记录」，非 dry-run 按动作写', () => {
  seq = 0
  const base = {
    kind: 'session_pattern', taskId: 'T1', assignmentId: null, rule: 'R1', evidence: '反复重试\n第二行', key: 'k',
    sessionId: 'S1', inboxItemId: null,
  }
  const entries = activityEntries([
    ev('watchdog.signal', { ...base, action: 'alert', dryRun: true }, 'watchdog'),
    ev('watchdog.signal', { ...base, action: 'hint', dryRun: false }, 'watchdog'),
  ], context())
  assert.deepEqual(entries.map((entry) => entry.detail), ['看门狗 · 已提醒会话', '看门狗 · 只记录'])
})

test('activityEntries：看门狗的收件箱目标按 inboxItemId 有无决定', () => {
  seq = 0
  const entries = activityEntries([
    ev('watchdog.signal', {
      kind: 'session_pattern', taskId: 'T1', assignmentId: null, rule: 'R1', evidence: 'x', key: 'k', action: 'alert',
      sessionId: 'S1', dryRun: false, inboxItemId: 'IN1',
    }, 'watchdog'),
    ev('watchdog.signal', {
      kind: 'session_pattern', taskId: 'T1', assignmentId: null, rule: 'R1', evidence: 'x', key: 'k', action: 'alert',
      sessionId: 'S1', dryRun: false, inboxItemId: null,
    }, 'watchdog'),
  ], context())
  assert.deepEqual(entries.map((entry) => entry.target), [null, { kind: 'inbox', itemId: 'IN1' }])
})

test('activityEntries：确认未知工作项时用 documentId 兜底，planId / taskId 为 null', () => {
  seq = 0
  const entries = activityEntries([
    ev('document.confirmed', { documentId: 'W9', revision: 3 }, 'user'),
  ], context())
  assert.equal(entries[0]?.text, 'W9 已确认，r3')
  assert.equal(entries[0]?.planId, null)
  assert.equal(entries[0]?.taskId, null)
})

test('activityEntries：已知工作项的确认仍带 planId / taskId', () => {
  seq = 0
  const item = {
    documentId: 'W1', planId: 'P1', taskId: 'T2', title: '导出说明', path: 'docs/x.md',
    kind: 'markdown', text: '', revision: 1, createdAt: AT, updatedAt: AT,
  }
  const entries = activityEntries([
    ev('document.confirmed', { documentId: 'W1', revision: 2 }, 'user'),
  ], context({}, { items: new Map([['W1', item]]) }))
  assert.equal(entries[0]?.planId, 'P1')
  assert.equal(entries[0]?.taskId, 'T2')
})
