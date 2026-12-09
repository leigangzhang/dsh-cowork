/**
 * Behavior tests for the execution-point assembly.
 *
 * The subject is the wiring: which effects are registered for a host with or
 * without `tools.guard`, what the returned seams do, and how a host that
 * refuses the pre-execute listener is contained. The guard and recorder rules
 * are covered beside their own modules; this file proves the host contract.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { installExecutionPoint } = await import('../../src/platform/execution-wiring.ts')

/** A settings block with every switch on. */
const SETTINGS = Object.freeze({
  guard: true,
  duplicateDenials: true,
  readOnlyMembers: true,
  wait: Object.freeze({
    defaultTimeoutMs: 60_000,
    maxTimeoutMs: 900_000,
    intervalMs: 2_000,
    commandTimeoutMs: 30_000,
  }),
})

/** A recording host context; `onThrows` simulates a host that rejects listeners. */
function makeHost(options = {}) {
  const effects = []
  const guards = []
  const listeners = []
  const tools = options.tools === null
    ? undefined
    : options.tools === undefined
    ? {
        guard(guard) {
          guards.push(guard)
          return () => {}
        },
        ...(options.schemas === undefined ? {} : { schemas: options.schemas }),
      }
    : options.tools
  const ctx = {
    ...(tools === undefined ? {} : { tools }),
    effect(callback, label) {
      effects.push(label)
      return callback()
    },
    on(name, handler) {
      if (options.onThrows === true) throw new Error('listener refused')
      listeners.push({ name, handler })
      return () => {}
    },
  }
  return { ctx, effects, guards, listeners }
}

test('a host with tools.guard gets the execution guard and the recorder', () => {
  const host = makeHost({ schemas: () => [{ name: 'read' }, { name: 'bash' }] })
  const messages = []
  const point = installExecutionPoint(host.ctx, SETTINGS, (message) => messages.push(message))
  assert.deepEqual(host.effects, ['dsh-cowork: execution guard', 'dsh-cowork: denied-call recorder'])
  assert.equal(host.guards.length, 1)
  assert.equal(typeof point.github.run, 'function')
  assert.equal(typeof point.sessionEvents.subscribe, 'function')
  assert.deepEqual(point.wait, SETTINGS.wait)
  assert.equal(messages.length, 0)

  assert.match(
    host.guards[0]({ name: 'bash', arguments: { command: 'sleep 60' }, agent: { session: { id: 's' } } }),
    /sleep 等待/u,
  )
})

test('the wiring hands the session projection to the guard for the title marker', () => {
  const host = makeHost({})
  const sessionProjections = { snapshot: () => ({ values: { title: '【执行】S2 x' } }) }
  installExecutionPoint(host.ctx, { ...SETTINGS, sessionProjections }, () => {})
  const execution = {
    name: 'bash',
    arguments: { command: 'gh pr merge 1 --merge' },
    agent: { session: { id: 's', header: { cwd: '/repo' } } },
  }
  assert.match(host.guards[0](execution), /gh pr merge` 被拒绝/u)
})

test('a host without tools.guard still gets the seams and the observer', () => {
  const host = makeHost({ tools: null })
  const point = installExecutionPoint(host.ctx, SETTINGS, () => {})
  assert.deepEqual(host.effects, ['dsh-cowork: denied-call recorder'])
  assert.equal(host.guards.length, 0)
  assert.equal(typeof point.sessionEvents.subscribe, 'function')
})

test('the switches turn the guard rules and the observer off', () => {
  const host = makeHost({})
  installExecutionPoint(host.ctx, { ...SETTINGS, duplicateDenials: false, guard: false, readOnlyMembers: false }, () => {})
  assert.deepEqual(host.effects, ['dsh-cowork: execution guard'])
  assert.equal(host.guards.length, 1)
  assert.equal(
    host.guards[0]({ name: 'bash', arguments: { command: 'sleep 60' }, agent: { session: { id: 's' } } }),
    undefined,
  )
})

test('the session-event seam forwards the host session id and event type', () => {
  const host = makeHost({})
  const point = installExecutionPoint(host.ctx, SETTINGS, () => {})
  const seen = []
  const unsubscribe = point.sessionEvents.subscribe((event) => seen.push(event))
  const sessionListener = host.listeners.find((entry) => entry.name === 'session/event')
  assert.ok(sessionListener)
  sessionListener.handler({ id: 'session-a' }, { type: 'turn/end', data: { ignored: true } })
  assert.deepEqual(seen, [{ sessionId: 'session-a', type: 'turn/end' }])
  assert.equal(typeof unsubscribe, 'function')
})

test('a host that refuses the observer logs and keeps loading', () => {
  const host = makeHost({ onThrows: true })
  const messages = []
  const point = installExecutionPoint(host.ctx, SETTINGS, (message) => messages.push(message))
  assert.deepEqual(host.effects, ['dsh-cowork: execution guard', 'dsh-cowork: denied-call recorder'])
  assert.match(messages[0], /denied-call recorder disabled: listener refused/u)
  assert.equal(typeof point.github.run, 'function')
})
