/**
 * Behavior tests for the shared session-context reader.
 *
 * The subject is the mapping from the host's projection values to the two facts
 * the runtime line and the tool guard consume. A fake projection registry pins
 * precedence, validation, missing capabilities, and containment; no host boots.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { readSessionContext, readStageId, readUsedTokens } = await import(
  '../../src/platform/session-context.ts'
)

const SESSION = Object.freeze({ id: 'session-abc' })

/** A projection registry whose per-key value (or thrower) the test supplies. */
function projectionsOf(values) {
  return {
    stateOf(session, key) {
      assert.equal(session, SESSION, 'the reader must query the caller session')
      const value = values[key]
      if (typeof value === 'function') return value()
      return value
    },
  }
}

test('projectedTokens wins over the raw pressure sample', () => {
  const projections = projectionsOf({
    contextPressure: { pressureTokens: 120_000, projectedTokens: 130_500, contextWindow: 200_000 },
  })
  assert.equal(readUsedTokens(projections, SESSION), 130_500)
})

test('pressureTokens is the fallback when no projection exists', () => {
  const projections = projectionsOf({ contextPressure: { pressureTokens: 120_000 } })
  assert.equal(readUsedTokens(projections, SESSION), 120_000)
})

test('a missing, malformed, or negative sample is absent, not zero', () => {
  assert.equal(readUsedTokens(undefined, SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({}), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: null }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: 'nope' }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: { pressureTokens: -1 } }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: { projectedTokens: Number.NaN } }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: { projectedTokens: 1.9 } }), SESSION), 1)
})

test('a throwing projection is contained, logged, and reported absent', () => {
  const messages = []
  const projections = projectionsOf({
    contextPressure: () => {
      throw new Error('projection broke')
    },
  })
  assert.equal(readUsedTokens(projections, SESSION, { log: (message) => messages.push(message) }), undefined)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /session projection 'contextPressure' failed/u)
  assert.match(messages[0], /session-abc/u)
  assert.match(messages[0], /projection broke/u)
})

test('the stage id comes from the folded session title', () => {
  assert.equal(readStageId(projectionsOf({ title: 'K5 运行时上下文' }), SESSION), 'K5')
  assert.equal(readStageId(projectionsOf({ title: 'V0.5 release' }), SESSION), undefined)
  assert.equal(readStageId(projectionsOf({ title: null }), SESSION), undefined)
  assert.equal(readStageId(projectionsOf({ title: 42 }), SESSION), undefined)
  assert.equal(readStageId(projectionsOf({}), SESSION), undefined)
  assert.equal(readStageId(undefined, SESSION), undefined)
})

test('readSessionContext reads both facts from one registry', () => {
  const reading = readSessionContext(projectionsOf({
    contextPressure: { projectedTokens: 310_000 },
    title: 'S2 heavy 修复',
  }), SESSION)
  assert.deepEqual(reading, { usedTokens: 310_000, stageId: 'S2' })
})

test('a missing registry yields an explicit unknown reading', () => {
  assert.deepEqual(readSessionContext(undefined, SESSION), { usedTokens: undefined, stageId: undefined })
})
