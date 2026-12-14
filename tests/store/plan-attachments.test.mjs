import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const { AttachmentStoreError, PlanAttachmentStore } = await import('../../src/store/plan-attachments.ts')
const { COMMENT_ATTACHMENT_MAX_BYTES, COMMENT_ATTACHMENT_MAX_COUNT } = await import('../../src/protocol/index.ts')

const CLOCK = () => new Date('2026-12-14T02:03:04.000Z')

async function withTmp(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cowork-plan-attachments-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function attachmentFile(repo, documentId, attachmentId) {
  return join(repo, '.dsh-cowork', 'attachments', documentId, attachmentId)
}

function bytes(text) {
  return new TextEncoder().encode(text)
}

test('attachments are stored per document and can be read, listed and removed', async () => {
  await withTmp(async (repo) => {
    const store = new PlanAttachmentStore({ repoPath: repo, clock: CLOCK })
    const saved = await store.save({ documentId: 'doc-a', commentId: 'c1', attachmentId: 'c1-1', bytes: bytes('hello') })
    assert.deepEqual(saved, { documentId: 'doc-a', attachmentId: 'c1-1', size: 5 })
    const file = attachmentFile(repo, 'doc-a', 'c1-1')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.equal(new TextDecoder().decode(await store.read('doc-a', 'c1-1')), 'hello')
    assert.equal(await store.read('doc-a', 'missing'), null)
    await store.save({ documentId: 'doc-b', commentId: 'c1', attachmentId: 'c1-1', bytes: bytes('other') })
    await store.save({ documentId: 'doc-a', commentId: 'c2', attachmentId: 'c2-1', bytes: bytes('two') })
    assert.deepEqual(await store.list('doc-a'), ['c1-1', 'c2-1'])
    assert.deepEqual(await store.list('doc-b'), ['c1-1'])
    assert.deepEqual(await store.list('doc-missing'), [])
    assert.equal(await store.remove('doc-a', 'c1-1'), true)
    assert.equal(await store.remove('doc-a', 'c1-1'), false)
    assert.equal(await store.read('doc-a', 'c1-1'), null)
    assert.deepEqual(await store.list('doc-a'), ['c2-1'])
  })
})

test('attachment size and per-comment count limits are enforced', async () => {
  await withTmp(async (repo) => {
    const store = new PlanAttachmentStore({ repoPath: repo, clock: CLOCK })
    await assert.rejects(
      () => store.save({
        documentId: 'doc-a',
        commentId: 'c1',
        attachmentId: 'c1-1',
        bytes: new Uint8Array(COMMENT_ATTACHMENT_MAX_BYTES + 1),
      }),
      (error) => error instanceof AttachmentStoreError && error.code === 'attachment/too-large',
    )
    await assert.rejects(
      () => store.save({ documentId: 'doc-a', commentId: 'c1', attachmentId: 'c2-1', bytes: bytes('x') }),
      (error) => error instanceof AttachmentStoreError && error.code === 'attachment/invalid',
    )
    await assert.rejects(
      () => store.save({ documentId: 'doc-a', commentId: 'c1', attachmentId: 'c1-1', bytes: 'not-bytes' }),
      (error) => error instanceof AttachmentStoreError && error.code === 'attachment/invalid',
    )
    for (let index = 1; index <= COMMENT_ATTACHMENT_MAX_COUNT; index += 1) {
      await store.save({
        documentId: 'doc-a',
        commentId: 'c1',
        attachmentId: `c1-${String(index)}`,
        bytes: bytes(String(index)),
      })
    }
    await assert.rejects(
      () => store.save({ documentId: 'doc-a', commentId: 'c1', attachmentId: 'c1-7', bytes: bytes('7') }),
      (error) => error instanceof AttachmentStoreError && error.code === 'attachment/too-many',
    )
    await store.save({ documentId: 'doc-a', commentId: 'c1', attachmentId: 'c1-1', bytes: bytes('replaced') })
    assert.equal(new TextDecoder().decode(await store.read('doc-a', 'c1-1')), 'replaced')
  })
})

test('attachment cleanup removes deleted documents and dereferenced files and records one event', async () => {
  await withTmp(async (repo) => {
    const store = new PlanAttachmentStore({ repoPath: repo, clock: CLOCK })
    await store.save({ documentId: 'doc-live', commentId: 'c1', attachmentId: 'c1-1', bytes: bytes('keep') })
    await store.save({ documentId: 'doc-live', commentId: 'c1', attachmentId: 'c1-2', bytes: bytes('drop') })
    await store.save({ documentId: 'doc-gone', commentId: 'c2', attachmentId: 'c2-1', bytes: bytes('gone') })
    await writeFile(attachmentFile(repo, 'doc-live', 'stray.bin'), 'stray', 'utf8')
    const report = await store.cleanup([{ documentId: 'doc-live', attachmentIds: ['c1-1'] }])
    assert.deepEqual(report.removedFiles.sort(), ['doc-gone/c2-1', 'doc-live/c1-2', 'doc-live/stray.bin'])
    assert.deepEqual(report.removedDocuments, ['doc-gone'])
    assert.equal(report.keptFiles, 1)
    assert.equal(report.scannedDocuments, 2)
    assert.equal(new TextDecoder().decode(await store.read('doc-live', 'c1-1')), 'keep')
    await assert.rejects(() => stat(attachmentFile(repo, 'doc-gone', 'c2-1')), /ENOENT/)
    const events = await store.audit.read()
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'attachments.cleaned')
    assert.deepEqual(events[0].payload.removedFiles, report.removedFiles)
    const second = await store.cleanup([{ documentId: 'doc-live', attachmentIds: ['c1-1'] }])
    assert.deepEqual(second.removedFiles, [])
    assert.deepEqual(second.removedDocuments, [])
    assert.equal((await store.audit.read()).length, 2)
    assert.equal((await new PlanAttachmentStore({ repoPath: join(repo, 'empty') }).cleanup([])).scannedDocuments, 0)
  })
})

test('path guards reject traversal and filesystem damage fails closed', async () => {
  await withTmp(async (repo) => {
    const store = new PlanAttachmentStore({ repoPath: repo, clock: CLOCK })
    await assert.rejects(
      () => store.save({ documentId: '../escape', commentId: 'c1', attachmentId: 'c1-1', bytes: bytes('x') }),
      (error) => error instanceof AttachmentStoreError && error.code === 'attachment/invalid',
    )
    await assert.rejects(() => store.read('..', 'c1-1'), /not a safe path segment/)
    await assert.rejects(() => store.remove('doc-a', 'c1-1/../../x'), /not a safe path segment/)
    await assert.rejects(() => store.list('../escape'), /not a safe path segment/)
    await assert.rejects(
      () => store.cleanup([{ documentId: '../escape', attachmentIds: [] }]),
      /not a safe path segment/,
    )
    await assert.rejects(
      () => store.cleanup([{ documentId: 'doc-a', attachmentIds: ['../escape'] }]),
      /not a safe path segment/,
    )
    await mkdir(attachmentFile(repo, 'doc-a', 'c1-1'), { recursive: true })
    await assert.rejects(() => store.read('doc-a', 'c1-1'))
    await assert.rejects(() => store.remove('doc-a', 'c1-1'))
    await mkdir(join(repo, '.dsh-cowork', 'attachments'), { recursive: true })
    await writeFile(join(repo, '.dsh-cowork', 'attachments', 'doc-file'), 'file not directory', 'utf8')
    await assert.rejects(() => store.list('doc-file'))
    const brokenRoot = join(repo, 'broken-root')
    await mkdir(join(brokenRoot, '.dsh-cowork'), { recursive: true })
    await writeFile(join(brokenRoot, '.dsh-cowork', 'attachments'), 'not a directory', 'utf8')
    await assert.rejects(() => new PlanAttachmentStore({ repoPath: brokenRoot }).cleanup([]))
    await assert.rejects(
      () => store.save({ documentId: 'doc-a', commentId: 'c1', attachmentId: 'c1-1', bytes: new Uint8Array(COMMENT_ATTACHMENT_MAX_BYTES + 1) }),
      /exceeds/,
    )
    assert.equal(await store.read('doc-missing', 'c1-1'), null)
  })
})
