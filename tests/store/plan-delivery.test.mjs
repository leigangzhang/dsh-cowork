import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const { KvStoreError, PlanDeliveryLedger } = await import('../../src/store/plan-kv.ts')

const CLOCK = () => new Date('2026-12-14T01:02:03.000Z')

async function withTmp(run) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cowork-plan-delivery-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a delivered key is not delivered again across a restart', async () => {
  await withTmp(async (repo) => {
    const ledger = new PlanDeliveryLedger({ repoPath: repo, clock: CLOCK })
    const first = await ledger.attempt('message-1', 'session-a')
    assert.deepEqual(first, { allowed: true, attempts: 1, deliveredAt: null })
    const delivered = await ledger.markDelivered('message-1', 'session-a')
    assert.equal(delivered.attempts, 1)
    assert.equal(delivered.deliveredAt, '2026-12-14T01:02:03.000Z')
    assert.deepEqual(await ledger.attempt('message-1', 'session-a'), {
      allowed: false,
      attempts: 1,
      deliveredAt: '2026-12-14T01:02:03.000Z',
    }, 'a delivered key must not be delivered again')
    const restarted = new PlanDeliveryLedger({ repoPath: repo, clock: CLOCK })
    assert.equal((await restarted.attempt('message-1', 'session-a')).allowed, false, 'a delivered key must not be delivered again')
    assert.equal((await restarted.attempt('message-1', 'session-b')).allowed, true)
    assert.equal((await restarted.markDelivered('message-2', 'session-a')).attempts, 0)
    assert.equal((await restarted.record('message-1', 'session-a')).deliveredAt, '2026-12-14T01:02:03.000Z')
    assert.equal(await restarted.record('missing', 'session-a'), undefined)
    const raw = JSON.parse(await readFile(join(repo, '.dsh-cowork', 'deliveries.json'), 'utf8'))
    assert.equal(raw.version, 1)
    assert.equal(raw.entries['message-1@session-a'].deliveredAt, '2026-12-14T01:02:03.000Z')
  })
})

test('an attempt without a delivery mark is visible and can be retried once more', async () => {
  await withTmp(async (repo) => {
    const ledger = new PlanDeliveryLedger({ repoPath: repo, clock: CLOCK })
    await ledger.attempt('message-1', 'session-a')
    const retry = await ledger.attempt('message-1', 'session-a')
    assert.deepEqual(retry, { allowed: true, attempts: 2, deliveredAt: null })
    assert.equal((await ledger.record('message-1', 'session-a')).attempts, 2)
  })
})

test('a damaged ledger record or invalid key fails closed', async () => {
  await withTmp(async (repo) => {
    await mkdir(join(repo, '.dsh-cowork'), { recursive: true })
    const file = join(repo, '.dsh-cowork', 'deliveries.json')
    await writeFile(file, JSON.stringify({ version: 1, entries: { 'message-1@session-a': { attempts: -1 } } }))
    const ledger = new PlanDeliveryLedger({ repoPath: repo, clock: CLOCK })
    await assert.rejects(() => ledger.record('message-1', 'session-a'), (error) => error instanceof KvStoreError && error.code === 'kv/corrupt')
    await assert.rejects(() => ledger.attempt('', 'session-a'), (error) => error instanceof KvStoreError && error.code === 'kv/invalid-key')
  })
})
