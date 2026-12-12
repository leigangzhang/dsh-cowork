/**
 * Behavior tests for the bounded per-session refusal memory.
 *
 * The subject is PC9's identity rule: the same tool name with canonically equal
 * arguments is "the same request"; a changed argument is a different one. The
 * store must not grow without bound and must not leak a refusal across
 * sessions.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { DeniedRequestStore, DENIED_REQUESTS_PER_SESSION, DENIED_SESSIONS } = await import(
  '../../../src/domains/context/denied-requests.ts'
)

test('the same request is remembered and a changed argument is not', () => {
  const store = new DeniedRequestStore()
  store.record('session-a', 'bash', { command: 'sleep 60' }, 'sleep refused')
  assert.deepEqual(store.find('session-a', 'bash', { command: 'sleep 60' }), {
    toolName: 'bash',
    reason: 'sleep refused',
  })
  assert.equal(store.find('session-a', 'bash', { command: 'sleep 61' }), undefined)
  assert.equal(store.find('session-a', 'write', { command: 'sleep 60' }), undefined)
})

test('key order is normalized but every value is significant', () => {
  const store = new DeniedRequestStore()
  store.record('session-a', 'bash', { command: 'x', timeout: 1 }, 'refused')
  assert.notEqual(store.find('session-a', 'bash', { timeout: 1, command: 'x' }), undefined)
  assert.equal(store.find('session-a', 'bash', { timeout: 2, command: 'x' }), undefined)
})

test('a refusal does not leak to another session', () => {
  const store = new DeniedRequestStore()
  store.record('session-a', 'bash', { command: 'x' }, 'refused')
  assert.equal(store.find('session-b', 'bash', { command: 'x' }), undefined)
})

test('an empty session id is not stored', () => {
  const store = new DeniedRequestStore()
  store.record('', 'bash', { command: 'x' }, 'refused')
  assert.equal(store.find('', 'bash', { command: 'x' }), undefined)
  assert.equal(store.size(), 0)
})

test('the per-session memory evicts the oldest refusal first', () => {
  const store = new DeniedRequestStore(2, 2)
  store.record('session-a', 'bash', { command: 'one' }, 'one')
  store.record('session-a', 'bash', { command: 'two' }, 'two')
  store.record('session-a', 'bash', { command: 'three' }, 'three')
  assert.equal(store.find('session-a', 'bash', { command: 'one' }), undefined)
  assert.equal(store.find('session-a', 'bash', { command: 'two' })?.reason, 'two')
  assert.equal(store.find('session-a', 'bash', { command: 'three' })?.reason, 'three')
  assert.equal(DENIED_REQUESTS_PER_SESSION >= 2, true)
})

test('the session table is bounded', () => {
  const store = new DeniedRequestStore(2, 2)
  store.record('session-a', 'bash', { command: 'x' }, 'a')
  store.record('session-b', 'bash', { command: 'x' }, 'b')
  store.record('session-c', 'bash', { command: 'x' }, 'c')
  assert.equal(store.size(), 2)
  assert.equal(store.find('session-a', 'bash', { command: 'x' }), undefined)
  assert.equal(store.find('session-c', 'bash', { command: 'x' })?.reason, 'c')
  assert.equal(DENIED_SESSIONS >= 2, true)
})

test('re-recording a refusal makes it the newest, so the oldest different request is evicted', () => {
  const store = new DeniedRequestStore(2, 2)
  store.record('session-a', 'bash', { command: 'one' }, 'one')
  store.record('session-a', 'bash', { command: 'two' }, 'two')
  store.record('session-a', 'bash', { command: 'one' }, 'one again')
  store.record('session-a', 'bash', { command: 'three' }, 'three')
  assert.equal(store.find('session-a', 'bash', { command: 'one' })?.reason, 'one again', 'the refreshed request survives')
  assert.equal(store.find('session-a', 'bash', { command: 'two' }), undefined, 'the stale request is evicted')
  assert.equal(store.find('session-a', 'bash', { command: 'three' })?.reason, 'three')
})

test('re-recording the same request replaces its reason without growing', () => {
  const store = new DeniedRequestStore(4, 4)
  store.record('session-a', 'bash', { command: 'x' }, 'first')
  store.record('session-a', 'bash', { command: 'x' }, 'second')
  assert.equal(store.find('session-a', 'bash', { command: 'x' })?.reason, 'second')
})
