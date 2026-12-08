/**
 * Behavior tests for the shared session-context reader.
 *
 * The subject is the mapping from the host's projection snapshot to the facts
 * the runtime line and the tool guard consume. A fake registry pins precedence,
 * validation, the single-snapshot read, missing capabilities, and containment;
 * no host boots.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { readSessionContext } = await import(
  '../../src/platform/session-context.ts'
)

const SESSION = Object.freeze({ id: 'session-abc' })

/** The pressure one reading reports; the reader exposes it through the full reading. */
function readUsedTokens(projections, session = SESSION, deps) {
  return readSessionContext(projections, session, deps).usedTokens
}

/** A projection registry whose snapshot values (or thrower) the test supplies. */
function projectionsOf(values) {
  const calls = []
  return {
    calls,
    snapshot(session, keys) {
      calls.push({ session, keys })
      assert.equal(session, SESSION, 'the reader must query the caller session')
      if (typeof values === 'function') return values()
      return { asOfSeq: 7, values }
    },
  }
}

test('the reader uses the snapshot face with both keys in one read', () => {
  const projections = projectionsOf({})
  readSessionContext(projections, SESSION)
  assert.equal(projections.calls.length, 1)
  assert.deepEqual([...projections.calls[0].keys], ['contextPressure', 'title'])
})

test('projectedTokens wins over the raw pressure sample', () => {
  const projections = projectionsOf({
    contextPressure: { pressureTokens: 120_000, projectedTokens: 130_500, contextWindow: 200_000 },
  })
  assert.equal(readUsedTokens(projections, SESSION), 130_500)
})

test('pressureTokens is the fallback when the host publishes no projection', () => {
  const projections = projectionsOf({ contextPressure: { pressureTokens: 120_000 } })
  assert.equal(readUsedTokens(projections, SESSION), 120_000)
})

test('a missing, malformed, or negative sample is absent, not zero', () => {
  assert.equal(readUsedTokens(undefined, SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({}), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: null }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: 'nope' }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: { pressureTokens: -1 } }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: { other: 1 } }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: { projectedTokens: Number.NaN } }), SESSION), undefined)
  assert.equal(readUsedTokens(projectionsOf({ contextPressure: { projectedTokens: 1.9 } }), SESSION), 1)
})

test('a throwing snapshot is contained, logged, and reported absent', () => {
  const messages = []
  const projections = projectionsOf(() => {
    throw new Error('projection broke')
  })
  assert.equal(readUsedTokens(projections, SESSION, { log: (message) => messages.push(message) }), undefined)
  assert.equal(messages.length, 1)
  assert.match(messages[0], /session projection snapshot failed/u)
  assert.match(messages[0], /session-abc/u)
  assert.match(messages[0], /projection broke/u)
})

test('the stage id comes from the folded session title', () => {
  const stageOf = (values) => readSessionContext(values === undefined ? undefined : projectionsOf(values), SESSION).stageId
  assert.equal(stageOf({ title: 'K5 运行时上下文' }), 'K5')
  assert.equal(stageOf({ title: 'V0.5 release' }), undefined)
  assert.equal(stageOf({ title: null }), undefined)
  assert.equal(stageOf({ title: 42 }), undefined)
  assert.equal(stageOf({}), undefined)
  assert.equal(stageOf(undefined), undefined)
})

test('the dispatcher-execution marker comes from the same title', () => {
  const markedOf = (title) => readSessionContext(projectionsOf({ title }), SESSION).dispatcherExecution
  assert.equal(markedOf('【执行】C2 fallow 进门禁图 (V0.5)'), true)
  assert.equal(markedOf('C2 fallow 进门禁图 (V0.5)'), false)
  assert.equal(markedOf(''), false)
  assert.equal(readSessionContext(projectionsOf({}), SESSION).dispatcherExecution, false)
  assert.equal(readSessionContext(undefined, SESSION).dispatcherExecution, false)
})

test('readSessionContext reads every fact from one snapshot', () => {
  const projections = projectionsOf({
    contextPressure: { projectedTokens: 310_000 },
    title: 'S2 heavy 修复',
  })
  assert.deepEqual(readSessionContext(projections, SESSION), {
    usedTokens: 310_000,
    stageId: 'S2',
    dispatcherExecution: false,
  })
  assert.equal(projections.calls.length, 1)
})

test('a missing registry yields an explicit unknown reading', () => {
  assert.deepEqual(readSessionContext(undefined, SESSION), {
    usedTokens: undefined,
    stageId: undefined,
    dispatcherExecution: false,
  })
})
