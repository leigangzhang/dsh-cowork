import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const { KvStoreError, PlanKvStore } = await import('../../src/store/plan-kv.ts')

async function withTmp(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cowork-plan-kv-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function kvFile(repo, ...segments) {
  return join(repo, '.dsh-cowork', 'kv', ...segments)
}

test('project and document partitions keep their own key spaces', async () => {
  await withTmp(async (repo) => {
    const project = new PlanKvStore({ repoPath: repo })
    const first = new PlanKvStore({ repoPath: repo, partition: 'document:doc-a' })
    const second = new PlanKvStore({ repoPath: repo, partition: 'document:doc-b' })
    await project.set('shared', { where: 'project' })
    await first.set('shared', { where: 'doc-a' })
    await second.set('shared', { where: 'doc-b' })
    assert.deepEqual(await project.get('shared'), { where: 'project' })
    assert.deepEqual(await first.get('shared'), { where: 'doc-a' })
    assert.deepEqual(await second.get('shared'), { where: 'doc-b' })
    assert.equal(await project.get('missing'), undefined)
    await first.delete('shared')
    assert.equal(await first.get('shared'), undefined)
    await first.delete('shared')
    assert.deepEqual(JSON.parse(await readFile(kvFile(repo, 'documents', 'doc-b.json'), 'utf8')), {
      version: 1,
      entries: { shared: { where: 'doc-b' } },
    })
  })
})

test('concurrent sets never lose a key or leave a half document', async () => {
  await withTmp(async (repo) => {
    const store = new PlanKvStore({ repoPath: repo })
    await Promise.all(
      Array.from({ length: 25 }, (_, index) => store.set(`key-${String(index)}`, { index })),
    )
    const raw = JSON.parse(await readFile(kvFile(repo, 'project.json'), 'utf8'))
    assert.equal(raw.version, 1)
    assert.equal(Object.keys(raw.entries).length, 25)
    for (let index = 0; index < 25; index += 1) {
      assert.deepEqual(await store.get(`key-${String(index)}`), { index })
    }
  })
})

test('the migration report is written once as a store event', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork', 'kv'), { recursive: true })
    await writeFile(kvFile(repo, 'project.json'), JSON.stringify({ entries: { legacy: { kept: true } } }))
    const store = new PlanKvStore({ repoPath: repo, clock: () => new Date('2026-12-14T00:00:00.000Z') })
    assert.deepEqual(await store.get('legacy'), { kept: true })
    const persisted = JSON.parse(await readFile(kvFile(repo, 'project.json'), 'utf8'))
    assert.equal(persisted.version, 1)
    const events = await store.audit.read()
    assert.equal(events.length, 1, 'the migration report must be recorded as a store event')
    assert.equal(events[0].type, 'store.migrated')
    assert.equal(events[0].payload.source, 'kv:project')
    assert.equal(events[0].payload.fromVersion, 0)
    assert.equal(events[0].payload.toVersion, 1)
    assert.deepEqual(events[0].payload.steps, ['versioned-envelope'])
    await store.get('legacy')
    assert.equal((await store.audit.read()).length, 1)
  })
})

test('a failed migration report event is recovered on retry and appended once', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork', 'kv'), { recursive: true })
    await writeFile(kvFile(repo, 'project.json'), JSON.stringify({ entries: { legacy: { kept: true } } }))
    const auditPath = join(repo, '.dsh-cowork', 'store-events.jsonl')
    await mkdir(auditPath, { recursive: true })
    const store = new PlanKvStore({ repoPath: repo, clock: () => new Date('2026-12-14T00:00:00.000Z') })
    await assert.rejects(() => store.get('legacy'))
    const pending = JSON.parse(await readFile(kvFile(repo, 'project.json'), 'utf8'))
    assert.equal(pending.version, 1)
    assert.equal(pending.pendingMigrationReports.length, 1)
    await rm(auditPath, { recursive: true, force: true })
    assert.deepEqual(await store.get('legacy'), { kept: true })
    const events = await store.audit.read()
    assert.equal(events.length, 1, 'the pending migration report must be flushed on retry')
    assert.equal(events[0].type, 'store.migrated')
    const cleared = JSON.parse(await readFile(kvFile(repo, 'project.json'), 'utf8'))
    assert.equal(cleared.pendingMigrationReports, undefined)
    await store.get('legacy')
    assert.equal((await store.audit.read()).length, 1)
  })
})

test('migration backs up the original document under backup/<version> once', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork', 'kv', 'documents'), { recursive: true })
    const original = JSON.stringify({ entries: { legacy: { kept: true } } })
    await writeFile(kvFile(repo, 'project.json'), original)
    await writeFile(kvFile(repo, 'documents', 'doc-a.json'), original)
    const store = new PlanKvStore({ repoPath: repo })
    const docStore = new PlanKvStore({ repoPath: repo, partition: 'document:doc-a' })
    assert.deepEqual(await store.get('legacy'), { kept: true })
    assert.deepEqual(await docStore.get('legacy'), { kept: true })
    const backup = join(repo, '.dsh-cowork', 'backup', '0', 'kv', 'project.json')
    const docBackup = join(repo, '.dsh-cowork', 'backup', '0', 'kv', 'documents', 'doc-a.json')
    assert.equal(await readFile(backup, 'utf8'), original)
    assert.equal(await readFile(docBackup, 'utf8'), original)
    await writeFile(kvFile(repo, 'project.json'), JSON.stringify({ entries: { legacy: { kept: false } } }))
    await store.get('legacy')
    assert.equal(await readFile(backup, 'utf8'), original, 'an existing backup must not be overwritten')
    assert.equal((await store.audit.read()).length, 2, 'a repeated migration must not duplicate the report event')
  })
})

test('a malformed pending migration report fails closed', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork', 'kv'), { recursive: true })
    const store = new PlanKvStore({ repoPath: repo })
    await writeFile(kvFile(repo, 'project.json'), JSON.stringify({
      version: 1,
      entries: {},
      pendingMigrationReports: 'not-an-array',
    }))
    await assert.rejects(() => store.get('x'), /pendingMigrationReports must be an array/)
    await writeFile(kvFile(repo, 'project.json'), JSON.stringify({
      version: 1,
      entries: {},
      pendingMigrationReports: [{ bad: true }],
    }))
    await assert.rejects(() => store.get('x'), /invalid pending migration report/)
  })
})

test('a document newer than the plugin schema is refused for writes and reads', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork', 'kv'), { recursive: true })
    await writeFile(kvFile(repo, 'project.json'), JSON.stringify({ version: 2, entries: {} }))
    const store = new PlanKvStore({ repoPath: repo })
    await assert.rejects(() => store.get('x'), /newer than supported version 1/)
    await assert.rejects(() => store.set('x', 1), /newer than supported version 1/)
  })
})

test('damaged key-value documents fail closed with the file path', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork', 'kv'), { recursive: true })
    const store = new PlanKvStore({ repoPath: repo })
    await writeFile(kvFile(repo, 'project.json'), '{broken')
    await assert.rejects(() => store.get('x'), /invalid JSON/)
    await writeFile(kvFile(repo, 'project.json'), '[]')
    await assert.rejects(() => store.get('x'), /document must be a JSON object/)
    await writeFile(kvFile(repo, 'project.json'), JSON.stringify({ version: 1, entries: 3 }))
    await assert.rejects(() => store.get('x'), /entries must be a JSON object/)
  })
})

test('invalid keys, values and partitions are rejected before any write', async () => {
  await withTmp(async (repo) => {
    const store = new PlanKvStore({ repoPath: repo })
    await assert.rejects(() => store.set('', 1), (error) => error instanceof KvStoreError && error.code === 'kv/invalid-key')
    const circular = {}
    circular.self = circular
    await assert.rejects(() => store.set('ok', circular), (error) => error instanceof KvStoreError && error.code === 'kv/invalid-value')
    await assert.rejects(() => store.set('ok', undefined), (error) => error instanceof KvStoreError && error.code === 'kv/invalid-value')
    assert.throws(() => new PlanKvStore({ repoPath: repo, partition: 'document:../escape' }), /not a safe path segment/)
    assert.throws(() => new PlanKvStore({ repoPath: repo, partition: 'other' }), /unknown kv partition/)
    await assert.rejects(() => store.set('__proto__', 1), (error) => error instanceof KvStoreError && error.code === 'kv/invalid-key')
  })
})
