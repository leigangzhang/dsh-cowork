/**
 * Behavior tests for the runtime-context registration.
 *
 * The subject is the contribution handed to the host and the text provider the
 * host calls per assembly: its descriptor, the fields it renders, the unknown
 * cases, and teardown. A fake host records the contribution; no DSH boots.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const {
  COWORK_RUNTIME_CONTEXT_NAME,
  COWORK_RUNTIME_CONTEXT_ORDER,
  registerRuntimeContext,
} = await import('../../src/platform/runtime-context.ts')

const LIMITS = Object.freeze({ handoffTokens: 300_000, stopTokens: 400_000 })
const DISPATCHER_EXECUTION_LIMITS = Object.freeze({ handoffTokens: 450_000, stopTokens: 500_000 })

/** A fake host that records contributions and returns a controllable disposer. */
function fakeHost(options = {}) {
  const contributions = []
  const releases = []
  return {
    contributions,
    releases,
    host: {
      context(contribution) {
        if (options.throwOnRegister === true) throw new Error('duplicate runtime context')
        contributions.push(contribution)
        const release = () => {
          if (options.throwOnDispose === true) throw new Error('release failed')
          options.onRelease?.()
        }
        releases.push(release)
        return options.releaseUndefined === true ? undefined : release
      },
    },
  }
}

/** A projection registry with fixed snapshot values. */
function projectionsOf(values) {
  return { snapshot: () => ({ asOfSeq: 3, values }) }
}

/** The provider function of one recorded contribution. */
function providerOf(contributions, index = 0) {
  const contribution = contributions[index]
  assert.ok(contribution, `expected a contribution at index ${index}`)
  assert.equal(typeof contribution.text, 'function')
  return contribution.text
}

const SESSION = Object.freeze({ id: 'session-abc' })

test('the contribution is required, non-interpolated, and sorted after host context', () => {
  const { host, contributions } = fakeHost()
  const registration = registerRuntimeContext(host, { limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS })
  assert.equal(registration.registered(), true)
  assert.equal(contributions.length, 1)
  assert.equal(contributions[0].name, COWORK_RUNTIME_CONTEXT_NAME)
  assert.equal(contributions[0].order, COWORK_RUNTIME_CONTEXT_ORDER)
  assert.equal(contributions[0].required, true)
  assert.equal(contributions[0].interpolate, false)
  assert.ok(COWORK_RUNTIME_CONTEXT_ORDER > 210, 'sorted after the host runtime contexts')
  registration.dispose()
})

test('the provider renders the session id, stage, sample, and both limits', () => {
  const { host, contributions } = fakeHost()
  registerRuntimeContext(host, {
    limits: LIMITS,
    dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS,
    projections: projectionsOf({
      title: 'K5 运行时上下文',
      contextPressure: { projectedTokens: 312_345 },
    }),
  })
  const text = providerOf(contributions)({ agent: { id: 'agent-1', session: SESSION } })
  assert.match(text, /^【cowork:runtime-context】/u)
  assert.match(text, /会话 session-abc/u)
  assert.match(text, /阶段 K5/u)
  assert.match(text, /已用上下文 312,345 tokens/u)
  assert.match(text, /交接线 300,000/u)
  assert.match(text, /停止线 400,000/u)
  assert.match(text, /已过交接线/u)
})

test('a 【执行】 title renders the larger caps and no other title does', () => {
  const dispatcherExecution = fakeHost()
  registerRuntimeContext(dispatcherExecution.host, {
    limits: LIMITS,
    dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS,
    projections: projectionsOf({
      title: '【执行】C2 fallow 进门禁图 (V0.5)',
      contextPressure: { projectedTokens: 460_000 },
    }),
  })
  const dispatcherExecutionText = providerOf(dispatcherExecution.contributions)({ agent: { id: 'agent-1', session: SESSION } })
  assert.match(dispatcherExecutionText, /阶段 C2/u)
  assert.match(dispatcherExecutionText, /交接线 450,000/u)
  assert.match(dispatcherExecutionText, /停止线 500,000/u)
  assert.match(dispatcherExecutionText, /已过交接线/u)
  assert.doesNotMatch(dispatcherExecutionText, /已过停止线/u)

  const execution = fakeHost()
  registerRuntimeContext(execution.host, {
    limits: LIMITS,
    dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS,
    projections: projectionsOf({
      title: 'K5 运行时上下文',
      contextPressure: { projectedTokens: 460_000 },
    }),
  })
  const executionText = providerOf(execution.contributions)({ agent: { id: 'agent-1', session: SESSION } })
  assert.match(executionText, /交接线 300,000/u)
  assert.match(executionText, /停止线 400,000/u)
  assert.match(executionText, /已过停止线/u)
})

test('an assembly without an agent contributes nothing', () => {
  const { host, contributions } = fakeHost()
  registerRuntimeContext(host, { limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS })
  const provider = providerOf(contributions)
  assert.equal(provider({}), '')
  assert.equal(provider({ agent: undefined }), '')
})

test('an empty session id falls back to the agent identity', () => {
  const { host, contributions } = fakeHost()
  registerRuntimeContext(host, { limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS })
  const text = providerOf(contributions)({ agent: { id: 'agent-fallback', session: { id: '' } } })
  assert.match(text, /会话 agent-fallback/u)
  assert.match(text, /已用上下文 未知（宿主未上报）/u)
  assert.match(text, /阶段 未设置/u)
})

test('dispose releases the contribution and stops rendering', () => {
  const { host, contributions } = fakeHost()
  const registration = registerRuntimeContext(host, { limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS })
  const provider = providerOf(contributions)
  assert.match(provider({ agent: { id: 'agent-1', session: SESSION } }), /cowork:runtime-context/u)
  registration.dispose()
  assert.equal(registration.registered(), false)
  assert.equal(provider({ agent: { id: 'agent-1', session: SESSION } }), '')
  registration.dispose()
})

test('a host refusal is logged, reported, and does not throw', () => {
  const messages = []
  const { host } = fakeHost({ throwOnRegister: true })
  const registration = registerRuntimeContext(host, {
    limits: LIMITS,
    dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS,
    log: (message) => messages.push(message),
  })
  assert.equal(registration.registered(), false)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /runtime context registration failed/u)
  assert.match(messages[0], /duplicate runtime context/u)
  registration.dispose()
})

test('a host that returns no disposer is a logged refusal', () => {
  const messages = []
  const { host } = fakeHost({ releaseUndefined: true })
  const registration = registerRuntimeContext(host, { limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS, log: (message) => messages.push(message) })
  assert.equal(registration.registered(), false)
  assert.match(messages[0], /returned no disposer/u)
})

test('a failing disposer is logged instead of escaping teardown', () => {
  const messages = []
  const { host } = fakeHost({ throwOnDispose: true })
  const registration = registerRuntimeContext(host, { limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS, log: (message) => messages.push(message) })
  assert.equal(registration.registered(), true)
  registration.dispose()
  assert.equal(registration.registered(), false)
  assert.match(messages[0], /runtime context disposer failed/u)
})

test('a non-Error rejection is rendered as text, not swallowed', () => {
  const messages = []
  const host = {
    context() {
      throw 'plain failure'
    },
  }
  registerRuntimeContext(host, { limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS, log: (message) => messages.push(message) })
  assert.match(messages[0], /plain failure/u)
  assert.equal(messages[0].includes('Error'), false, 'a string rejection is not wrapped in an Error')
})
