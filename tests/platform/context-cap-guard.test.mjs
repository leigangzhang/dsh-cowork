/**
 * Behavior tests for the context stop-line tool guard.
 *
 * The subject is the `tools.guard` adapter: which calls it refuses, at which
 * sample, what the refusal says, and what it deliberately lets through. The
 * host passes one pending call; the guard reads the session's projection.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { createContextCapGuard } = await import('../../src/platform/context-cap-guard.ts')

const LIMITS = Object.freeze({ handoffTokens: 300_000, stopTokens: 400_000 })
const DISPATCHER_EXECUTION_LIMITS = Object.freeze({ handoffTokens: 450_000, stopTokens: 500_000 })

/** A projection registry reporting one pressure sample through the snapshot face. */
function projectionsOf(tokens, title) {
  return {
    snapshot: () => ({
      values: {
        ...(title === undefined ? {} : { title }),
        contextPressure: { projectedTokens: tokens },
      },
    }),
  }
}

/** One pending call owned by a session, shaped like the host's `exec`. */
function execOf(name, args, session = { id: 'session-abc' }) {
  return { name, arguments: args, agent: session === null ? {} : { session } }
}

/** Build a guard for one sample and run one call through it. */
function reasonAt(tokens, name, args, options = {}) {
  const guard = createContextCapGuard({
    limits: options.limits ?? LIMITS,
    dispatcherExecutionLimits: options.dispatcherExecutionLimits ?? DISPATCHER_EXECUTION_LIMITS,
    projections: options.projections ?? projectionsOf(tokens),
    log: options.log,
  })
  return guard(execOf(name, args, options.session))
}

test('below the handoff line every protected action is allowed', () => {
  assert.equal(reasonAt(0, 'bash', { command: 'git push' }), undefined)
  assert.equal(reasonAt(299_999, 'bash', { command: 'git push' }), undefined)
  assert.equal(reasonAt(299_999, 'bash', { command: 'gh pr create --fill' }), undefined)
  assert.equal(reasonAt(299_999, 'cowork_review_request', {}), undefined)
})

test('at the handoff line the actions still run and only the line warns', () => {
  assert.equal(reasonAt(300_000, 'bash', { command: 'git push' }), undefined)
  assert.equal(reasonAt(399_999, 'bash', { command: 'gh pr create' }), undefined)
  assert.equal(reasonAt(399_999, 'cowork_review_request', {}), undefined)
})

test('at the stop line git push is refused with the handoff alternative', () => {
  const reason = reasonAt(400_000, 'bash', { command: 'git push origin main' })
  assert.equal(typeof reason, 'string')
  assert.match(reason, /^【cowork:context-cap】/u)
  assert.match(reason, /已到停止线 400,000/u)
  assert.match(reason, /当前 400,000 tokens/u)
  assert.match(reason, /git push 被拒绝/u)
  assert.match(reason, /先写交接/u)
  assert.match(reason, /换新会话后重试/u)
})

test('at the stop line gh pr create is refused', () => {
  const reason = reasonAt(512_000, 'bash', { command: 'gh pr create --base main --fill' })
  assert.match(reason, /当前 512,000 tokens/u)
  assert.match(reason, /gh pr create 被拒绝/u)
})

test('at the stop line review dispatch is refused', () => {
  const reason = reasonAt(400_001, 'cowork_review_request', { workItemId: 'w1' })
  assert.match(reason, /派评审（cowork_review_request） 被拒绝/u)
})

test('a compound command is refused when any segment pushes or opens a PR', () => {
  assert.match(reasonAt(400_000, 'bash', { command: 'npm test && git push' }), /git push 被拒绝/u)
  assert.match(reasonAt(400_000, 'bash', { command: 'git status; gh pr create' }), /gh pr create 被拒绝/u)
})

test('unprotected tools, other commands, and quoted data pass at the stop line', () => {
  assert.equal(reasonAt(900_000, 'cowork_topic_report', { summary: 'git push' }), undefined)
  assert.equal(reasonAt(900_000, 'bash', { command: 'git status' }), undefined)
  assert.equal(reasonAt(900_000, 'bash', { command: 'git commit -m "push later"' }), undefined)
  assert.equal(reasonAt(900_000, 'bash', {}), undefined)
})

test('an unknown sample fails open instead of refusing every action', () => {
  assert.equal(reasonAt(0, 'bash', { command: 'git push' }, { projections: undefined }), undefined)
  const broken = {
    snapshot() {
      throw new Error('no projection registry')
    },
  }
  assert.equal(reasonAt(0, 'bash', { command: 'git push' }, { projections: broken }), undefined)
})

test('a 【执行】-titled session keeps pushing past 400,000 and stops at 500,000', () => {
  const dispatcherExecution = { projections: projectionsOf(400_000, '【执行】C2 fallow 进门禁图 (V0.5)') }
  assert.equal(reasonAt(400_000, 'bash', { command: 'git push' }, dispatcherExecution), undefined)
  assert.equal(reasonAt(500_000, 'bash', { command: 'gh pr create' }, dispatcherExecution), undefined)
  const reason = reasonAt(500_000, 'bash', { command: 'git push' }, {
    projections: projectionsOf(500_000, '【执行】C2 fallow 进门禁图 (V0.5)'),
  })
  assert.match(reason, /已到停止线 500,000/u)
  assert.match(reason, /当前 500,000 tokens/u)
  assert.match(reason, /git push 被拒绝/u)
})

test('an unmarked stage session keeps the default stop line', () => {
  const reason = reasonAt(400_000, 'bash', { command: 'git push' }, {
    projections: projectionsOf(400_000, 'K5 运行时上下文'),
  })
  assert.match(reason, /已到停止线 400,000/u)
})

test('a call without a session owner is allowed', () => {
  assert.equal(reasonAt(900_000, 'bash', { command: 'git push' }, { session: null }), undefined)
})

test('the guard fails open and logs when its own reading throws', () => {
  const messages = []
  const guard = createContextCapGuard({
    limits: LIMITS,
    dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS,
    projections: {
      snapshot() {
        throw new Error('registry exploded')
      },
    },
    log: (message) => messages.push(message),
  })
  // The projection throw is contained by the reader, so the guard itself still
  // returns no reason; this pins the behavior the model observes.
  assert.equal(guard(execOf('bash', { command: 'git push' })), undefined)
  assert.ok(messages.length >= 1)
})

test('a call that cannot even be inspected is allowed and logged', () => {
  const messages = []
  const guard = createContextCapGuard({ limits: LIMITS, dispatcherExecutionLimits: DISPATCHER_EXECUTION_LIMITS, log: (message) => messages.push(message) })
  const throwingError = {
    get name() {
      throw new Error('name getter broke')
    },
    arguments: {},
    agent: { session: { id: 'session-abc' } },
  }
  const throwingString = {
    get name() {
      throw 'string boom'
    },
    arguments: {},
    agent: { session: { id: 'session-abc' } },
  }
  assert.equal(guard(throwingError), undefined)
  assert.equal(guard(throwingString), undefined)
  assert.equal(messages.length, 2)
  assert.match(messages[0], /context cap guard failed: name getter broke/u)
  assert.match(messages[1], /context cap guard failed: string boom/u)
})

test('the guard uses the injected limits, not a shared default', () => {
  const options = { limits: { handoffTokens: 10, stopTokens: 20 } }
  assert.equal(reasonAt(19, 'bash', { command: 'git push' }, options), undefined)
  assert.match(reasonAt(20, 'bash', { command: 'git push' }, options), /已到停止线 20/u)
})
