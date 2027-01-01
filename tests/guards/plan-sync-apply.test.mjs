import { legacyStore, withTempDir, cli, fixedClock, acquirePlan, dispatchArgs, runtimeDb, assertStatus, indexOk } from './plan-merge-fixture.mjs'
import test from 'node:test'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { MAPPING_PATH } from '../../tools/itsaplan/mapping.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { finishChecksum } from '../../tools/plan/snapshot.mjs'
import { createItsaPlanClient } from '../../tools/itsaplan/client.mjs'
import { applySync, at, base, fakeKey, fixture, head, task, withStore, createFakeItsaPlan, issue, setup, snapshot } from '../support/fake-itsaplan.mjs'

const pair = [task, { ...task, key: 'PT-2', scope: ['docs/'] }]
const now = Date.parse(at)
const writes = ({ server }) => server.requests.filter(({ method }) => method !== 'GET')
const first = ({ server }) => server.state.issues[0]
const pr = (ctx) => first(ctx).fields.find(({ name }) => name === 'pr')

function state(ctx, field = 'column') {
  return withStore(ctx.path, (db) => db.prepare("SELECT * FROM sync_state WHERE task_id = 'PT-1' AND field = ?").get(field))
}

function targets(ctx, status = 'ready') {
  withStore(ctx.path, (db) => {
    db.prepare('UPDATE task_state SET status = ?').run(status)
    legacyStore(db, 5)
    db.prepare("INSERT INTO merge_intents VALUES ('PT-1','i',27,?,'m',?,'s',?,NULL)").run(head, at, at)
  })
}

function changeAfterPreview(ctx, change) {
  ctx.server.setAfterRoute((server, path) => {
    if (path === '/issues/1') {
      server.setAfterRoute(null)
      change()
    }
  })
}

test('real CLI migrates v4 only under a held lease and writes the mapped fields once, column last', async (t) => {
  const finish = { at, headSha: head, by: 'test' }
  const ctx = await fixture(t, [{ ...task, finish: { ...finish, checksum: finishChecksum('PT', task.key, finish) } }])
  targets(ctx, 'done')
  withStore(ctx.path, (db) => {
    legacyStore(db, 4)
    db.prepare("INSERT INTO submissions VALUES ('PT-1',2,'PT-1#10',?,?,'s',?,2)").run(head, base, at)
    db.prepare("INSERT INTO reviews VALUES ('PT-1',2,'pass','test\nmodel','s',NULL,?,2)").run(at)
    db.prepare("INSERT INTO assignment_state (assignment_id,task_id,state,session_id,reserved_at) VALUES ('PT-1#1','PT-1','running',' session ',?)").run(at)
  })
  const script = fileURLToPath(new URL('../../tools/plan/cli.mjs', import.meta.url))
  const run = (generation) => promisify(execFile)(process.execPath, [
    script, 'sync', 'PT', '--apply', '--force', '--plan-session=holder', '--plan-generation', generation, '--json',
  ], { cwd: ctx.root, env: { ...ctx.env, PATH: process.env.PATH, HOME: process.env.HOME }, timeout: 30_000 })
  await assert.rejects(run('1'))
  assert.equal(ctx.server.requestCount, 0)
  await promisify(execFile)('git', ['init', '-q'], { cwd: ctx.root, timeout: 10_000 })
  await assert.rejects(run('2'), { code: 1 })
  assert.equal(ctx.server.requestCount, 0)

  const response = await run('1').catch((error) => {
    assert.equal(error.code, 0, 'CLI failed before confirming the payload')
  })
  const result = JSON.parse(response.stdout)
  assert.equal(result.exitCode, 0)
  assert.deepEqual(writes(ctx).map(({ method, path, body }) => [method, path, body]), [
    ['PUT', '/issues/1/fields/3', { value: base }],
    ['PUT', '/issues/1/fields/4', { value: head }],
    ['PUT', '/issues/1/fields/5', { value: 'https://github.com/test/project/pull/27' }],
    ['PUT', '/issues/1/fields/6', { value: ' session ' }],
    ['PUT', '/issues/1/fields/7', { value: 'pass · test model · 2026-03-07' }],
    ['PATCH', '/issues/1', { startDate: '2026-03-07' }],
    ['PATCH', '/issues/1', { dueDate: '2026-03-07' }],
    ['PATCH', '/issues/1', { columnId: 9 }],
  ])
  await run('1')
  assert.equal(writes(ctx).length, 8)
  assert.equal(state(ctx).confirmed_value, '9')
})

test('dispatch through a v7 upgrade syncs only the latest branch to a fake board', () => withTempDir(async root => {
  fs.mkdirSync(join(root, '.plan'))
  snapshot(root, [task])
  const clock = fixedClock(now)
  await acquirePlan(root, clock)
  const path = runtimeDb(root)
  withStore(path, db => legacyStore(db, 7))
  const server = await createFakeItsaPlan({ setup: setup(), issues: [issue()], requireAuth: true })
  const ctx = { root, path, server, env: { ITSAPLAN_URL: server.url, ITSAPLAN_API_KEY: fakeKey } }
  const sync = () => applySync(ctx, { planSession: 'S1', force: true }, { clock: clock.clock })
  try {
    const branch = 'task/PT-1-work'
    const args = dispatchArgs('PT-1', 'W1', ['--branch', branch, '--ttl-minutes', '5'])
    assertStatus(await cli(root, args, clock), 0)
    await indexOk(root, clock)
    assert.equal((await sync()).exitCode, 0)
    assert.equal(state(ctx, 'branch').confirmed_value, branch)
    const field = first(ctx).fields.find(row => row.name === 'branch')
    assert.equal(field.value, branch)
    clock.advance(6)
    assertStatus(await cli(root, dispatchArgs('PT-1', 'W2'), clock), 0)
    field.value = 'manual'
    const result = await sync()
    assert.equal(result.fields.find(row => row.field === 'branch').reason, 'no_target')
    assert.equal(field.value, 'manual')
    assert.equal(writes(ctx).filter(row => row.path.endsWith('/fields/1')).length, 1)
    await indexOk(root, clock)
  } finally { await server.close() }
}))

function assignBranch(ctx, attempt, branch) {
  withStore(ctx.path, db => db.prepare(
    "INSERT INTO assignment_state (assignment_id,task_id,state,reserved_at,branch) VALUES (?,'PT-1','running',?,?)"
  ).run('PT-1#' + attempt, at, branch))
}

for (const [cut, next, manual, history] of [
  ['after_pending', null, null, false],
  ['before_guard', 'task/PT-1-next', null, false],
  ['after_guard', null, 'manual', true],
  ['before_send', 'task/PT-1-next', 'manual', true],
]) {
  test(`reassignment at ${cut} cancels a stale branch write and restores sync history`, async (t) => {
    const ctx = await fixture(t)
    first(ctx).startDate = '2026-03-07'
    const field = first(ctx).fields.find(row => row.name === 'branch')
    field.value = manual
    assignBranch(ctx, 1, 'task/PT-1-work')
    if (history) {
      withStore(ctx.path, db => db.prepare(`
        INSERT INTO sync_state VALUES ('PT-1','branch','1','confirmed','pending',?,'superseded',1,'error',2)
      `).run(now - 20_000))
    }
    const before = state(ctx, 'branch')
    const checkpoint = point => {
      if (point === cut) assignBranch(ctx, 2, next)
    }
    const result = await applySync(ctx, { force: true }, { checkpoint })
    assert.equal(writes(ctx).length, 0)
    assert.equal(field.value, manual)
    assert.equal(result.exitCode, 0)
    const row = result.fields.find(item => item.field === 'branch')
    assert.deepEqual([row.action, row.reason], ['skip', 'target_changed'])
    assert.deepEqual(state(ctx, 'branch'), before)
    const retry = await applySync(ctx, { force: true })
    assert.equal(retry.exitCode, 0)
    assert.equal(field.value, next ?? manual)
    assert.equal(writes(ctx).length, next === null ? 0 : 1)
    if (next === null) assert.equal(retry.fields.find(item => item.field === 'branch').reason, 'no_target')
  })
}

test('a new branch target at before_send prevents archiving on a stale field set', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, db => db.exec("UPDATE task_state SET status = 'cancelled'"))
  const result = await applySync(ctx, { force: true }, {
    checkpoint(point) {
      if (point === 'before_send') assignBranch(ctx, 1, 'task/PT-1-work')
    },
  })
  assert.equal(result.fields.find(row => row.field === 'column').reason, 'target_changed')
  assert.equal(first(ctx).columnId, 6)
  assert.equal(writes(ctx).length, 0)
  assert.equal(state(ctx), undefined)
})

test('a generation change at before_send fences the sender without overwriting pending history', async (t) => {
  const ctx = await fixture(t)
  first(ctx).startDate = '2026-03-07'
  assignBranch(ctx, 1, 'task/PT-1-work')
  const result = await applySync(ctx, {}, { checkpoint(point) {
    if (point === 'before_send') withStore(ctx.path, db => db.exec('UPDATE leases SET generation = generation + 1'))
  } })
  assert.equal(writes(ctx).length, 0)
  assert.equal(result.error.code, 'lease_not_held')
  assert.equal(state(ctx, 'branch').pending_value, 'task/PT-1-work')
})

test('branch sync reads back writes and preserves manual values without a target', async (t) => {
  const ctx = await fixture(t)
  const branch = 'task/PT-1-work'
  first(ctx).startDate = '2026-03-07'
  const field = first(ctx).fields.find(row => row.name === 'branch')
  assignBranch(ctx, 1, branch)
  assert.equal((await applySync(ctx)).exitCode, 0)
  assert.equal(field.value, branch)
  assert.equal(state(ctx, 'branch').confirmed_value, branch)
  assert.equal((await applySync(ctx)).exitCode, 0)
  assert.equal(writes(ctx).length, 1)
  field.value = 'manual'
  const drift = await applySync(ctx)
  assert.equal(drift.fields.find(row => row.field === 'branch').action, 'drift')
  assert.equal(writes(ctx).length, 1)
  changeAfterPreview(ctx, () => { field.value = 'changed' })
  const changed = await applySync(ctx, { force: true })
  assert.equal(changed.fields.find(row => row.field === 'branch').reason, 'force_changed')
  assert.equal(writes(ctx).length, 1)
  assert.equal((await applySync(ctx, { force: true })).exitCode, 0)
  assert.equal(field.value, branch)
  assignBranch(ctx, 2, null)
  field.value = 'manual'
  const skipped = await applySync(ctx, { force: true })
  assert.equal(skipped.fields.find(row => row.field === 'branch').reason, 'no_target')
  assert.equal(field.value, 'manual')
  assert.deepEqual(writes(ctx).map(row => row.path), ['/issues/1/fields/1', '/issues/1/fields/1'])
  assignBranch(ctx, 3, 'task/PT-1-next')
  first(ctx).columnId = 10
  const archived = await applySync(ctx, { force: true })
  assert.equal(archived.fields.find(row => row.field === 'branch').reason, 'archived')
  assert.equal(writes(ctx).length, 2)
})

test('client rejects non-owned fields before fetch and refuses redirects', async (t) => {
  const ctx = await fixture(t)
  const client = createItsaPlanClient({ env: ctx.env })
  for (const name of ['worktree', 'paths', 'title', 'sensitivity', 'resources', 'description', 'constructor']) {
    assert.throws(() => client.writeSyncField(1, name, 'x'))
  }
  assert.equal(ctx.server.requestCount, 0)
  ctx.server.queueFault({ status: 307, headers: { location: '/elsewhere' } })
  await assert.rejects(client.writeSyncField(1, 'column', '7'), { code: 'redirect' })
  assert.equal(ctx.server.requestCount, 1)
})

test('preflight rejects missing field rows before the first issue can be written', async (t) => {
  const ctx = await fixture(t, pair)
  targets(ctx)
  ctx.server.state.issues[1].fields = []
  assert.equal((await applySync(ctx, { force: true })).exitCode, 1)
  assert.equal(writes(ctx).length, 0)
})

test('force covers only each prequoted value, never newly divergent values or changed identities', async (t) => {
  const ctx = await fixture(t)
  targets(ctx)
  first(ctx).columnId = 9
  changeAfterPreview(ctx, () => {
    first(ctx).columnId = 8
    pr(ctx).value = 'manual'
  })
  assert.equal((await applySync(ctx, { force: true })).exitCode, 1)
  assert.equal(writes(ctx).length, 0)
  const result = await applySync(ctx, { force: true })
  assert.equal(result.exitCode, 0)
  assert.equal(result.fields.filter(({ forced }) => forced).length, 2)
  assert.equal(writes(ctx).length, 2)
  let reads = 0
  const fetchImpl = async (url, init) => {
    const response = await fetch(url, init)
    if (url.pathname !== '/issues/1') return response
    const issue = await response.json()
    if (++reads === 2) issue.id = 2
    return Response.json(issue)
  }
  assert.equal((await applySync(ctx, { force: true }, { fetchImpl })).exitCode, 1)
  assert.equal(writes(ctx).length, 2)
  for (const change of [{ projectId: 3 }, { typeId: 5 }, { initiativeId: 3 }, { archived: true }, { description: '' }, { id: 3 }]) {
    const original = structuredClone(first(ctx))
    changeAfterPreview(ctx, () => Object.assign(first(ctx), change))
    assert.equal((await applySync(ctx, { force: true })).exitCode, 1)
    assert.equal(writes(ctx).length, 2)
    ctx.server.state.issues[0] = original
  }
})

test('archive requires a final matching read, ignores absent targets and never writes an archived issue', async (t) => {
  const ctx = await fixture(t)
  targets(ctx, 'cancelled')
  first(ctx).dueDate = '2026-02-28'
  ctx.server.setAfterRoute((server, path) => {
    if (path === '/issues/1' && pr(ctx).value) {
      server.setAfterRoute(null)
      pr(ctx).value = 'manual'
    }
  })
  const blocked = await applySync(ctx, { force: true })
  assert.equal(blocked.exitCode, 1)
  assert.equal(blocked.fields.find(({ field }) => field === 'pr').board, 'manual')
  assert.equal(first(ctx).columnId, 6)
  assert.equal((await applySync(ctx, { force: true })).exitCode, 0)
  assert.equal(first(ctx).columnId, 10)
  const count = writes(ctx).length
  pr(ctx).value = 'changed'
  const result = await applySync(ctx, { force: true })
  assert.equal(result.exitCode, 0)
  assert.equal(result.fields.find(({ field }) => field === 'pr').warning.basis, 'confirmed')
  assert.equal(writes(ctx).length, count)
})

test('failure scope and HTTP classification control the next request', async (t) => {
  for (const code of [400, 404, 422, 409, 401, 403, 429, 500, 503]) {
    const ctx = await fixture(t, pair)
    targets(ctx)
    ctx.server.setBeforeResponse((phase, request) => {
      if (phase === 'before' && request.path === '/issues/1/fields/5') {
        ctx.server.queueFault({ status: code, body: { error: fakeKey } })
      }
    })
    const result = await applySync(ctx, { force: true })
    assert.equal(result.exitCode, code >= 429 ? 2 : 1)
    const expected = [400, 404, 422].includes(code) ? 3 : code === 409 ? 2 : 1
    assert.equal(writes(ctx).length, expected)
    const errors = { 401: 'auth', 403: 'auth', 429: 'rate_limit', 500: 'server', 503: 'server' }
    assert.equal(state(ctx, 'pr').last_error, errors[code] ?? 'http')
    if (expected === 1) assert.equal(ctx.server.requests.at(-1).method, 'PUT')
  }
})

test('readback mismatch and readback failure keep W, and response loss is reconciled without resending', async (t) => {
  for (const fault of ['mismatch', 'readback', 'drop']) {
    const ctx = await fixture(t)
    targets(ctx)
    let pending
    ctx.server.setBeforeResponse((phase, request, board, req) => {
      if (phase === 'before' && request.method === 'PUT') pending = state(ctx, 'pr')?.pending_value
      if (phase !== 'after' || request.method !== 'PUT') return
      if (fault === 'drop') req.socket.destroy()
      if (fault === 'mismatch') pr(ctx).value = 'manual'
      if (fault === 'readback') ctx.server.queueFault({ status: 503 })
    })
    assert.equal((await applySync(ctx, { force: true })).exitCode, fault === 'mismatch' ? 1 : 2)
    assert.equal(pending, 'https://github.com/test/project/pull/27')
    assert.equal(state(ctx, 'pr').confirmed_value, null)
    assert.equal(state(ctx, 'pr').pending_value, 'https://github.com/test/project/pull/27')
    if (fault === 'mismatch') continue
    assert.equal((await applySync(ctx, { force: true })).exitCode, 0)
    assert.equal(state(ctx, 'pr').pending_value, null)
    assert.equal(writes(ctx).filter(({ method }) => method === 'PUT').length, 1)
  }
})

test('a refused connection restores the old pending state and a subsequent late write is reported', async (t) => {
  const ctx = await fixture(t)
  targets(ctx)
  withStore(ctx.path, (db) => db.prepare("INSERT INTO sync_state VALUES ('PT-1','pr','1',NULL,'old',?,NULL,NULL,NULL,0)").run(now - 20_000))
  const fetchImpl = (url, init) => {
    if (init.method === 'PUT') throw new Error('refused', { cause: { code: 'ECONNREFUSED' } })
    return fetch(url, init)
  }
  assert.equal((await applySync(ctx, { force: true }, { fetchImpl })).exitCode, 2)
  assert.equal(state(ctx, 'pr').pending_value, 'old')
  assert.equal(state(ctx, 'pr').sent_at, now - 20_000)
  assert.equal((await applySync(ctx, { force: true })).exitCode, 0)
  pr(ctx).value = 'old'
  const result = await applySync(ctx)
  const item = result.fields.find(({ field }) => field === 'pr')
  assert.equal(result.exitCode, 1)
  assert.equal(item.late, true)
  assert.equal(item.supersededAt, now - 20_000)
})

test('local target changes in the pending transaction are deferred without a write', async (t) => {
  const ctx = await fixture(t)
  targets(ctx)
  changeAfterPreview(ctx, () => withStore(ctx.path, (db) => db.exec("UPDATE task_state SET status = 'running'")))
  const result = await applySync(ctx, { force: true })
  assert.equal(result.exitCode, 0)
  assert.equal(result.fields[0].reason, 'target_changed')
  assert.equal(first(ctx).columnId, 6)
})

test('a refused readback GET cannot undo the pending write already sent', async (t) => {
  for (const path of ['/projects/DSHC', '/issues/1']) {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND']) {
      const ctx = await fixture(t)
      targets(ctx)
      const fetchImpl = (url, init) => {
        if (url.pathname === path && writes(ctx).length) throw new Error('offline', { cause: { code } })
        return fetch(url, init)
      }
      assert.equal((await applySync(ctx, { force: true }, { fetchImpl })).exitCode, 2)
      assert.equal(state(ctx, 'pr').pending_value, pr(ctx).value)
      assert.equal(state(ctx, 'pr').sent_at, now)
      assert.equal((await applySync(ctx, { force: true })).exitCode, 0)
      assert.equal(writes(ctx).filter(({ method }) => method === 'PUT').length, 1)
    }
  }
})

test('project setup failure during revalidation stops all writes', async (t) => {
  for (const code of [400, 404, 422]) {
    const ctx = await fixture(t, pair)
    targets(ctx)
    ctx.server.setAfterRoute((server, path) => {
      if (path === '/issues/2') server.queueFault({ status: code })
    })
    const result = await applySync(ctx, { force: true })
    assert.equal(result.exitCode, 1)
    assert.equal(ctx.server.requests.at(-1).path, '/projects/DSHC')
    assert.equal(writes(ctx).length, 0)
  }
})

test('a swapped mapping after preflight cannot redirect PR to branch', async (t) => {
  const ctx = await fixture(t)
  targets(ctx)
  const original = fs.readFileSync
  const changed = JSON.parse(original(MAPPING_PATH, 'utf8'))
  const { branch, pr } = changed.fields
  Object.assign(changed.fields, { branch: pr, pr: branch })
  changeAfterPreview(ctx, () => {
    const handle = t.mock.method(fs, 'readFileSync', (path, ...args) =>
      path === MAPPING_PATH ? JSON.stringify(changed) : original(path, ...args))
    syncBuiltinESMExports()
    t.after(() => {
      handle.mock.restore()
      syncBuiltinESMExports()
    })
  })
  assert.equal((await applySync(ctx, { force: true })).exitCode, 0)
  assert.equal(writes(ctx)[0].path, '/issues/1/fields/5')
  assert.equal(first(ctx).fields.find(({ name }) => name === 'branch').value, null)
})

test('a lease lost during release preserves the network failure exit code', async (t) => {
  const ctx = await fixture(t)
  targets(ctx)
  ctx.server.setBeforeResponse((phase, request) => {
    if (phase === 'before' && request.method === 'PUT') ctx.server.queueFault({ status: 503 })
  })
  const checkpoint = (point) => {
    if (point === 'last_error') withStore(ctx.path, (db) => db.exec('UPDATE leases SET generation = generation + 1'))
  }
  const result = await applySync(ctx, {}, { checkpoint })
  assert.equal(result.exitCode, 2)
  assert.equal(result.error.code, 'server')
  assert.equal(result.error.secondary, 'lease_not_held')
  assert.equal(state(ctx, 'pr').pending_value, 'https://github.com/test/project/pull/27')
  assert.equal(state(ctx, 'pr').last_error, null)
  assert.equal(withStore(ctx.path, (db) => db.prepare('SELECT COUNT(*) AS n FROM sync_run').get().n), 1)
})

test('a missing issue stops its task, not the next task', async (t) => {
  const ctx = await fixture(t, pair)
  targets(ctx)
  ctx.server.setAfterRoute((server, path) => {
    if (path === '/issues/2') server.state.issues.shift()
  })
  assert.equal((await applySync(ctx, { force: true })).exitCode, 1)
  assert.deepEqual(writes(ctx).map(({ path }) => path), ['/issues/2'])
  assert.equal(ctx.server.requests.filter(({ path }) => path === '/issues/1').length, 2)
})

test('wait boundary, future timestamps and changes during sleep are rechecked before sending', async (t) => {
  for (const [age, during, expected, count] of [
    [19999, 7, 0, 0], [19999, 8, 1, 0], [19999, 10, 1, 0],
    [19999, 9, 1, 0], [19999, null, 0, 1], [20000, null, 0, 1], [-1, null, 1, 0],
  ]) {
    const ctx = await fixture(t)
    first(ctx).columnId = during === 9 ? 8 : 6
    withStore(ctx.path, (db) => {
      db.exec("UPDATE task_state SET status = 'ready'")
      db.prepare("INSERT INTO sync_state VALUES ('PT-1','column','1','6','7',?,NULL,NULL,NULL,0)").run(now - age)
    })
    let time = now
    const waits = []
    const sleep = (ms) => {
      waits.push(ms)
      time += ms
      if (during) first(ctx).columnId = during
    }
    const result = await applySync(ctx, { force: true }, { sleep, clock: () => new Date(time) })
    assert.equal(result.exitCode, expected)
    assert.deepEqual(waits, age === 19999 ? [1] : [])
    assert.equal(writes(ctx).length, count)
    assert.equal(state(ctx).pending_value, expected ? '7' : null)
    assert.equal(state(ctx).confirmed_value, expected ? '6' : '7')
    if (age < 0) assert.equal(result.error.code, 'clock_regressed')
    if (during === 10) assert.equal(result.fields[0].action, 'failed')
  }
})
test('a lost lease during mismatch handling preserves W and reports the primary failure once', async (t) => {
  const ctx = await fixture(t)
  targets(ctx)
  ctx.server.setBeforeResponse((phase, request) => {
    if (phase === 'after' && request.method === 'PUT') pr(ctx).value = 'manual'
  })
  let attempts = 0
  const checkpoint = (point) => {
    if (point !== 'last_error') return
    attempts++
    withStore(ctx.path, (db) => db.exec('UPDATE leases SET generation = generation + 1'))
  }
  const result = await applySync(ctx, { force: true }, { checkpoint })
  assert.equal(result.exitCode, 1)
  assert.equal(result.error.code, 'readback_mismatch')
  assert.equal(result.error.secondary, 'lease_not_held')
  assert.equal(attempts, 1)
  assert.equal(state(ctx, 'pr').pending_value, 'https://github.com/test/project/pull/27')
})

test('local validation runs before API setup without a request key', async (t) => {
  const ctx = await fixture(t)
  ctx.env = {}
  withStore(ctx.path, (db) => db.exec('DELETE FROM task_state'))
  for (const apply of [false, true]) {
    const result = await applySync(ctx, { apply })
    assert.equal(result.error.code, 'task_set_mismatch')
  }
  assert.equal(ctx.server.requestCount, 0)
})

test('refused replacement preserves observed W as C and protects an edit back to old C', async (t) => {
  const ctx = await fixture(t)
  first(ctx).columnId = 7
  withStore(ctx.path, (db) => {
    db.exec("UPDATE task_state SET status = 'running'")
    db.prepare("INSERT INTO sync_state VALUES ('PT-1','column','1','6','7',?,'5',1,NULL,0)").run(now - 20_000)
  })
  const attempts = []
  const fetchImpl = (url, init) => {
    if (init.method === 'GET') return fetch(url, init)
    attempts.push(JSON.parse(init.body))
    throw new Error('refused', { cause: { code: 'ECONNREFUSED' } })
  }
  assert.equal((await applySync(ctx, {}, { fetchImpl })).exitCode, 2)
  assert.deepEqual(attempts, [{ columnId: 8 }])
  const row = state(ctx)
  assert.deepEqual([row.confirmed_value, row.pending_value, row.sent_at], ['7', '7', now - 20_000])
  assert.deepEqual([row.superseded_value, row.superseded_sent_at], ['5', 1])
  first(ctx).columnId = 6
  assert.equal((await applySync(ctx)).exitCode, 1)
  assert.equal(writes(ctx).length, 0)
})

test('long preflight and confirmed prefixes renew the active run before its deadline', async (t) => {
  for (const interval of [2500, 10000]) {
    const tasks = Array.from({ length: 9 }, (_, i) => ({ ...task, key: 'PT-' + (i + 1), scope: ['src/' + i] }))
    const ctx = await fixture(t, tasks)
    withStore(ctx.path, (db) => db.exec("UPDATE task_state SET status = 'ready' WHERE task_id = 'PT-9'"))
    let time = now
    const fetchImpl = (url, init) => {
      if (init.method === 'GET') time += interval
      return fetch(url, init)
    }
    for (let run = 0; run < 2; run++) {
      const result = await applySync(ctx, { force: true }, { clock: () => new Date(time), fetchImpl })
      assert.equal(result.exitCode, 0, result.error?.code)
      assert.deepEqual(writes(ctx).map(({ path, body }) => [path, body]), [['/issues/9', { columnId: 7 }]])
    }
  }
})
