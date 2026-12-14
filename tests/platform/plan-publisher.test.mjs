import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { createPlanPanelPublisher, formatPanelSseFrame } = await import('../../src/platform/plan-publisher.ts')
const { PANEL_STREAM_NAME } = await import('../../src/protocol/index.ts')

const EVENT = { type: 'event', event: { seq: 7, at: '2026-12-14T00:00:00.000Z', projectId: 'proj', type: 'plan.proposed', actor: 'master', payload: { planId: 'P1', goal: 'g', autonomy: 'manual', approval: 'always' } } }

test('SSE frames carry the fixed event name and the seq id of a domain event', () => {
  const frame = formatPanelSseFrame(EVENT)
  assert.equal(frame, `event: ${PANEL_STREAM_NAME}\nid: 7\ndata: ${JSON.stringify(EVENT)}\n\n`)
  const runtime = formatPanelSseFrame({ type: 'resync', reason: 'gap' })
  assert.equal(runtime, `event: ${PANEL_STREAM_NAME}\ndata: ${JSON.stringify({ type: 'resync', reason: 'gap' })}\n\n`)
})

test('publish reaches only subscribers of the project and isolates listener failures', () => {
  const logs = []
  const publisher = createPlanPanelPublisher({ log: (message) => logs.push(message) })
  const seen = []
  const other = []
  publisher.publish('proj', EVENT)
  const unsubscribe = publisher.subscribe('proj', (event) => seen.push(event))
  const unsubscribeOther = publisher.subscribe('other', (event) => other.push(event))
  publisher.subscribe('proj', () => {
    throw new Error('listener broke')
  })
  publisher.publish('proj', EVENT)
  publisher.publish('other', EVENT)
  assert.deepEqual(seen, [EVENT])
  assert.deepEqual(other, [EVENT])
  assert.match(logs[0], /listener failed: listener broke/)

  unsubscribe()
  unsubscribe()
  unsubscribeOther()
  unsubscribeOther()
  publisher.publish('proj', EVENT)
  assert.equal(seen.length, 1)
})

test('a listener throwing a non-Error value is still contained', () => {
  const logs = []
  const publisher = createPlanPanelPublisher({ log: (message) => logs.push(message) })
  publisher.subscribe('proj', () => {
    throw 'raw failure'
  })
  publisher.publish('proj', EVENT)
  assert.match(logs[0], /raw failure/)
})
