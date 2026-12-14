/**
 * 用户输入投递生命周期（R13）：状态机、失败码与可重试性、超时。
 * 规则正文见 src/domains/document/delivery.ts。
 */
import '../../support/ts-hook.mjs'

import { test } from 'node:test'
import assert from 'node:assert/strict'

const {
  DELIVERY_FAILURE_CODES,
  DELIVERY_MAX_ATTEMPTS,
  DELIVERY_STATES,
  DELIVERY_TIMEOUT_MS,
  DeliveryError,
  RETRYABLE_FAILURE_CODES,
  beginDelivery,
  expireDelivery,
  failDelivery,
  isDeliverySettled,
  markAnswered,
  markDelivered,
  retryDelivery,
} = await import('../../../src/domains/document/index.ts')

const T0 = new Date('2026-12-14T00:00:00.000Z')
const at = (minutes) => new Date(T0.getTime() + minutes * 60_000)

test('投递生命周期：状态与失败码是固定集合，可重试性只覆盖暂时的失败', () => {
  assert.deepEqual(DELIVERY_STATES, ['queued', 'delivered', 'answered', 'failed'])
  assert.deepEqual(DELIVERY_FAILURE_CODES, ['timeout', 'transport', 'session-unavailable', 'rejected', 'invalid-input', 'expired'])
  assert.deepEqual([...RETRYABLE_FAILURE_CODES].sort(), ['session-unavailable', 'timeout', 'transport'])
  assert.equal(DELIVERY_TIMEOUT_MS, 10 * 60_000)
  assert.equal(DELIVERY_MAX_ATTEMPTS, 3)
})

test('投递生命周期：开始是 queued，截止时间默认十分钟，可覆盖', () => {
  const record = beginDelivery('input-1', T0)
  assert.deepEqual(record, {
    inputId: 'input-1',
    state: 'queued',
    attempts: 1,
    deadline: '2026-12-14T00:10:00.000Z',
    failureCode: null,
    retryable: false,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  })
  assert.equal(beginDelivery('input-2', T0, 1_000).deadline, '2026-12-14T00:00:01.000Z')
  assert.equal(isDeliverySettled(record), false)
})

test('投递生命周期：queued → delivered → answered，每次转移刷新时间', () => {
  const delivered = markDelivered(beginDelivery('input-1', T0), at(1))
  assert.equal(delivered.state, 'delivered')
  assert.equal(delivered.updatedAt, '2026-12-14T00:01:00.000Z')
  assert.equal(isDeliverySettled(delivered), false)
  const answered = markAnswered(delivered, at(2))
  assert.equal(answered.state, 'answered')
  assert.equal(answered.deadline, delivered.deadline)
  assert.equal(isDeliverySettled(answered), true)
  assert.throws(() => markAnswered(answered, at(3)), (error) => error instanceof DeliveryError && error.code === 'invalid_transition')
})

test('投递生命周期：没有送达不能算被回答，重复送达也是非法转移', () => {
  const queued = beginDelivery('input-1', T0)
  assert.throws(() => markAnswered(queued, at(1)), (error) => error instanceof DeliveryError && error.code === 'invalid_transition')
  const delivered = markDelivered(queued, at(1))
  assert.throws(() => markDelivered(delivered, at(2)), (error) => error instanceof DeliveryError && error.code === 'invalid_transition')
  assert.throws(() => markDelivered(failDelivery(delivered, 'rejected', at(2)), at(3)), (error) => error.code === 'invalid_transition')
})

test('投递生命周期：失败带 code 与 retryable，终结后不能再失败', () => {
  const queued = beginDelivery('input-1', T0)
  for (const code of DELIVERY_FAILURE_CODES) {
    const failed = failDelivery(queued, code, at(1))
    assert.equal(failed.state, 'failed')
    assert.equal(failed.failureCode, code)
    assert.equal(failed.retryable, RETRYABLE_FAILURE_CODES.has(code))
    assert.equal(isDeliverySettled(failed), true)
  }
  const failed = failDelivery(queued, 'transport', at(1))
  assert.throws(() => failDelivery(failed, 'timeout', at(2)), (error) => error.code === 'invalid_transition')
  assert.throws(() => failDelivery(markAnswered(markDelivered(queued, at(1)), at(2)), 'timeout', at(3)), (error) => error.code === 'invalid_transition')
})

test('投递生命周期：到期未终结的转成 timeout，边界时刻算超时，已终结的不动', () => {
  const queued = beginDelivery('input-1', T0)
  assert.equal(expireDelivery(queued, at(9)).state, 'queued')
  const expired = expireDelivery(queued, at(10))
  assert.equal(expired.state, 'failed')
  assert.equal(expired.failureCode, 'timeout')
  assert.equal(expired.retryable, true)
  const delivered = markDelivered(beginDelivery('input-2', T0), at(1))
  assert.equal(expireDelivery(delivered, at(30)).failureCode, 'timeout')
  const answered = markAnswered(delivered, at(2))
  assert.equal(expireDelivery(answered, at(30)), answered)
  const failed = failDelivery(queued, 'rejected', at(1))
  assert.equal(expireDelivery(failed, at(30)), failed)
})

test('投递生命周期：可重试的失败回到 queued，次数与截止时间更新；不可重试与次数用尽抛错', () => {
  const first = failDelivery(beginDelivery('input-1', T0), 'transport', at(1))
  const retried = retryDelivery(first, at(2), 1_000)
  assert.equal(retried.state, 'queued')
  assert.equal(retried.attempts, 2)
  assert.equal(retried.failureCode, null)
  assert.equal(retried.retryable, false)
  assert.equal(retried.deadline, '2026-12-14T00:02:01.000Z')

  const again = failDelivery(retried, 'timeout', at(3))
  assert.equal(retryDelivery(again, at(4)).attempts, 3)
  const rejected = failDelivery(beginDelivery('input-3', T0), 'rejected', at(1))
  assert.throws(() => retryDelivery(rejected, at(2)), (error) => error instanceof DeliveryError && error.code === 'not_retryable')
  const exhausted = failDelivery(retryDelivery(failDelivery(retryDelivery(first, at(2)), 'transport', at(3)), at(4)), 'transport', at(5))
  assert.equal(exhausted.attempts, 3)
  assert.throws(() => retryDelivery(exhausted, at(6)), (error) => error instanceof DeliveryError && error.code === 'attempts_exhausted')
})

test('投递生命周期：非失败状态不能重试', () => {
  assert.throws(() => retryDelivery(beginDelivery('input-1', T0), at(1)), (error) => error.code === 'invalid_transition')
  assert.throws(() => retryDelivery(markDelivered(beginDelivery('input-1', T0), at(1)), at(2)), (error) => error.code === 'invalid_transition')
})
