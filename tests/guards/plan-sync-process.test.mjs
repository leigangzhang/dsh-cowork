import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fixture, at, applySync, withStore } from '../support/fake-itsaplan.mjs'

const epoch = Date.parse(at)
const worker = `
  import { writeSync, readSync } from 'node:fs'
  import { applySync } from ${JSON.stringify(new URL('../support/fake-itsaplan.mjs', import.meta.url).href)}
  const [root, cut, instant] = process.argv.slice(1)
  let time = Number(instant)
  function checkpoint(point) {
    if (point !== cut) return
    writeSync(1, 'ready\\n')
    readSync(0, Buffer.alloc(1))
    if (cut === 'after_pending' || cut === 'after_readback') time += 60_000
  }
  const result = await applySync({ root, env: process.env }, { force: true }, {
    clock: () => new Date(time), checkpoint,
    fetchImpl: (url, init) => {
      if (cut === 'restore' && init.method === 'PATCH') throw new Error('refused', { cause: { code: 'ECONNREFUSED' } })
      return fetch(url, init)
    },
  })
  process.exitCode = result.exitCode
`

function start(t, ctx, cut, offset = 0) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, ctx.root, cut, String(epoch + offset)], {
    env: ctx.env, timeout: 15_000, killSignal: 'SIGKILL',
  })
  const done = once(child, 'close')
  let diagnostics = ''
  child.stderr.on('data', (chunk) => { diagnostics += chunk })
  const ready = new Promise((resolve, reject) => {
    child.stdout.once('data', resolve)
    done.then(() => reject(new Error('Missing checkpoint ' + cut + ' ' + diagnostics)), reject)
  })
  ready.catch(() => {})
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await done
  })
  return { child, done, ready, resume: () => child.stdin.end('1') }
}

async function world(t) {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => db.exec("UPDATE task_state SET status = 'ready'"))
  return ctx
}

function read(ctx) {
  return withStore(ctx.path, (db) => ({
    row: db.prepare('SELECT * FROM sync_state').get(),
    run: db.prepare('SELECT * FROM sync_run').get(),
    writes: ctx.server.requests.filter(({ method }) => method !== 'GET').length,
    board: ctx.server.state.issues[0].columnId,
  }))
}

function clock(offset) {
  return { clock: () => new Date(epoch + offset) }
}

async function interrupt(t, ctx, cut) {
  const worker = start(t, ctx, cut)
  if (cut.startsWith('server_')) {
    ctx.server.setBeforeResponse(async (phase, request, board, req) => {
      if (request.method !== 'PATCH' || cut !== 'server_' + phase) return false
      worker.child.kill('SIGKILL')
      await worker.done
      req.socket.destroy()
      return true
    })
  } else {
    await worker.ready
    worker.child.kill('SIGKILL')
  }
  assert.deepEqual(await worker.done, [null, 'SIGKILL'])
  ctx.server.setBeforeResponse(null)
}

const checkpoints = [
  'before_local', 'after_local', 'before_issues', 'after_issues', 'before_get', 'after_get',
  'before_pending', 'renew', 'inside_pending', 'after_pending', 'before_guard', 'after_guard',
  'before_send', 'server_before', 'server_after', 'server_response', 'after_send',
  'before_readback', 'after_readback', 'before_confirm', 'inside_confirm', 'after_confirm', 'release',
]

function expectedState(queued, confirmed) {
  if (!queued) return undefined
  return confirmed ? [null, '7'] : ['7', null]
}

function checkInterrupted(ctx, index, cut) {
  const { row, run, board, writes } = read(ctx)
  const queued = index >= checkpoints.indexOf('after_pending')
  const delivered = index >= checkpoints.indexOf('server_after')
  const confirmed = index >= checkpoints.indexOf('after_confirm')
  assert.equal(run.expires_at, epoch + 60_000, cut)
  assert.deepEqual(row && [row.pending_value, row.confirmed_value], expectedState(queued, confirmed), cut)
  assert.equal(board, delivered ? 7 : 6, cut)
  assert.equal(writes, index >= checkpoints.indexOf('server_before') ? 1 : 0, cut)
}

test('SIGKILL leaves recoverable local and remote state at every checkpoint', { timeout: 60_000 }, async (t) => {
  for (const [index, cut] of checkpoints.entries()) {
    const ctx = await world(t)
    await interrupt(t, ctx, cut)
    checkInterrupted(ctx, index, cut)
    assert.equal((await applySync(ctx, {}, clock(59_999))).error?.code, 'busy', cut)
    assert.equal((await applySync(ctx, { force: true }, clock(60_000))).exitCode, 0, cut)
    const recovered = read(ctx)
    assert.equal(recovered.row.pending_value, null, cut)
    assert.equal(recovered.row.confirmed_value, '7', cut)
    assert.equal(recovered.run, undefined, cut)
    assert.equal(recovered.writes, cut === 'server_before' ? 2 : 1, cut)
  }
})

test('branch retry reconciles a lost response without a second PUT', async (t) => {
  const ctx = await fixture(t)
  ctx.server.state.issues[0].startDate = '2026-03-07'
  const value = 'task/PT-1-work'
  withStore(ctx.path, db => db.prepare(
    "INSERT INTO assignment_state (assignment_id,task_id,state,reserved_at,branch) VALUES ('PT-1#1','PT-1','running',?,?)"
  ).run(at, value))
  await interrupt(t, ctx, 'after_send')
  const branch = () => withStore(ctx.path, db => db.prepare("SELECT * FROM sync_state WHERE field='branch'").get())
  assert.equal(branch().pending_value, value)
  assert.equal((await applySync(ctx, {}, clock(60_000))).exitCode, 0)
  assert.equal(branch().confirmed_value, value)
  assert.equal(branch().pending_value, null)
  assert.equal(read(ctx).writes, 1)
})

test('SIGKILL before recording an error or restoring W leaves the committed attempt', async (t) => {
  for (const cut of ['last_error', 'restore']) {
    const ctx = await world(t)
    if (cut === 'last_error') ctx.server.setBeforeResponse((phase, request) => {
      if (phase === 'before' && request.method === 'PATCH') ctx.server.queueFault({ status: 503 })
    })
    await interrupt(t, ctx, cut)
    const { row, board, writes } = read(ctx)
    assert.equal(row.last_error, null)
    assert.equal(row.pending_value, '7')
    assert.equal(board, 6)
    assert.equal(writes, cut === 'restore' ? 0 : 1)
    assert.equal((await applySync(ctx, {}, clock(59_999))).error?.code, 'busy')
    assert.equal((await applySync(ctx, { force: true }, clock(60_000))).exitCode, 0)
    assert.equal(read(ctx).row.confirmed_value, '7')
  }
})

test('stale writer cannot send, confirm or release a successor after takeover', async (t) => {
  for (const cut of ['after_pending', 'after_readback']) {
    const ctx = await world(t)
    const old = start(t, ctx, cut)
    await old.ready
    const token = read(ctx).run.token
    const successor = start(t, ctx, 'after_issues', 60_000)
    await successor.ready
    const active = read(ctx)
    assert.notEqual(active.run.token, token)
    old.resume()
    assert.deepEqual(await old.done, [1, null])
    assert.deepEqual(read(ctx), active)
    successor.resume()
    assert.deepEqual(await successor.done, [0, null])
    assert.equal(read(ctx).writes, 1)
  }
})

test('two real processes with the same Plan lease have one sender, independent stores can proceed', async (t) => {
  const ctx = await world(t)
  const other = await world(t)
  const owner = start(t, ctx, 'after_issues')
  await owner.ready
  const [loser, separate] = await Promise.all([start(t, ctx, 'never').done, start(t, other, 'never').done])
  assert.deepEqual(loser, [1, null])
  assert.deepEqual(separate, [0, null])
  owner.resume()
  assert.deepEqual(await owner.done, [0, null])
  assert.equal(read(ctx).writes, 1)
  assert.equal(read(other).writes, 1)
})

test('a lost Plan generation or insufficient lifetime prevents sending and confirmation', async (t) => {
  for (const cut of ['after_pending', 'after_readback']) {
    const ctx = await world(t)
    const worker = start(t, ctx, cut)
    await worker.ready
    withStore(ctx.path, (db) => db.exec('UPDATE leases SET generation = generation + 1'))
    worker.resume()
    assert.deepEqual(await worker.done, [1, null])
    const { row, writes } = read(ctx)
    assert.equal(row.pending_value, '7')
    assert.equal(row.confirmed_value, null)
    assert.equal(writes, cut === 'after_pending' ? 0 : 1)
  }
  const ctx = await world(t)
  withStore(ctx.path, (db) => db.prepare('UPDATE leases SET expires_at = ?').run(new Date(epoch + 14_999).toISOString()))
  assert.equal((await applySync(ctx, { force: true })).error?.code, 'short_lease')
  assert.equal(read(ctx).writes, 0)
})

test('a read cannot renew an expired run, a replaced token or a revoked Plan generation', async (t) => {
  for (const kind of ['expired', 'token', 'generation']) {
    const ctx = await world(t)
    let offset = 0
    const fetchImpl = (url, init) => {
      offset = kind === 'expired' ? 60_000 : 35_000
      if (kind === 'token') withStore(ctx.path, (db) => db.exec("UPDATE sync_run SET token = 'successor'"))
      if (kind === 'generation') withStore(ctx.path, (db) => db.exec('UPDATE leases SET generation = generation + 1'))
      return fetch(url, init)
    }
    const result = await applySync(ctx, {}, { clock: () => new Date(epoch + offset), fetchImpl })
    assert.equal(result.exitCode, 1)
    assert.equal(ctx.server.requestCount, 1)
    const { run, writes } = read(ctx)
    assert.equal(run.expires_at, epoch + 60_000)
    if (kind === 'token') assert.equal(run.token, 'successor')
    assert.equal(writes, 0)
  }
})

test('renew before waiting when a slow reread leaves less time than the pending window', async (t) => {
  const ctx = await world(t)
  withStore(ctx.path, (db) => db.prepare("INSERT INTO sync_state VALUES ('PT-1','column','1','6','7',?,NULL,NULL,NULL,0)").run(epoch + 43_000))
  let time = epoch
  const fetchImpl = (url, init) => {
    if (init.method === 'GET') time += ctx.server.requestCount === 4 ? 14_000 : 7250
    return fetch(url, init)
  }
  const result = await applySync(ctx, {}, { clock: () => new Date(time), fetchImpl, sleep: (ms) => { time += ms } })
  assert.equal(result.exitCode, 0)
  assert.equal(read(ctx).writes, 1)
})
