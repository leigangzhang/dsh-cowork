import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const { ProjectStore } = await import('../../src/store/project-store.ts')

/**
 * Edge behavior of the project store: the default clock is usable, a re-bind
 * to the same master writes nothing, a sparse thread patch leaves every other
 * field alone, and the activity read honours its limit at 0 and above.
 */

const CREATED_AT = '2026-11-05T03:04:05.006Z'

async function withTempDir(run) {
  const path = await mkdtemp(join(tmpdir(), 'dsh-cowork-store-edge-'))
  try {
    return await run(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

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

test('a store without an injected clock still stamps timestamps', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath })
    const before = Date.now()
    const { created, index } = await store.initIndex('session-master')
    assert.equal(created, true)
    const stamped = Date.parse(index.createdAt)
    assert.ok(stamped >= before - 1000 && stamped <= Date.now() + 1000, index.createdAt)
  })
})

test('a re-bind to the same master leaves the index bytes untouched', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    await store.initIndex('session-master')
    const file = join(repoPath, '.dsh-cowork', 'index.json')
    const before = await readFile(file, 'utf8')
    await store.rebindMaster('session-master')
    assert.equal(await readFile(file, 'utf8'), before)
  })
})

test('a thread added without the review fields stores them as null', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    await store.initIndex('session-master')
    const index = await store.addThread(thread())
    const stored = index.threads.find((entry) => entry.threadId === 'session-a')
    assert.equal(stored.reviewStatus, null)
    assert.equal(stored.reviewRequestedAt, null)
    assert.equal(stored.reviewedAt, null)
    assert.equal(stored.reviewerSessionId, null)
    assert.equal(stored.latestReviewPath, null)
  })
})

test('a sparse thread patch keeps every field it does not name', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    await store.initIndex('session-master')
    await store.addThread(thread())
    const patched = await store.updateThread('session-a', { subject: 'new subject' })
    const row = patched.threads.find((entry) => entry.threadId === 'session-a')
    assert.equal(row.subject, 'new subject')
    assert.equal(row.status, 'new')
    assert.equal(row.cwd, '/repo')
    assert.equal(row.checkoutPath, null)
    assert.equal(row.createdAt, CREATED_AT)
  })
})

test('a null review field patch clears it instead of leaving the old value', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    await store.initIndex('session-master')
    await store.addThread(thread({ status: 'active' }))
    await store.updateThread('session-a', { reviewedAt: CREATED_AT, reviewStatus: 'pass' })
    const cleared = await store.updateThread('session-a', { reviewedAt: null, reviewStatus: null })
    const row = cleared.threads.find((entry) => entry.threadId === 'session-a')
    assert.equal(row.reviewedAt, null)
    assert.equal(row.reviewStatus, null)
  })
})

test('the activity read honours a zero limit and a limit past the tail', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    await store.initIndex('session-master')
    const event = (index) => ({
      eventId: `event-${index}`,
      time: CREATED_AT,
      type: 'topic-created',
      topicId: 'topic-a',
      summary: `event ${index}`,
      details: {},
    })
    for (let index = 0; index < 3; index += 1) await store.appendActivity(event(index))
    assert.deepEqual((await store.readActivity(0)).events, [])
    assert.deepEqual((await store.readActivity(2)).events.map((row) => row.eventId), ['event-1', 'event-2'])
    assert.deepEqual((await store.readActivity(99)).events.map((row) => row.eventId), ['event-0', 'event-1', 'event-2'])
  })
})

test('a project without a remote hashes its path as the identity', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    const { index } = await store.initIndex('session-master')
    assert.match(index.projectId, /^[0-9a-f]{16}$|^[A-Za-z0-9._/-]+$/u)
    const dirs = await readdir(join(repoPath, '.dsh-cowork'))
    assert.ok(dirs.includes('index.json'))
  })
})

test('initIndex re-checks under the lock and keeps the first concurrent writer', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    const indexFile = join(repoPath, '.dsh-cowork', 'index.json')
    const realHasIndex = store.hasIndex.bind(store)
    let calls = 0
    // The first probe sees no index; the second runs under the writer lock,
    // where another writer has just committed its own index.
    store.hasIndex = async () => {
      calls += 1
      if (calls === 1) return false
      if (calls === 2) {
        await mkdir(join(repoPath, '.dsh-cowork'), { recursive: true })
        await writeFile(indexFile, `${JSON.stringify({
          version: 2,
          projectId: 'p',
          masterSessionId: 'session-early',
          createdAt: CREATED_AT,
          masterFocusTopicId: null,
          topics: [],
          workItems: [],
        })}\n`)
      }
      return realHasIndex()
    }

    const result = await store.initIndex('session-late')

    assert.equal(result.created, false)
    assert.equal(result.index.masterSessionId, 'session-early')
    assert.equal((await store.readIndexDocument()).masterSessionId, 'session-early')
  })
})

test('an initialized initIndex returns without waiting for the writer lock', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    await store.initIndex('session-master')

    let release
    const gate = new Promise((resolve) => { release = resolve })
    const holder = withFileLock(store.lockFile, () => gate)
    const pending = store.initIndex('session-master')
    try {
      // Wait until the holder owns the lock, then ask for the existing index.
      const lockPath = `${store.lockFile}.lock`
      for (let attempts = 0; attempts < 200 && !existsSync(lockPath); attempts += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      const created = await Promise.race([
        pending.then((result) => result.created),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 250)),
      ])
      assert.equal(created, false, 'the pre-lock shortcut answers while the writer lock is held')
    } finally {
      release()
      await holder
      await pending.catch(() => null)
    }
  })
})

test('a thread added without review fields is written with null, not omitted', async () => {
  await withTempDir(async (repoPath) => {
    const store = new ProjectStore({ repoPath, clock: () => new Date(CREATED_AT) })
    await store.initIndex('session-master')
    await store.addThread(thread())

    const onDisk = JSON.parse(await readFile(store.indexFile, 'utf8'))
    const topic = onDisk.topics[0]
    for (const field of ['reviewStatus', 'reviewRequestedAt', 'reviewedAt', 'reviewerSessionId', 'latestReviewPath']) {
      assert.equal(Object.hasOwn(topic, field), true, `${field} must be written`)
      assert.equal(topic[field], null, field)
    }
  })
})
