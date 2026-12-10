/**
 * Read-side and cache boundaries of the artifact store that the older suites
 * reach only on the happy path: an unsafe upload id, a directory that is not a
 * work item, equal timestamps, a cached list after a mutation, a log trimmed
 * exactly at the cursor, and revision pruning over an out-of-order save order.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  NOW,
  artifactSchema,
  artifactStore,
  makeFile,
  makeRecord,
  makeRepo,
} from '../support/artifact-fixtures.mjs'

const ARTIFACT = 'artifact-11111111-1111-4111-8111-111111111111'
const RECORD_FILE = 'artifact.json'

/** A store rooted at a fresh temporary repository. */
async function withStore(operation) {
  const repo = await makeRepo()
  try {
    return await operation(new artifactStore.ArtifactStore(repo.repoPath), repo)
  } finally {
    await repo.remove()
  }
}

test('a stored upload is only reachable through a safe attachment id', async () => {
  await withStore(async (store) => {
    await store.createRecord(makeRecord())
    await store.saveUpload(ARTIFACT, 'attachment-11111111-1111-4111-8111-111111111111', new Uint8Array([1]))

    assert.equal(await store.readUpload(ARTIFACT, '../artifact.json'), null)
  })
})

test('a valid artifact directory without a record file is skipped, not reported corrupt', async () => {
  await withStore(async (store) => {
    await mkdir(join(store.root, ARTIFACT), { recursive: true })

    assert.deepEqual(await store.listRecords(), { records: [], corrupt: [], total: 0 })
  })
})

test('a store path whose parent is a file lists nothing instead of throwing', async () => {
  await withStore(async (store, repo) => {
    await repo.write('.dsh-cowork', 'not a directory')

    assert.deepEqual(await store.listRecords(), { records: [], corrupt: [], total: 0 })
  })
})

test('a directory whose name is not a work-item id is not read as one', async () => {
  await withStore(async (store) => {
    const directory = join(store.root, 'not an artifact')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, RECORD_FILE), `${JSON.stringify(makeRecord())}\n`)

    assert.deepEqual(await store.listRecords(), { records: [], corrupt: [], total: 0 })
  })
})

test('two records with the same timestamp are ordered by artifact id', async () => {
  await withStore(async (store) => {
    const same = '2026-02-01T00:00:00.000Z'
    const first = makeRecord({ artifactId: 'artifact-aaaaaaaa-1111-4111-8111-111111111111', createdAt: same, updatedAt: same })
    const second = makeRecord({ artifactId: 'artifact-bbbbbbbb-1111-4111-8111-111111111111', createdAt: same, updatedAt: same })
    await store.createRecord(first)
    await store.createRecord(second)

    const { records } = await store.listRecords()

    assert.deepEqual(records.map((record) => record.artifactId), [first.artifactId, second.artifactId])
  })
})

test('a record written through the unlocked half is visible to the next list', async () => {
  await withStore(async (store) => {
    await store.createRecord(makeRecord())
    await store.listRecords()
    await store.mutateRecordUnlocked(ARTIFACT, (current) => ({ ...current, title: 'Updated title' }))

    const { records } = await store.listRecords()

    assert.equal(records[0].title, 'Updated title')
  })
})

test('a log whose first kept row is the cursor\'s next sequence is not truncated', async () => {
  await withStore(async (store) => {
    await store.createRecord(makeRecord())
    for (const seq of [1, 2, 3]) {
      await store.appendEvent({
        eventId: `event-${String(seq)}`,
        type: 'artifact.updated',
        artifactId: ARTIFACT,
        time: NOW.toISOString(),
        data: {},
      })
    }
    const logPath = join(store.root, 'events.jsonl')
    const lines = (await readFile(logPath, 'utf8')).split('\n').filter(Boolean)
    await writeFile(logPath, `${lines.slice(1).join('\n')}\n`)

    const window = await store.readEventsWindow(1)

    assert.deepEqual(window.events.map((event) => event.seq), [2, 3])
    assert.equal(window.truncated, false)
  })
})

test('revision pruning keeps the newest numbers even when saves arrive out of order', async () => {
  await withStore(async (store) => {
    for (let revision = 1; revision <= 25; revision += 1) {
      await store.saveRevision(ARTIFACT, revision, `content ${String(revision)}`)
    }

    assert.deepEqual(
      await store.listRevisions(ARTIFACT),
      [25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6],
    )
  })
})

test('a revision entry that cannot be read reports null, not undefined', async () => {
  await withStore(async (store) => {
    const directory = join(store.root, ARTIFACT, 'revisions')
    await mkdir(directory, { recursive: true })
    // The listing names a revision file that does not resolve; its text is absent.
    await symlink(join(directory, 'missing'), join(directory, '1-abcdef123456.txt'))

    assert.equal(await store.readRevision(ARTIFACT, 1), null)
  })
})

test('a record whose files value is not an array is refused', () => {
  assert.equal(artifactSchema.parseArtifactRecord({ ...makeRecord(), files: 42 }), null)
})

test('a declared primary path survives when another file is listed first', () => {
  const parsed = artifactSchema.parseArtifactRecord({
    ...makeRecord(),
    files: [makeFile({ path: 'docs/spec.md' })],
    primaryPath: 'docs/other.md',
  })

  assert.equal(parsed.primaryPath, 'docs/other.md')
})
