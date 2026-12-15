/**
 * Pending plan-page navigation requests: each call bumps its nonce and keeps
 * the requested tab/inbox focus or document identity.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const {
  openCoworkPanel,
  openDocument,
  planDocumentSnapshot,
  planNavigationSnapshot,
  subscribePlanDocument,
  subscribePlanNavigation,
} = await import('../../../src/client/plan/host-actions.ts')

test('openCoworkPanel and openDocument record the request without throwing', () => {
  assert.equal(typeof openCoworkPanel, 'function')
  assert.equal(typeof openDocument, 'function')
  assert.deepEqual(planDocumentSnapshot(), { documentId: '', title: '', nonce: 0 })
  openCoworkPanel('plan')
  openCoworkPanel('inbox', 'I-plan-blocker')
  openDocument('doc-1', '方案')
  openDocument('doc-2', '另一份方案')
  assert.deepEqual(planNavigationSnapshot(), { tab: 'inbox', focusInboxItemId: 'I-plan-blocker', nonce: 2 })
})

test('navigation subscribers hear each request and stop after unsubscribe', () => {
  let calls = 0
  const unsubscribe = subscribePlanNavigation(() => { calls += 1 })
  openCoworkPanel('topics', 'I-1')
  const next = planNavigationSnapshot()
  assert.equal(next.tab, 'topics')
  assert.equal(next.focusInboxItemId, 'I-1')
  assert.equal(calls, 1)
  unsubscribe()
  openCoworkPanel('plan')
  assert.equal(calls, 1)
  assert.equal(planNavigationSnapshot().focusInboxItemId, null)
})

test('document subscribers hear each openDocument and stop after unsubscribe', () => {
  const start = planDocumentSnapshot().nonce
  let calls = 0
  const unsubscribe = subscribePlanDocument(() => { calls += 1 })
  openDocument('doc-3', '方案三')
  assert.equal(calls, 1)
  assert.deepEqual(planDocumentSnapshot(), { documentId: 'doc-3', title: '方案三', nonce: start + 1 })
  const previous = planDocumentSnapshot()
  unsubscribe()
  openDocument('doc-4', '方案四')
  assert.equal(calls, 1)
  const next = planDocumentSnapshot()
  assert.equal(next.documentId, 'doc-4')
  assert.equal(next.title, '方案四')
  assert.equal(next.nonce, start + 2)
  assert.notEqual(next, previous)
})
