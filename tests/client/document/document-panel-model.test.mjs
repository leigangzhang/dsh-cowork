/**
 * The work-item panel's pure seam: an openDocument request opens only once per
 * nonce, a document's task reference is null when it has no matching task, and
 * an artifact link path resolves to its work item.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import '../../support/ts-hook.mjs'

const { documentIdForPath, openTarget, taskRefFor } = await import('../../../src/client/document/document-panel-model.ts')

test('openTarget opens a new non-empty request and gates replays', () => {
  const request = { documentId: 'D1', nonce: 1 }
  assert.equal(openTarget(undefined, 0), null)
  assert.equal(openTarget(null, 0), null)
  assert.equal(openTarget({ documentId: '', nonce: 1 }, 0), null)
  assert.equal(openTarget(request, 1), null)
  assert.equal(openTarget({ documentId: 'D1', nonce: 0 }, 0), null)
  assert.equal(openTarget(request, 0), request)
})

test('taskRefFor returns the matching task, or null for a manual or missing one', () => {
  const tasks = [
    { taskId: 'T1', title: '列表视图' },
    { taskId: 'T2', title: '实时推送' },
  ]
  assert.deepEqual(taskRefFor({ item: { taskId: 'T2' } }, tasks), { taskId: 'T2', title: '实时推送' })
  assert.equal(taskRefFor({ item: { taskId: 'T9' } }, tasks), null)
  assert.equal(taskRefFor({ item: { taskId: null } }, tasks), null)
})

test('documentIdForPath resolves an exact item path and ignores a miss', () => {
  const views = [
    { item: { documentId: 'W1', path: 'docs/p2-board.md' } },
    { item: { documentId: 'W2', path: 'docs/p6-runtime-flow.mmd' } },
  ]
  assert.equal(documentIdForPath(views, 'docs/p6-runtime-flow.mmd'), 'W2')
  assert.equal(documentIdForPath(views, 'docs/missing.mmd'), null)
  assert.equal(documentIdForPath(views, 'docs/p2-board.md/extra'), null)
  assert.equal(documentIdForPath(null, 'docs/p6-runtime-flow.mmd'), null)
})
