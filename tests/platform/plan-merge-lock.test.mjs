import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import '../support/ts-hook.mjs'

const {
  createHostMergeLease: createMergeLease,
  withHostMergeLock: withMergeLock,
} = await import('../../src/platform/plan-merge-lock.ts')
const { createMergeLease: createDomainLease } = await import('../../src/domains/isolation/merge-lock.ts')

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-merge-lock-'))
  t.after(async () => {
    const { rm } = await import('node:fs/promises')
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

test('a lease admits one holder, re-enters for the same holder, and ignores another release', async (t) => {
  const dir = await repo(t)
  const lease = createMergeLease(dir)
  assert.equal(lease.holder(), null)
  assert.deepEqual(await lease.acquire('task-a'), { ok: true })
  assert.equal(lease.holder(), 'task-a')
  assert.deepEqual(await lease.acquire('task-a'), { ok: true })
  assert.deepEqual(await lease.acquire('task-b'), { ok: false, holderPid: null, lockPath: join(dir, '.dsh-cowork', 'merge.lock.lock') })
  await lease.release('task-b')
  assert.equal(lease.holder(), 'task-a')
  await lease.release('task-a')
  assert.equal(lease.holder(), null)
  await lease.release('task-a')
  assert.deepEqual(await lease.acquire('task-b'), { ok: true })
  await lease.release('task-b')
})

test('a second lease on the same repository sees the file lock and reports the live holder pid', async (t) => {
  const dir = await repo(t)
  const first = createMergeLease(dir)
  const second = createMergeLease(dir)
  assert.deepEqual(await first.acquire('task-a'), { ok: true })
  try {
    const busy = await second.acquire('task-b')
    assert.equal(busy.ok, false)
    assert.equal(busy.holderPid, process.pid)
    assert.equal(busy.lockPath, join(dir, '.dsh-cowork', 'merge.lock.lock'))
    const waited = await second.acquire('task-b', { waitMs: 20 })
    assert.equal(waited.ok, false)
    assert.equal(waited.holderPid, process.pid)
  } finally {
    await first.release('task-a')
  }
  assert.deepEqual(await second.acquire('task-b'), { ok: true })
  await second.release('task-b')
})

test('a non-contention lock failure propagates instead of reading as busy', async (t) => {
  const dir = await repo(t)
  await mkdir(join(dir, '.dsh-cowork', 'merge.lock.lock'), { recursive: true })
  const lease = createMergeLease(dir)
  await assert.rejects(() => lease.acquire('task-a'), (error) => error instanceof Error)
  await assert.rejects(
    () => withMergeLock(dir, 0, async () => 'never'),
    (error) => error instanceof Error,
  )
})

test('withMergeLock holds the lock for the operation, releases it, and reports a busy holder', async (t) => {
  const dir = await repo(t)
  assert.deepEqual(await withMergeLock(dir, 0, async () => 'done'), { ok: true, value: 'done' })
  const gate = createMergeLease(dir)
  assert.deepEqual(await gate.acquire('task-a'), { ok: true })
  const busy = await withMergeLock(dir, 10, async () => 'never')
  assert.equal(busy.ok, false)
  assert.equal(busy.waitMs, 10)
  assert.equal(busy.holderPid, process.pid)
  assert.equal(busy.lockPath, join(dir, '.dsh-cowork', 'merge.lock.lock'))
  await gate.release('task-a')

  await assert.rejects(
    () => withMergeLock(dir, 0, async () => {
      throw new Error('operation failed')
    }),
    /operation failed/,
  )
  assert.deepEqual(await withMergeLock(dir, 0, async () => 'after-failure'), { ok: true, value: 'after-failure' })
})

test('a non-timeout lock failure from the injected host propagates', async (t) => {
  const dir = await repo(t)
  const failure = new Error('lock backend is unavailable')
  const host = {
    withFileLock: async () => {
      throw failure
    },
    readTextIfPresent: async () => undefined,
    directoryMode: 0o700,
  }
  const lease = createDomainLease(dir, host)
  await assert.rejects(() => lease.acquire('task-a'), (error) => error === failure)
})
