/**
 * Behavior that only a full watch of the project store's read/write pairs
 * reaches: a sparse thread patch, a multi-thread update, the notice error
 * mapping, review ordering by the record's own timestamp, a stale review path,
 * a repository-relative review pointer, the one-time migration backup, a
 * missing start path for the root walk, and a handoff delivered by its
 * repository-relative path.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const {
  ProjectStore,
  findProjectRoot,
  findProjectRootSync,
} = await import('../../src/store/project-store.ts')

const NOW = new Date('2026-11-10T09:00:00.000Z')
const CREATED_AT = '2026-11-05T03:04:05.006Z'
const EARLIER = '2026-11-05T03:04:05.006Z'
const LATER = '2026-11-07T09:00:00.000Z'

async function withTempDir(run) {
  const path = await mkdtemp(join(tmpdir(), 'dsh-cowork-store-survivor-'))
  try {
    return await run(path)
  } finally {
    await chmod(path, 0o700).catch(() => {})
    await rm(path, { recursive: true, force: true })
  }
}

const thread = (overrides = {}) => ({
  threadId: 'session-a',
  subject: 'wire the store',
  status: 'active',
  cwd: '/repo',
  checkoutPath: null,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  lastHandoffAt: null,
  reviewStatus: null,
  reviewRequestedAt: null,
  reviewedAt: null,
  reviewerSessionId: null,
  latestReviewPath: null,
  ...overrides,
})

const review = (overrides = {}) => ({
  version: 1,
  threadId: 'session-a',
  reviewerSessionId: 'session-reviewer',
  verdict: 'needs_revision',
  summary: 'one fix before merge',
  findings: [{
    id: 'F1',
    severity: 'high',
    problem: 'the merge gate can be skipped',
    requiredFix: 'route the merge through checkMergeGate',
    file: 'src/app/tools.ts',
    line: 42,
  }],
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  createdAt: EARLIER,
  ...overrides,
})

const handoff = (overrides = {}) => ({
  version: 1,
  threadId: 'session-a',
  masterSessionId: 'session-master',
  status: 'awaiting_review',
  subject: 'store works',
  summary: 'implemented the project store',
  decisions: [],
  changedPaths: [],
  artifacts: [],
  verification: [{ command: 'node --test', exitCode: 0, evidence: 'pass' }],
  openIssues: [],
  nextStep: null,
  createdAt: CREATED_AT,
  deliveredAt: null,
  ...overrides,
})

test('a sparse thread patch keeps every review field it omits', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    await store.addThread(thread({
      status: 'awaiting_review',
      lastHandoffAt: LATER,
      reviewStatus: 'needs_revision',
      reviewRequestedAt: LATER,
      reviewedAt: LATER,
      reviewerSessionId: 'session-reviewer',
      latestReviewPath: '/repo/review.json',
    }))

    await store.updateThread('session-a', { subject: 'renamed' })

    const updated = (await store.readIndex()).threads[0]
    assert.equal(updated.subject, 'renamed')
    assert.equal(updated.lastHandoffAt, LATER)
    assert.equal(updated.reviewStatus, 'needs_revision')
    assert.equal(updated.reviewRequestedAt, LATER)
    assert.equal(updated.reviewedAt, LATER)
    assert.equal(updated.reviewerSessionId, 'session-reviewer')
    assert.equal(updated.latestReviewPath, '/repo/review.json')
  })
})

test('updating one thread leaves its neighbours untouched', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    await store.addThread(thread({ threadId: 'session-a', subject: 'first' }))
    await store.addThread(thread({ threadId: 'session-b', subject: 'second' }))

    await store.updateThread('session-a', { subject: 'renamed first' })

    const threads = (await store.readIndex()).threads
    assert.deepEqual(threads.map((entry) => [entry.threadId, entry.subject]), [
      ['session-a', 'renamed first'],
      ['session-b', 'second'],
    ])
  })
})

test('a notice file failure that is not a ledger error keeps its own error', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    // A directory where the ledger file belongs makes the raw read fail with EISDIR.
    await mkdir(store.noticesFile, { recursive: true })

    await assert.rejects(store.readNotices(), (error) => error.code === 'EISDIR')
  })
})

test('review files are ordered by the record timestamp, not the thread id', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    await store.writeReview(review({ threadId: 'zeta', createdAt: EARLIER }))
    await store.writeReview(review({ threadId: 'alpha', createdAt: LATER }))

    const files = await store.listReviews()

    assert.deepEqual(files.map((file) => file.record.threadId), ['zeta', 'alpha'])
  })
})

test('review files tie-break equal timestamps in locale order, not file-name code-unit order', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    const upper = await store.writeReview(review({ threadId: 'B', createdAt: EARLIER }))
    const lower = await store.writeReview(review({ threadId: 'a', createdAt: EARLIER }))
    const expected = [upper.fileName, lower.fileName].sort((left, right) => left.localeCompare(right))
    assert.equal(expected[0], lower.fileName, 'this case needs locale and code-unit order to differ')

    const files = await store.listReviews()

    assert.deepEqual(files.map((file) => file.fileName), expected)
  })
})

test('latestReviews prefers the newest file over a stale index pointer', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    const stale = await store.writeReview(review({ createdAt: EARLIER, verdict: 'needs_revision' }))
    await store.writeReview(review({ createdAt: LATER, verdict: 'pass' }))

    const rows = await store.latestReviews([{ threadId: 'session-a', latestReviewPath: stale.filePath }])

    assert.equal(rows[0].verdict, 'pass')
  })
})

test('a review pointer relative to the repository root still resolves', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    const written = await store.writeReview(review({ verdict: 'pass' }))
    // Move the record out of the reviews directory so the index pointer is the
    // only place `latestReviews` can find it, and store the pointer relative.
    const keptPath = join(repoPath, 'kept', 'session-a-1.json')
    await mkdir(join(repoPath, 'kept'), { recursive: true })
    await rename(written.filePath, keptPath)

    const rows = await store.latestReviews([{ threadId: 'session-a', latestReviewPath: 'kept/session-a-1.json' }])

    assert.equal(rows.length, 1)
    assert.equal(rows[0].verdict, 'pass')
    assert.equal(rows[0].filePath, 'kept/session-a-1.json')
  })
})

test('a second migration keeps the one pristine v1 backup', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await mkdir(store.projectDir, { recursive: true })
    await writeFile(store.backupFile, 'pristine v1 text')
    await writeFile(store.indexFile, JSON.stringify({
      version: 1,
      projectId: 'project-1',
      masterSessionId: 'session-master',
      createdAt: CREATED_AT,
      threads: [thread({ threadId: 'session-a', status: 'new' })],
    }))

    await store.mutateIndexDocument((document) => document)

    assert.equal(await readFile(store.backupFile, 'utf8'), 'pristine v1 text')
  })
})

test('finding the project root tolerates a start path that does not exist', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    const missing = join(repoPath, 'not-created-yet', 'deeper')

    assert.equal(await findProjectRoot(missing), repoPath)
    assert.equal(findProjectRootSync(missing), repoPath)
  })
})

test('finding the project root tolerates a start path below a regular file', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    // A path component that is a file makes `stat` fail with ENOTDIR, which is
    // "no index here", not a reason to stop the walk.
    const belowFile = join(repoPath, 'plain.txt', 'deeper')
    await writeFile(join(repoPath, 'plain.txt'), 'not a directory')

    assert.equal(await findProjectRoot(belowFile), repoPath)
    assert.equal(findProjectRootSync(belowFile), repoPath)
  })
})

test('finding the project root rethrows a start path that cannot be inspected', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    const loop = join(repoPath, 'loop')
    await symlink(loop, loop)

    await assert.rejects(findProjectRoot(loop), (error) => {
      assert.equal(error.code, 'ELOOP')
      assert.equal(error.path, loop, 'the start path error must not be replaced by the index path')
      return true
    })
    assert.throws(() => findProjectRootSync(loop), (error) => {
      assert.equal(error.code, 'ELOOP')
      assert.equal(error.path, loop)
      return true
    })
  })
})

test('a handoff delivered by its repository-relative path is found', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => NOW })
    await store.initIndex('session-master')
    const written = await store.writeHandoff(handoff())
    const relative = written.filePath.slice(repoPath.length + 1)

    const delivered = await store.markHandoffDelivered(relative, LATER)

    assert.equal(delivered.record.deliveredAt, LATER)
    assert.equal((await store.readHandoff(relative)).deliveredAt, LATER)
  })
})
