/** 消息总线覆盖补齐（T-0068）：投递键按「消息 + 目标会话」区分。 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const { deliveryKey } = await import('../../../src/domains/plan/index.ts')

test('deliveryKey：同一消息对不同会话是不同的投递键，同一会话稳定', () => {
  assert.equal(deliveryKey('M1', 's-1'), 'M1@s-1')
  assert.equal(deliveryKey('M1', 's-1'), deliveryKey('M1', 's-1'))
  assert.notEqual(deliveryKey('M1', 's-1'), deliveryKey('M1', 's-2'))
  assert.notEqual(deliveryKey('M1', 's-1'), deliveryKey('M2', 's-1'))
})
