import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import '../support/ts-hook.mjs'
/**
 * `src/store/project-store.ts` value-imports `./store-schema.js` and `./store-migration.js`
 * (the v2 index schema and the v1→v2 migration), and Node's type stripping does
 * not retry a `.js` sibling as `.ts`. This is the same resolve hook
 * tests/review-verdict.test.mjs uses.
 */

const {
  ProjectStore,
  StoreError,
  findProjectRoot,
  findProjectRootSync,
  handoffFileName,
  projectIdFor,
  reviewFileName,
} = await import('../../src/store/project-store.ts')

const execFileAsync = promisify(execFile)

const CREATED_AT = '2026-11-05T03:04:05.006Z'

/** Run one case inside a throwaway directory that is always removed. */
async function withTempDir(run) {
  const path = await mkdtemp(join(tmpdir(), 'dsh-cowork-store-'))
  try {
    return await run(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

/** A clock frozen at one instant. */
const clockAt = (iso) => () => new Date(iso)

/** A thread record with the given overrides. */
const thread = (overrides = {}) => ({
  threadId: 'session-a',
  subject: 'wire the store',
  status: 'new',
  cwd: '/repo',
  checkoutPath: null,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
  lastHandoffAt: null,
  ...overrides,
})

/** A handoff record with the given overrides. */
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
  verification: [{ command: 'node --test tests/store.test.mjs', exitCode: 0, evidence: 'pass 12' }],
  openIssues: [],
  nextStep: null,
  createdAt: CREATED_AT,
  deliveredAt: null,
  ...overrides,
})

/** A review record with the given overrides. */
const review = (overrides = {}) => ({
  version: 1,
  threadId: 'session-a',
  reviewerSessionId: 'session-reviewer',
  verdict: 'needs_revision',
  summary: 'one fix before merge',
  findings: [
    {
      id: 'F1',
      severity: 'high',
      problem: 'the merge gate can be skipped',
      requiredFix: 'route the merge through checkMergeGate',
      file: 'src/app/tools.ts',
      line: 42,
    },
  ],
  verification: [{ command: 'node --test tests/store.test.mjs', exitCode: 0, evidence: 'pass 30' }],
  createdAt: CREATED_AT,
  ...overrides,
})

/** Escape a literal for use inside a RegExp. */
const escapePattern = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Assert a promise rejects with the given StoreError code (and message part). */
async function rejectsStore(promise, code, messagePart) {
  await assert.rejects(promise, (error) => {
    assert.equal(error instanceof StoreError, true, `expected StoreError, got ${error?.constructor?.name}`)
    assert.equal(error.code, code, error.message)
    if (messagePart !== undefined) {
      assert.match(error.message, new RegExp(escapePattern(messagePart)))
    }
    return true
  })
}

/** The permission bits of a path. */
async function modeOf(path) {
  return (await stat(path)).mode & 0o777
}

/** File names in a directory that would mean an uncommitted atomic write or a held lock. */
function residue(names) {
  return names.filter((name) => name.endsWith('.tmp') || name.includes('.lock'))
}

test('initIndex creates the index once and never replaces the master', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({
      repoPath,
      clock: clockAt(CREATED_AT),
      projectId: 'github.com-owner-repo',
    })
    assert.equal(await store.hasIndex(), false)
    await rejectsStore(store.readIndex(), 'store/not-found', store.indexFile)

    // An empty or blank master is refused before the project directory exists.
    await rejectsStore(store.initIndex(''), 'store/invalid', 'masterSessionId')
    await rejectsStore(store.initIndex('   '), 'store/invalid', 'masterSessionId')
    assert.equal(await store.hasIndex(), false)

    const first = await store.initIndex('session-master')
    assert.deepEqual(first, {
      index: {
        version: 1,
        projectId: 'github.com-owner-repo',
        masterSessionId: 'session-master',
        createdAt: CREATED_AT,
        threads: [],
      },
      created: true,
    })
    assert.equal(await store.hasIndex(), true)

    const second = await store.initIndex('session-other')
    assert.equal(second.created, false)
    assert.equal(second.index.masterSessionId, 'session-master')

    // A later init must not move the original creation timestamp either.
    const third = await store.initIndex('session-third')
    assert.equal(third.index.createdAt, CREATED_AT)

    // M7 writes v2 only; the returned `index` is the v1-shaped compatibility view.
    const onDisk = JSON.parse(await readFile(store.indexFile, 'utf8'))
    assert.deepEqual(onDisk, {
      version: 2,
      projectId: 'github.com-owner-repo',
      masterSessionId: 'session-master',
      createdAt: CREATED_AT,
      // M9.1 route target: a fresh index has no focus. v0.6 T3 retired the
      // previous-route field.
      masterFocusTopicId: null,
      topics: [],
      workItems: [],
    })
    assert.equal('threads' in onDisk, false)
    assert.match(await readFile(store.indexFile, 'utf8'), /\n$/)
    assert.equal(await modeOf(store.indexFile), 0o600)
    assert.equal(await modeOf(store.projectDir), 0o700)
    assert.deepEqual(residue(await readdir(store.projectDir)), [])
  })
})

test('rebindMaster moves the master and keeps every other field of the project record', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({
      repoPath,
      clock: clockAt(CREATED_AT),
      projectId: 'github.com-owner-repo',
    })
    await store.initIndex('session-master')
    await store.addThread(thread({ threadId: 'session-thread', subject: 'keep me' }))
    const before = await store.readIndex()

    const rebound = await store.rebindMaster('session-new')
    assert.equal(rebound.masterSessionId, 'session-new')
    assert.equal(rebound.projectId, before.projectId)
    assert.equal(rebound.createdAt, before.createdAt)
    assert.deepEqual(rebound.threads, before.threads)

    const onDisk = JSON.parse(await readFile(store.indexFile, 'utf8'))
    assert.equal(onDisk.version, 2)
    assert.equal(onDisk.masterSessionId, 'session-new')
    assert.deepEqual(
      onDisk.topics.map((topic) => topic.topicId),
      rebound.threads.map((entry) => entry.threadId),
    )
    assert.equal('threads' in onDisk, false)
    assert.match(await readFile(store.indexFile, 'utf8'), /\n$/)
    assert.equal(await modeOf(store.indexFile), 0o600)
    assert.deepEqual(residue(await readdir(store.projectDir)), [])

    // The same id is a no-op that still returns the committed index.
    const again = await store.rebindMaster('session-new')
    assert.deepEqual(again, rebound)
  })
})

test('rebindMaster refuses a missing index without creating the project directory', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await rejectsStore(store.rebindMaster('session-new'), 'store/not-found', store.indexFile)
    assert.equal(await store.hasIndex(), false)
    assert.equal(await stat(store.projectDir).then(() => 'present', (error) => error.code), 'ENOENT',
      'the failed rebind must not create the project directory')
    assert.deepEqual(await readdir(store.projectDir).catch(() => []), [])
    await rejectsStore(store.rebindMaster('   '), 'store/invalid', 'masterSessionId')
  })
})

test('readIndex reports a missing or damaged index without rebuilding it', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await rejectsStore(store.readIndex(), 'store/not-found', join(repoPath, '.dsh-cowork', 'index.json'))
    assert.equal(await store.hasIndex(), false)
    assert.deepEqual(await readdir(store.projectDir).catch(() => []), [])

    await mkdir(store.projectDir, { recursive: true })
    await writeFile(store.indexFile, '{ not json', 'utf8')
    await rejectsStore(store.readIndex(), 'store/corrupt', store.indexFile)
    // The damaged file is still exactly what the writer left behind.
    assert.equal(await readFile(store.indexFile, 'utf8'), '{ not json')

    await writeFile(store.indexFile, JSON.stringify({ version: 2, projectId: 'p' }), 'utf8')
    await rejectsStore(store.readIndex(), 'store/corrupt', store.indexFile)

    const wrongThread = {
      version: 1,
      projectId: 'p',
      masterSessionId: 'm',
      createdAt: CREATED_AT,
      threads: [{ ...thread(), status: 'flying' }],
    }
    await writeFile(store.indexFile, JSON.stringify(wrongThread), 'utf8')
    await rejectsStore(store.readIndex(), 'store/corrupt', store.indexFile)

    const missingDate = { ...wrongThread, threads: [{ ...thread(), createdAt: 'yesterday' }] }
    await writeFile(store.indexFile, JSON.stringify(missingDate), 'utf8')
    await rejectsStore(store.readIndex(), 'store/corrupt', 'createdAt')

    // initIndex must surface the damage instead of silently replacing the file.
    await rejectsStore(store.initIndex('session-master'), 'store/corrupt', store.indexFile)

    // A directory where the document belongs is unreadable damage, not "missing".
    await rm(store.indexFile, { force: true })
    await mkdir(store.indexFile, { recursive: true })
    await rejectsStore(store.readIndex(), 'store/corrupt', 'unreadable')
  })
})

test('permission failures propagate from store reads instead of reading as empty', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await store.initIndex('session-master')
    await store.writeHandoff(handoff())
    await store.writeReview(review())

    // The current test user is not root, so mode 000 really denies the read.
    const denies = async (path, operation) => {
      await chmod(path, 0o000)
      try {
        await assert.rejects(operation(), (error) => {
          assert.equal(error.code, 'EACCES', error.message)
          return true
        })
      } finally {
        await chmod(path, 0o700)
      }
    }

    // A stat that fails is not "no index": only ENOENT/ENOTDIR may read as absent.
    await denies(store.projectDir, () => store.hasIndex())
    // An unreadable evidence directory is an error, not an empty listing.
    await denies(store.handoffsDir, () => store.listHandoffs())
    await denies(store.reviewsDir, () => store.listReviews())

    // Restoring the permissions restores every read.
    assert.equal(await store.hasIndex(), true)
    assert.equal((await store.listHandoffs()).length, 1)
    assert.equal((await store.listReviews()).length, 1)
  })
})

test('concurrent writers serialize and leave no temp or lock residue', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await store.initIndex('session-master')

    const ids = ['session-1', 'session-2', 'session-3', 'session-4', 'session-5', 'session-6']
    await Promise.all(ids.map((threadId) => store.addThread(thread({ threadId, subject: threadId }))))

    const index = await store.readIndex()
    // Lock serializes the writes; acquisition order is the OS's, not the call order,
    // so only "every write landed exactly once" is asserted.
    assert.deepEqual(
      index.threads.map((entry) => entry.threadId).sort(),
      [...ids].sort(),
    )

    // One of several writers racing on the same id wins; the rest see the committed state.
    const outcomes = await Promise.allSettled(
      ids.map((threadId) => store.addThread(thread({ threadId: 'session-race', subject: threadId }))),
    )
    const rejected = outcomes.filter((outcome) => outcome.status === 'rejected')
    assert.equal(rejected.length, ids.length - 1)
    for (const outcome of rejected) {
      assert.equal(outcome.reason.code, 'store/thread-exists')
    }
    assert.equal((await store.readIndex()).threads.filter((entry) => entry.threadId === 'session-race').length, 1)

    const names = await readdir(store.projectDir)
    assert.ok(names.includes('index.json'), names.join(','))
    assert.deepEqual(residue(names), [])
  })
})

test('addThread rejects duplicates and updateThread rejects unknown threads', async () => {
  await withTempDir(async (repoPath) => {
    let now = '2026-11-05T04:00:00.000Z'
    const store = new ProjectStore({ repoPath, clock: () => new Date(now), projectId: 'p' })
    await store.initIndex('session-master')

    await store.addThread(thread())
    await rejectsStore(store.addThread(thread()), 'store/thread-exists', 'session-a')
    await rejectsStore(store.addThread({ ...thread(), threadId: '' }), 'store/invalid-thread', 'threadId')
    const valid = await store.addThread(thread({ threadId: 'session-b' }))
    assert.equal(valid.threads.length, 2)
    await store.mutateIndex((index) => ({ ...index, threads: index.threads.filter((entry) => entry.threadId === 'session-a') }))

    const updated = await store.updateThread('session-a', { status: 'active', subject: 'renamed' })
    assert.equal(updated.threads.length, 1)
    assert.equal(updated.threads[0].status, 'active')
    assert.equal(updated.threads[0].subject, 'renamed')
    assert.equal(updated.threads[0].updatedAt, now)
    assert.equal(updated.threads[0].createdAt, CREATED_AT)
    assert.equal(updated.threads[0].lastHandoffAt, null)

    now = '2026-11-05T05:00:00.000Z'
    const stamped = await store.updateThread('session-a', {
      checkoutPath: '/repo/.dsh-cowork/threads/session-a',
      lastHandoffAt: '2026-11-05T04:30:00.000Z',
    })
    assert.equal(stamped.threads[0].updatedAt, now)
    assert.equal(stamped.threads[0].checkoutPath, '/repo/.dsh-cowork/threads/session-a')
    // The legacy name is gone from the record, so a rewrite cannot resurrect it.
    assert.equal('worktreePath' in stamped.threads[0], false)
    assert.equal(stamped.threads[0].lastHandoffAt, '2026-11-05T04:30:00.000Z')
    // Untouched fields survive the merge.
    assert.equal(stamped.threads[0].subject, 'renamed')

    const explicit = await store.updateThread('session-a', { updatedAt: '2026-01-01T00:00:00.000Z' })
    assert.equal(explicit.threads[0].updatedAt, '2026-01-01T00:00:00.000Z')

    await rejectsStore(store.updateThread('session-nope', { status: 'done' }), 'store/thread-not-found', 'session-nope')
    // A status outside the six lifecycle states is refused before any read or write.
    await rejectsStore(
      store.updateThread('session-a', { status: 'flying' }),
      'store/invalid',
      'thread status must be one of',
    )
    // The failed update wrote nothing.
    assert.equal((await store.readIndex()).threads.length, 1)
  })
})

test('writeHandoff names the file from createdAt and refuses to overwrite', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await store.initIndex('session-master')

    const written = await store.writeHandoff(handoff())
    assert.equal(written.fileName, 'session-a-20261105T030405006Z.json')
    assert.equal(written.filePath, join(store.handoffsDir, written.fileName))
    assert.equal(written.record.deliveredAt, null)
    assert.deepEqual(JSON.parse(await readFile(written.filePath, 'utf8')), handoff())
    assert.equal(await modeOf(written.filePath), 0o600)
    assert.equal(await modeOf(store.handoffsDir), 0o700)
    assert.deepEqual(residue(await readdir(store.handoffsDir)), [])

    await rejectsStore(store.writeHandoff(handoff()), 'store/handoff-exists', written.fileName)
    assert.equal(await readFile(written.filePath, 'utf8'), `${JSON.stringify(handoff(), null, 2)}\n`)

    const custom = await store.writeHandoff(handoff({ subject: 'custom name' }), 'custom.json')
    assert.equal(custom.fileName, 'custom.json')
    assert.equal(custom.filePath, join(store.handoffsDir, 'custom.json'))

    await rejectsStore(store.writeHandoff(handoff(), '../escape.json'), 'store/invalid', 'escape.json')
    await rejectsStore(store.writeHandoff({ ...handoff(), status: 'new' }), 'store/invalid-handoff', 'status')
    await rejectsStore(
      store.writeHandoff({ ...handoff(), verification: [] }),
      'store/invalid-handoff',
      'verification',
    )
  })
})

test('listHandoffs orders by createdAt, not by file name', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    // No handoff directory yet: an empty project lists nothing instead of failing.
    assert.deepEqual(await store.listHandoffs(), [])

    await store.initIndex('session-master')
    const late = await store.writeHandoff(
      handoff({ createdAt: '2026-11-05T03:00:09.000Z', subject: 'late' }),
      'a-late.json',
    )
    const early = await store.writeHandoff(
      handoff({ createdAt: '2026-11-05T03:00:01.000Z', subject: 'early' }),
      'z-early.json',
    )
    const middle = await store.writeHandoff(handoff({ createdAt: '2026-11-05T03:00:05.000Z' }))
    const tieA = await store.writeHandoff(
      handoff({ createdAt: '2026-11-05T03:00:07.000Z', subject: 'tie' }),
      'b-tie.json',
    )
    const tieB = await store.writeHandoff(
      handoff({ createdAt: '2026-11-05T03:00:07.000Z', subject: 'tie' }),
      'a-tie.json',
    )
    // A non-JSON file in the directory is not a handoff.
    await writeFile(join(store.handoffsDir, 'notes.txt'), 'ignore me', 'utf8')

    const files = await store.listHandoffs()
    assert.deepEqual(
      files.map((file) => file.fileName),
      [early.fileName, middle.fileName, tieB.fileName, tieA.fileName, late.fileName],
    )
    assert.deepEqual(
      files.map((file) => file.record.createdAt),
      [
        '2026-11-05T03:00:01.000Z',
        '2026-11-05T03:00:05.000Z',
        '2026-11-05T03:00:07.000Z',
        '2026-11-05T03:00:07.000Z',
        '2026-11-05T03:00:09.000Z',
      ],
    )
    assert.equal(files[0].filePath, early.filePath)
  })
})

test('listHandoffs tie-breaks equal timestamps in locale order, not file-name code-unit order', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await store.initIndex('session-master')
    const upper = await store.writeHandoff(
      handoff({ threadId: 'B', createdAt: '2026-11-05T03:00:07.000Z' }),
      'B-tie.json',
    )
    const lower = await store.writeHandoff(
      handoff({ threadId: 'a', createdAt: '2026-11-05T03:00:07.000Z' }),
      'a-tie.json',
    )
    const expected = [upper.fileName, lower.fileName].sort((left, right) => left.localeCompare(right))
    assert.equal(expected[0], lower.fileName, 'this case needs locale and code-unit order to differ')

    const files = await store.listHandoffs()

    assert.deepEqual(files.map((file) => file.fileName), expected)
  })
})

test('listHandoffs and readHandoff surface a damaged handoff with its path', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await mkdir(store.handoffsDir, { recursive: true })
    const broken = join(store.handoffsDir, 'broken.json')
    await writeFile(broken, '{ "version": 1,', 'utf8')
    await rejectsStore(store.listHandoffs(), 'store/corrupt', broken)
    await rejectsStore(store.readHandoff(broken), 'store/corrupt', broken)

    const wrongShape = join(store.handoffsDir, 'wrong-shape.json')
    await writeFile(wrongShape, JSON.stringify(handoff({ status: 'active' })), 'utf8')
    await rejectsStore(store.readHandoff(wrongShape), 'store/corrupt', 'status')

    await rejectsStore(store.readHandoff(join(store.handoffsDir, 'absent.json')), 'store/not-found', 'absent.json')
  })
})

test('markHandoffDelivered rewrites only deliveredAt', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await store.initIndex('session-master')
    const written = await store.writeHandoff(handoff({ decisions: ['keep the store dumb'] }))

    const deliveredAt = '2026-11-05T06:00:00.000Z'
    const marked = await store.markHandoffDelivered(written.filePath, deliveredAt)
    assert.equal(marked.filePath, written.filePath)
    assert.equal(marked.fileName, written.fileName)
    assert.equal(marked.record.deliveredAt, deliveredAt)
    assert.deepEqual({ ...marked.record, deliveredAt: null }, handoff({ decisions: ['keep the store dumb'] }))
    assert.deepEqual(JSON.parse(await readFile(written.filePath, 'utf8')), marked.record)
    assert.deepEqual(residue(await readdir(store.handoffsDir)), [])

    // Reading it back through the public reader agrees with the returned record.
    assert.deepEqual(await store.readHandoff(written.filePath), marked.record)
    await rejectsStore(store.markHandoffDelivered(written.filePath, 'not-a-date'), 'store/invalid', 'deliveredAt')
  })
})

test('findProjectRoot walks up to the directory holding the index', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    assert.equal(await findProjectRoot(repoPath), null)

    // A `.dsh-cowork` directory without an index is not a project.
    await mkdir(store.projectDir, { recursive: true })
    assert.equal(await findProjectRoot(repoPath), null)

    await store.initIndex('session-master')
    const nested = join(repoPath, 'src', 'deep', 'deeper')
    await mkdir(nested, { recursive: true })
    assert.equal(await findProjectRoot(nested), repoPath)
    assert.equal(await findProjectRoot(repoPath), repoPath)

    const file = join(nested, 'note.txt')
    await writeFile(file, 'hi', 'utf8')
    assert.equal(await findProjectRoot(file), repoPath)

    // The nearest project wins, even when a parent is also a project.
    const child = join(repoPath, 'packages', 'child')
    const childStore = new ProjectStore({ repoPath: child, clock: clockAt(CREATED_AT), projectId: 'child' })
    await childStore.initIndex('session-child-master')
    assert.equal(await findProjectRoot(join(child, 'src')), child)

    // A directory outside any project reports no project.
    const outside = await mkdtemp(join(tmpdir(), 'dsh-cowork-outside-'))
    try {
      assert.equal(await findProjectRoot(outside), null)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})

test('readIndex reads a pre-M2 index that still says worktreePath', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await mkdir(store.projectDir, { recursive: true })
    const legacyThread = {
      threadId: 'session-old',
      subject: 'before the rename',
      status: 'new',
      cwd: '/repo',
      worktreePath: '/legacy/wt',
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      lastHandoffAt: null,
    }
    const indexFile = (threads) => JSON.stringify({
      version: 1,
      projectId: 'p',
      masterSessionId: 'm',
      createdAt: CREATED_AT,
      threads,
    })

    await writeFile(store.indexFile, indexFile([legacyThread]), 'utf8')
    const index = await store.readIndex()
    assert.equal(index.threads[0].checkoutPath, '/legacy/wt')
    assert.equal('worktreePath' in index.threads[0], false)
    // M3 review fields: a pre-M3 index has none of them, so every one reads null.
    for (const field of ['reviewStatus', 'reviewRequestedAt', 'reviewedAt', 'reviewerSessionId', 'latestReviewPath']) {
      assert.equal(index.threads[0][field], null, field)
      assert.equal(field in index.threads[0], true, `${field} is filled, not absent`)
    }

    // Neither field means "no checkout", not a corrupt index.
    const plain = { ...legacyThread, threadId: 'session-plain' }
    delete plain.worktreePath
    await writeFile(store.indexFile, indexFile([plain]), 'utf8')
    assert.equal((await store.readIndex()).threads[0].checkoutPath, null)

    // A rewrite emits checkoutPath only; the legacy name never comes back.
    await writeFile(store.indexFile, indexFile([legacyThread]), 'utf8')
    const updated = await store.updateThread('session-old', { status: 'active' })
    assert.equal(updated.threads[0].checkoutPath, '/legacy/wt')
    const onDisk = JSON.parse(await readFile(store.indexFile, 'utf8'))
    assert.equal(onDisk.version, 2)
    assert.equal(onDisk.topics[0].legacyCheckoutPath, '/legacy/wt')
    assert.equal('worktreePath' in onDisk.topics[0], false)
    assert.equal('threads' in onDisk, false)
  })
})

test('readText and writeTextAtomic give the memory files the atomic path and the store lock', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    const memoryFile = join(store.projectDir, 'memory', 'facts.md')
    assert.equal(await store.readText(memoryFile), null)

    const content = '## a\n\nb\n\n(来源: s; 2026-11-05T00:00:00.000Z)\n'
    await store.writeTextAtomic(memoryFile, content)
    assert.equal(await store.readText(memoryFile), content)
    assert.equal(await modeOf(memoryFile), 0o600)
    assert.equal(await modeOf(dirname(memoryFile)), 0o700)
    assert.deepEqual(residue(await readdir(dirname(memoryFile))), [])

    // A caller-side read-modify-write cycle serializes through the same lock.
    let running = 0
    let peak = 0
    await Promise.all([1, 2, 3].map(() => store.withWriteLock(async () => {
      running += 1
      peak = Math.max(peak, running)
      await new Promise((resolveWait) => setTimeout(resolveWait, 5))
      running -= 1
    })))
    assert.equal(peak, 1, 'withWriteLock must serialize its operations')
  })
})

test('findProjectRootSync matches the async walk-up', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    assert.equal(findProjectRootSync(repoPath), null)
    assert.equal(await findProjectRoot(repoPath), null)

    await store.initIndex('session-master')
    const nested = join(repoPath, 'src', 'deep')
    await mkdir(nested, { recursive: true })
    assert.equal(findProjectRootSync(nested), repoPath)
    assert.equal(findProjectRootSync(join(nested, 'not-created.txt')), repoPath)
    assert.equal(findProjectRootSync(nested), await findProjectRoot(nested))

    const outside = await mkdtemp(join(tmpdir(), 'dsh-cowork-outside-'))
    try {
      assert.equal(findProjectRootSync(outside), null)
    } finally {
      await rm(outside, { recursive: true, force: true })
    }
  })
})

test('handoffFileName stamps UTC with milliseconds', () => {
  assert.equal(
    handoffFileName('session-x', new Date('2026-11-05T03:04:05.006Z')),
    'session-x-20261105T030405006Z.json',
  )
  assert.equal(
    handoffFileName('session-x', new Date('2026-01-02T03:04:05.006+08:00')),
    'session-x-20260101T190405006Z.json',
  )
  assert.equal(handoffFileName('session-x', new Date('2026-11-05T00:00:00.000Z')), 'session-x-20261105T000000000Z.json')
  // A Date the stamp format cannot express is a store error, not a broken name.
  assert.throws(
    () => handoffFileName('session-x', new Date(Number.NaN)),
    (error) => {
      assert.equal(error instanceof StoreError, true)
      assert.equal(error.code, 'store/invalid-time')
      assert.match(error.message, /handoff createdAt is not a valid Date/)
      return true
    },
  )
})

test('projectIdFor prefers a normalized origin remote and hashes the path otherwise', async () => {
  await withTempDir(async (repoPath) => {
    const git = (args) =>
      execFileAsync('git', args, {
        cwd: repoPath,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
      })

    await git(['init', '-q', '-b', 'main'])
    // No remote yet: the id is the truncated hash of the real path.
    const expected = createHash('sha256').update(await realpath(repoPath)).digest('hex').slice(0, 12)
    assert.equal(await projectIdFor(repoPath), expected)

    await git(['remote', 'add', 'origin', 'https://github.com/Owner/Repo.git'])
    assert.equal(await projectIdFor(repoPath), 'github.com-owner-repo')

    await git(['remote', 'set-url', 'origin', 'git@github.com:Owner/Repo.git'])
    assert.equal(await projectIdFor(repoPath), 'github.com-owner-repo')

    await git(['remote', 'set-url', 'origin', 'https://GitHub.com:8443/Owner/Repo.git'])
    assert.equal(await projectIdFor(repoPath), 'github.com-owner-repo')

    await git(['remote', 'set-url', 'origin', 'ssh://git@gitlab.example.com/Group/Sub.Repo.git'])
    assert.equal(await projectIdFor(repoPath), 'gitlab.example.com-group-sub-repo')

    // initIndex without an explicit id derives the same id the standalone helper reports.
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT) })
    const created = await store.initIndex('session-master')
    assert.equal(created.index.projectId, 'gitlab.example.com-group-sub-repo')

    // An origin that is not a parseable URL yields no identity; the path hash wins.
    await git(['remote', 'set-url', 'origin', 'https://'])
    assert.equal(await projectIdFor(repoPath), expected)

    // A local-path origin is not an scp-like remote: it is unparseable, so the
    // path hash wins instead of entering the scp branch.
    await git(['remote', 'set-url', 'origin', '../sibling-repo'])
    assert.equal(await projectIdFor(repoPath), expected)
  })

  // A directory that is not a repository at all falls back to the path hash.
  await withTempDir(async (plainPath) => {
    const expected = createHash('sha256').update(await realpath(plainPath)).digest('hex').slice(0, 12)
    assert.equal(await projectIdFor(plainPath), expected)
  })
})

// ---------------------------------------------------------------------------
// M3 reviews
// ---------------------------------------------------------------------------

test('reviewFileName stamps UTC with milliseconds, like a handoff', () => {
  assert.equal(
    reviewFileName('session-x', new Date('2026-11-05T03:04:05.006Z')),
    'session-x-20261105T030405006Z.json',
  )
  assert.equal(
    reviewFileName('session-x', new Date('2026-01-02T03:04:05.006+08:00')),
    'session-x-20260101T190405006Z.json',
  )
  assert.throws(
    () => reviewFileName('session-x', new Date(Number.NaN)),
    (error) => {
      assert.equal(error instanceof StoreError, true)
      assert.equal(error.code, 'store/invalid-time')
      return true
    },
  )
})

test('writeReview stores one file under reviews/ and refuses to overwrite it', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    const record = review()

    const written = await store.writeReview(record)

    assert.equal(written.fileName, reviewFileName(record.threadId, new Date(record.createdAt)))
    assert.equal(written.filePath, join(store.reviewsDir, written.fileName))
    assert.deepEqual(written.record, record)
    assert.deepEqual(await store.readReview(written.filePath), record)
    assert.equal(await modeOf(store.reviewsDir), 0o700)
    assert.equal(await modeOf(written.filePath), 0o600)
    assert.deepEqual(await store.listReviews(), [written])

    // A second verdict for the same thread and instant must not overwrite evidence.
    await rejectsStore(store.writeReview(record), 'store/review-exists', written.filePath)
    assert.deepEqual(await store.listReviews(), [written])
  })
})

test('listReviews orders by createdAt, then by file name', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    const newer = review({ createdAt: '2026-11-05T05:00:00.000Z', verdict: 'pass', findings: [] })
    const older = review({ createdAt: '2026-11-05T04:00:00.000Z' })

    // Written out of order on purpose: the listing sorts records, not writes.
    await store.writeReview(newer)
    await store.writeReview(older)

    const listed = await store.listReviews()
    assert.deepEqual(listed.map((file) => file.record.verdict), ['needs_revision', 'pass'])
    assert.deepEqual(listed.map((file) => file.record.createdAt), [older.createdAt, newer.createdAt])
    // An absent reviews directory is an empty list, not an error.
    assert.deepEqual(await new ProjectStore({ repoPath: join(repoPath, 'empty') }).listReviews(), [])

    // A createdAt tie falls back to the file name, so the order is deterministic.
    const sameTimeLate = review({ threadId: 'session-z', createdAt: '2026-11-05T06:00:00.000Z' })
    const sameTimeEarly = review({ threadId: 'session-a', createdAt: sameTimeLate.createdAt })
    await store.writeReview(sameTimeLate)
    await store.writeReview(sameTimeEarly)
    const tied = (await store.listReviews()).filter((file) => file.record.createdAt === sameTimeLate.createdAt)
    assert.deepEqual(
      tied.map((file) => file.fileName),
      [
        reviewFileName('session-a', new Date(sameTimeLate.createdAt)),
        reviewFileName('session-z', new Date(sameTimeLate.createdAt)),
      ],
    )
  })
})

test('writeReview rejects an invalid record without writing a file', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })

    await rejectsStore(store.writeReview(review({ findings: [] })), 'store/invalid-review', 'findings')
    await rejectsStore(store.writeReview(review({ verdict: 'pending' })), 'store/invalid-review', 'verdict')
    await rejectsStore(store.writeReview(review({ version: 2 })), 'store/invalid-review', 'version')
    await rejectsStore(store.writeReview(review({ createdAt: 'yesterday' })), 'store/invalid-review', 'createdAt')
    await rejectsStore(
      store.writeReview(review({ findings: [{ id: 'F1', severity: 'fatal', problem: 'x', requiredFix: 'y' }] })),
      'store/invalid-review',
      'severity',
    )

    assert.deepEqual(await store.listReviews(), [])
  })
})

test('a damaged review file is reported as store/corrupt, never skipped', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    const written = await store.writeReview(review())

    await writeFile(written.filePath, '{ not json', 'utf8')
    await rejectsStore(store.readReview(written.filePath), 'store/corrupt', written.filePath)
    await rejectsStore(store.listReviews(), 'store/corrupt', written.filePath)

    // Valid JSON that breaks the schema is corrupt too.
    await writeFile(written.filePath, JSON.stringify({ version: 1, threadId: 'session-a' }), 'utf8')
    await rejectsStore(store.readReview(written.filePath), 'store/corrupt', 'review.verdict')
  })
})

test('updateThread writes the M3 review fields and leaves the rest alone', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await store.initIndex('session-master')
    const added = await store.addThread(thread())
    assert.equal(added.threads[0].reviewStatus, null)
    assert.equal(added.threads[0].reviewRequestedAt, null)
    assert.equal(added.threads[0].reviewedAt, null)
    assert.equal(added.threads[0].reviewerSessionId, null)
    assert.equal(added.threads[0].latestReviewPath, null)

    const record = review()
    const updated = await store.updateThread('session-a', {
      status: 'done',
      reviewStatus: 'needs_revision',
      reviewRequestedAt: '2026-11-05T03:00:00.000Z',
      reviewedAt: record.createdAt,
      reviewerSessionId: record.reviewerSessionId,
      latestReviewPath: '/repo/.dsh-cowork/reviews/session-a.json',
    })

    const updatedThread = updated.threads[0]
    assert.equal(updatedThread.status, 'done')
    assert.equal(updatedThread.reviewStatus, 'needs_revision')
    assert.equal(updatedThread.reviewRequestedAt, '2026-11-05T03:00:00.000Z')
    assert.equal(updatedThread.reviewedAt, record.createdAt)
    assert.equal(updatedThread.reviewerSessionId, 'session-reviewer')
    assert.equal(updatedThread.latestReviewPath, '/repo/.dsh-cowork/reviews/session-a.json')
    // The sparse-patch rule still holds: absent fields keep their stored value.
    assert.equal(updatedThread.createdAt, CREATED_AT)
    assert.equal(updatedThread.lastHandoffAt, null)

    // A bad review state is refused before the index is rewritten.
    await rejectsStore(
      store.updateThread('session-a', { reviewStatus: 'approved' }),
      'store/invalid',
      'reviewStatus',
    )
  })
})

test('latestReviews reports the newest review per thread and degrades unreadable files', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    const older = await store.writeReview(review({ createdAt: '2026-11-05T04:00:00.000Z' }))
    const newer = await store.writeReview(
      review({ createdAt: '2026-11-05T05:00:00.000Z', verdict: 'pass', findings: [] }),
    )
    const other = await store.writeReview(
      review({ threadId: 'session-b', createdAt: '2026-11-05T04:30:00.000Z', verdict: 'reject' }),
    )

    const threads = [
      { threadId: 'session-a', latestReviewPath: newer.filePath },
      { threadId: 'session-b', latestReviewPath: other.filePath },
      { threadId: 'session-missing', latestReviewPath: null },
    ]
    const rows = await store.latestReviews(threads)
    assert.deepEqual(rows, [
      {
        threadId: 'session-a',
        verdict: 'pass',
        summary: newer.record.summary,
        reviewedAt: newer.record.createdAt,
        filePath: newer.filePath,
      },
      {
        threadId: 'session-b',
        verdict: 'reject',
        summary: other.record.summary,
        reviewedAt: other.record.createdAt,
        filePath: other.filePath,
      },
    ])
    assert.equal(older.record.verdict, 'needs_revision')

    // A damaged review file must not fail the projection: the index pointer is used.
    await writeFile(newer.filePath, '{ nope', 'utf8')
    const degraded = await store.latestReviews(threads)
    assert.deepEqual(degraded.map((row) => row.threadId), ['session-b'])

    // A missing pointer and a missing file both mean "no review".
    const empty = await store.latestReviews([{ threadId: 'session-a', latestReviewPath: join(repoPath, 'gone.json') }])
    assert.deepEqual(empty, [])
  })
})

test('a JSON null project index is corrupt, not a crash', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await mkdir(store.projectDir, { recursive: true })
    await writeFile(store.indexFile, 'null\n')

    await rejectsStore(store.readIndexDocument(), 'store/corrupt', store.indexFile)
  })
})

test('a v1 index that fails the schema is refused before the migration prefix', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: clockAt(CREATED_AT), projectId: 'p' })
    await mkdir(store.projectDir, { recursive: true })
    await writeFile(store.indexFile, JSON.stringify({
      version: 1,
      projectId: 'project-1',
      masterSessionId: 'session-master',
      createdAt: CREATED_AT,
      threads: [{
        threadId: 'session-a',
        status: 'new',
        cwd: '/repo',
        checkoutPath: null,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
      }],
    }))

    await assert.rejects(store.readIndexDocument(), (error) => {
      assert.equal(error.code, 'store/corrupt')
      assert.match(error.message, /index\.threads\[0\]\.subject/)
      assert.equal(error.message.includes('migration/invalid'), false,
        'the schema problems are reported by the reader, not by the migration')
      return true
    })
  })
})
