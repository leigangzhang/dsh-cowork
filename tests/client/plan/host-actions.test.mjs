/**
 * Pending plan-page navigation requests: each call bumps its nonce and keeps
 * the requested tab/inbox focus or document identity.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { openCoworkPanel, openDocument } = await import('../../../src/client/plan/host-actions.ts')

test('openCoworkPanel and openDocument record the request without throwing', () => {
  assert.equal(typeof openCoworkPanel, 'function')
  assert.equal(typeof openDocument, 'function')
  openCoworkPanel('plan')
  openCoworkPanel('inbox', 'I-plan-blocker')
  openDocument('doc-1', '方案')
  openDocument('doc-2', '另一份方案')
})
