/**
 * bus 变异补齐：同 dedupeKey 保留最新一条（与输入顺序无关）、同优先级同时间按输入顺序。
 * 规则见 src/domains/plan/bus.ts 文件头第二节。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { takeWakeBatch } = await import('../../../src/domains/plan/index.ts')

const NOW = '2026-12-05T06:00:00.000Z'
const EARLIER = '2026-12-05T05:50:00.000Z'
const LATER = '2026-12-05T05:55:00.000Z'

function pending(msgId, overrides = {}) {
  return {
    msgId,
    priority: 'normal',
    dedupeKey: null,
    createdAt: EARLIER,
    wake: 'now',
    ...overrides,
  }
}

test('takeWakeBatch：同 dedupeKey 保留 createdAt 最晚的一条，较早的进 superseded', () => {
  const batch = takeWakeBatch(
    [
      pending('A', { dedupeKey: 'k', createdAt: LATER }),
      pending('B', { dedupeKey: 'k', createdAt: EARLIER }),
    ],
    NOW,
 )
  assert.deepEqual(batch.send, ['A'])
  assert.deepEqual(batch.superseded, ['B'])
})

test('takeWakeBatch：优先级与 createdAt 都相同时按输入顺序发送', () => {
  const batch = takeWakeBatch([pending('A'), pending('B')], NOW)
  assert.deepEqual(batch.send, ['A', 'B'])
  assert.deepEqual(batch.superseded, [])
})
