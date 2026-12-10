import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const {
  parseAttachmentPublish,
  parseAttachmentRef,
  parseCommentEvent,
  parseArtifactRecord,
} = await import('../../src/store/artifact-schema.ts')

/**
 * Refusal edges of the artifact reader: a damaged attachment or comment row is
 * skipped/null, a record without a file array is null instead of a crash, and
 * optional reply fields stay absent. The happy paths live in the sibling test.
 */

const file = (overrides = {}) => ({
  path: 'src/report.md',
  mediaType: 'text/markdown',
  editable: true,
  size: 12,
  sha256: 'a'.repeat(64),
  revision: 1,
  fsVersion: 'v1',
  missing: false,
  ...overrides,
})

const record = (overrides = {}) => ({
  artifactId: 'artifact-1',
  projectId: 'example.com/acme/repo',
  ownerSessionId: 'session-a',
  title: 'Report',
  type: 'document',
  status: 'draft',
  files: [file()],
  primaryPath: 'src/report.md',
  revision: 1,
  commentCount: 0,
  attachmentCount: 0,
  createdAt: '2026-11-05T03:04:05.006Z',
  updatedAt: '2026-11-05T03:04:05.006Z',
  ...overrides,
})

test('an attachment reference needs every identity field', () => {
  const base = { attachmentId: 'att-1', name: 'a.png', mediaType: 'image/png' }
  assert.notEqual(parseAttachmentRef(base), null)
  for (const overrides of [
    { attachmentId: '' },
    { name: '' },
    { mediaType: '' },
    { attachmentId: undefined },
    { name: 7 },
  ]) {
    assert.equal(parseAttachmentRef({ ...base, ...overrides }), null, JSON.stringify(overrides))
  }
  assert.equal(parseAttachmentRef([]), null)
})

test('a publish row needs version 1, identity and a known source', () => {
  const base = {
    version: 1,
    attachmentId: 'att-1',
    name: 'a.png',
    mediaType: 'image/png',
    source: 'user',
  }
  assert.notEqual(parseAttachmentPublish(base), null)
  assert.equal(parseAttachmentPublish({ ...base, version: 2 }), null)
  assert.equal(parseAttachmentPublish({ ...base, source: 'system' }), null)
  assert.equal(parseAttachmentPublish({ ...base, mediaType: '' }), null)
})

test('a record without a file array is refused without throwing', () => {
  const withoutFiles = record()
  delete withoutFiles.files
  assert.equal(parseArtifactRecord(withoutFiles), null)
  assert.equal(parseArtifactRecord({ ...record(), files: [] }), null)
  assert.equal(parseArtifactRecord(null), null)
})

test('a comment reply keeps author and body and omits an absent session', () => {
  const reply = parseCommentEvent({
    eventId: 'e1',
    commentId: 'c1',
    artifactId: 'artifact-1',
    threadId: 't1',
    revision: 1,
    type: 'reply',
    author: 'user',
    body: 'looks right',
    createdAt: '2026-11-05T03:04:05.006Z',
  })
  assert.notEqual(reply, null)
  assert.equal(reply.type, 'reply')
  assert.equal('sessionId' in reply, false)

  assert.equal(parseCommentEvent({
    eventId: 'e1',
    commentId: 'c1',
    artifactId: 'artifact-1',
    threadId: 't1',
    revision: 1,
    type: 'reply',
    author: 'user',
    createdAt: '2026-11-05T03:04:05.006Z',
  }), null)
  assert.equal(parseCommentEvent({
    eventId: 'e1',
    commentId: 'c1',
    artifactId: 'artifact-1',
    threadId: 't1',
    revision: 1,
    type: 'reply',
    body: 'looks right',
    createdAt: '2026-11-05T03:04:05.006Z',
  }), null)
})
