/**
 * 消息总线规则：表格驱动。规则正文见 src/domains/plan/bus.ts 的文件头。
 * 期望值是规则的定义，DSH 补实现时不得修改（见 AGENTS.md）。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { BusError, classifyMessage, takeWakeBatch } = await import('../../../src/domains/plan/index.ts')

const { NOW, message } = await import('../../fixtures/plan-builders.mjs')
const { ruleOptions } = await import('./pending.mjs')

const CTX = { autonomy: 'manual', highRiskMerge: false, crossTopicConflict: false }
const TO_TOPIC = { role: 'topic', topicId: 'topic-a', sessionId: 'S1' }
const FROM_MASTER = { role: 'master' }

const CLASSIFY = [
  // --- 下行：发给主题 -------------------------------------------------------
  { name: 'assign 发给主题：排队投递', message: { from: FROM_MASTER, to: TO_TOPIC, kind: 'assign' }, expect: { kind: 'deliver', mode: 'queue' } },
  { name: 'answer 发给主题：排队投递', message: { from: FROM_MASTER, to: TO_TOPIC, kind: 'answer' }, expect: { kind: 'deliver', mode: 'queue' } },
  { name: 'steer 发给主题：插队', message: { from: FROM_MASTER, to: TO_TOPIC, kind: 'steer' }, expect: { kind: 'deliver', mode: 'steer' } },
  { name: 'cancel 发给主题：插队', message: { from: FROM_MASTER, to: TO_TOPIC, kind: 'cancel' }, expect: { kind: 'deliver', mode: 'steer' } },
  {
    name: '插件的状态询问：插队',
    message: { from: { role: 'plugin' }, to: TO_TOPIC, kind: 'status-query' },
    expect: { kind: 'deliver', mode: 'steer' },
  },
  // --- 发给插件 / 方向不对的 -------------------------------------------------
  { name: '发给插件的消息只记账', message: { to: { role: 'plugin' }, kind: 'question', priority: 'high' }, expect: { kind: 'record' } },
  { name: '下行 kind 发给 master：只记账', message: { from: { role: 'plugin' }, kind: 'steer' }, expect: { kind: 'record' } },

  // --- 上行：发给 master ----------------------------------------------------
  { name: 'progress：记账', message: { kind: 'progress', priority: 'low' }, expect: { kind: 'record' } },
  { name: 'progress 即使 high 也只记账', message: { kind: 'progress', priority: 'high' }, expect: { kind: 'record' } },
  { name: 'done（normal）：静默并入 master', message: { kind: 'done', priority: 'normal' }, expect: { kind: 'inject' } },
  { name: 'done（low）：只记账', message: { kind: 'done', priority: 'low' }, expect: { kind: 'record' } },
  {
    name: 'done 且高敏感合并：进收件箱并合批唤醒',
    message: { kind: 'done', priority: 'normal' },
    context: { highRiskMerge: true },
    expect: { kind: 'inbox', inboxKind: 'merge-high-risk', wake: 'window' },
  },
  {
    name: 'done 且跨主题冲突：唤醒 master',
    message: { kind: 'done', priority: 'normal' },
    context: { crossTopicConflict: true },
    expect: { kind: 'wake', batch: 'window' },
  },
  {
    name: 'done 同时高敏感合并和跨主题冲突：高敏感合并优先',
    message: { kind: 'done', priority: 'urgent' },
    context: { highRiskMerge: true, crossTopicConflict: true },
    expect: { kind: 'inbox', inboxKind: 'merge-high-risk', wake: 'now' },
  },
  { name: 'question（high）：合批唤醒', message: { kind: 'question', priority: 'high', needsReply: true }, expect: { kind: 'wake', batch: 'window' } },
  { name: 'question（urgent）：立即唤醒', message: { kind: 'question', priority: 'urgent', needsReply: true }, expect: { kind: 'wake', batch: 'now' } },
  {
    name: 'blocker：进收件箱，不唤醒 master',
    message: { kind: 'blocker', priority: 'high', needsReply: true },
    expect: { kind: 'inbox', inboxKind: 'blocker', wake: 'none' },
  },
  {
    name: 'blocker 即使 urgent 也不唤醒 master',
    message: { kind: 'blocker', priority: 'urgent', needsReply: true },
    expect: { kind: 'inbox', inboxKind: 'blocker', wake: 'none' },
  },
  { name: 'conflict：合批唤醒', message: { kind: 'conflict', priority: 'high' }, expect: { kind: 'wake', batch: 'window' } },
  { name: 'replan-request（manual）：唤醒', message: { kind: 'replan-request', priority: 'normal' }, expect: { kind: 'wake', batch: 'window' } },
  {
    name: 'replan-request（auto-low）：唤醒',
    message: { kind: 'replan-request', priority: 'normal' },
    context: { autonomy: 'auto-low' },
    expect: { kind: 'wake', batch: 'window' },
  },
  {
    name: 'replan-request（auto）：静默，由规划器自动批准',
    message: { kind: 'replan-request', priority: 'normal' },
    context: { autonomy: 'auto' },
    expect: { kind: 'inject' },
  },
  {
    name: 'replan-request（auto，low）：只记账',
    message: { kind: 'replan-request', priority: 'low' },
    context: { autonomy: 'auto' },
    expect: { kind: 'record' },
  },
]

for (const c of CLASSIFY) {
  test(`消息总线：${c.name}`, ruleOptions('bus'), () => {
    assert.deepEqual(classifyMessage(message('M1', c.message), { ...CTX, ...c.context }), c.expect)
  })
}

test('消息总线：主题发给主题的上行消息被拒（topic_to_topic）', ruleOptions('bus'), () => {
  assert.throws(
    () => classifyMessage(message('M1', { kind: 'question', to: { role: 'topic', topicId: 'topic-b', sessionId: 'S2' } }), CTX),
    (error        ) => error instanceof BusError && error.code === 'topic_to_topic',
 )
})

// ---------------------------------------------------------------------------
// takeWakeBatch
// ---------------------------------------------------------------------------

const sec = (s       )         => new Date(Date.parse(NOW) + s * 1000).toISOString()

function wake(msgId       , overrides                       = {})              {
  return { msgId, priority: 'high', dedupeKey: null, createdAt: sec(-10), wake: 'window', ...overrides }
}

const BATCH                       = [
  { name: '空队列', pending: [], expect: { send: [], superseded: [], nextDueAt: null } },
  {
    name: '窗口未到：不发，下次检查 = 最早一条 + 60 秒',
    pending: [wake('M1', { createdAt: sec(-10) }), wake('M2', { createdAt: sec(-30) })],
    expect: { send: [], superseded: [], nextDueAt: sec(30) },
  },
  {
    name: '最早一条满 60 秒：整批发出',
    pending: [wake('M1', { createdAt: sec(-10) }), wake('M2', { createdAt: sec(-60) })],
    expect: { send: ['M2', 'M1'], superseded: [], nextDueAt: null },
  },
  {
    name: '有一条要立即唤醒：窗口没到也整批发出',
    pending: [wake('M1', { createdAt: sec(-5) }), wake('M2', { priority: 'urgent', createdAt: sec(-1), wake: 'now' })],
    expect: { send: ['M2', 'M1'], superseded: [], nextDueAt: null },
  },
  {
    name: '按优先级再按时间排序',
    pending: [
      wake('M1', { priority: 'normal', createdAt: sec(-90) }),
      wake('M2', { priority: 'high', createdAt: sec(-20) }),
      wake('M3', { priority: 'high', createdAt: sec(-40) }),
      wake('M4', { priority: 'low', createdAt: sec(-100) }),
    ],
    expect: { send: ['M3', 'M2', 'M1', 'M4'], superseded: [], nextDueAt: null },
  },
  {
    name: '每批最多 5 条，剩下的下一 tick 继续发',
    pending: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7'].map((id, i) => wake(id, { createdAt: sec(-100 + i) })),
    expect: { send: ['M1', 'M2', 'M3', 'M4', 'M5'], superseded: [], nextDueAt: NOW },
  },
  {
    name: '同 dedupeKey 只留最新一条',
    pending: [
      wake('M1', { dedupeKey: 'k', createdAt: sec(-80) }),
      wake('M2', { dedupeKey: 'k', createdAt: sec(-20) }),
      wake('M3', { createdAt: sec(-70) }),
    ],
    expect: { send: ['M3', 'M2'], superseded: ['M1'], nextDueAt: null },
  },
  {
    name: '去重后窗口按留下的消息算',
    pending: [wake('M1', { dedupeKey: 'k', createdAt: sec(-80) }), wake('M2', { dedupeKey: 'k', createdAt: sec(-20) })],
    expect: { send: [], superseded: ['M1'], nextDueAt: sec(40) },
  },
  {
    name: '同 dedupeKey 且时间相同：留输入里靠后的',
    pending: [wake('M1', { dedupeKey: 'k', createdAt: sec(-70) }), wake('M2', { dedupeKey: 'k', createdAt: sec(-70) })],
    expect: { send: ['M2'], superseded: ['M1'], nextDueAt: null },
  },
]

for (const c of BATCH) {
  test(`唤醒合批：${c.name}`, ruleOptions('bus'), () => {
    assert.deepEqual(takeWakeBatch(c.pending, NOW), c.expect)
  })
}
