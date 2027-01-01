import { legacyStore } from './plan-merge-fixture.mjs'
import test from 'node:test'
import Database from 'better-sqlite3'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { at, base, fakeKey, fixture, head, issue, mapping, setup, snapshot, task, withStore } from '../support/fake-itsaplan.mjs'
import { runCli } from '../../tools/plan/cli.mjs'
import { finishChecksum } from '../../tools/plan/snapshot.mjs'
import { openCurrentReadOnlyStore } from '../../tools/plan/store.mjs'
import { boardValueOf, ptDate } from '../../tools/itsaplan/sync-rules.mjs'
import { repositorySlugFromPackage, pullRequestUrl } from '../../tools/itsaplan/sync-targets.mjs'

async function preview({ root, server, env }, args = ['--json'], expected = 0) {
  let stdout = '', stderr = ''
  const code = await runCli(['sync', 'PT', ...args], {
    cwd: root, env, resolveCheckoutRoot: () => root,
    stdout: { write: (chunk) => { stdout += chunk } }, stderr: { write: (chunk) => { stderr += chunk } },
  })
  assert.ok(!stdout.includes(fakeKey) && !stderr.includes(fakeKey))
  assert.ok(server.requests.every(({ method, hasAuth }) => method === 'GET' && hasAuth))
  assert.equal(code, expected, stdout + stderr)
  return args.includes('--json') && stdout ? JSON.parse(stdout) : stdout + stderr
}

test('sync rejects ambiguous write flags before contacting the board and force alone only previews', async (t) => {
  const ctx = await fixture(t)
  for (const args of [['--apply'], ['--force', '--force'], ['--record-baseline'], ['--json', '--json'],
    ['--plan-session=holder'], ['--apply', '--plan-session=holder', '--plan-generation=0']]) {
    await preview(ctx, args, 2)
  }
  assert.equal(ctx.server.requestCount, 0)
  ctx.server.state.issues[0].columnId = 9
  const before = readFileSync(ctx.path)
  const { fields } = await preview(ctx, ['--force', '--json'], 1)
  assert.equal(fields[0].forced, true)
  assert.deepEqual(readFileSync(ctx.path), before)
})

for (const version of [4, 5, 6, 7]) test(`sync previews v${version} without migration or database writes and reads all project definitions`, async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => legacyStore(db, version))
  const before = readFileSync(ctx.path)
  const result = await preview(ctx)
  assert.equal(result.fields.length, 9)
  assert.equal(result.fields.find(row => row.field === 'branch').reason, 'no_target')
  assert.deepEqual(result.fields.map(({ action }) => action), ['confirm', ...Array(8).fill('skip')])
  assert.deepEqual(ctx.server.requests.map(({ path }) => path), ['/projects/DSHC', '/projects/DSHC/issues', '/issues/1'])
  assert.equal(ctx.server.requests[1].query.includeArchived, 'true')
  assert.deepEqual(readFileSync(ctx.path), before)
  assert.match(await preview(ctx, []), /PT-1.*column.*6.*→.*6/u)
})

test('the executable sync entry reads only the fake server and produces JSON', async (t) => {
  const ctx = await fixture(t)
  const script = fileURLToPath(new URL('../../tools/plan/cli.mjs', import.meta.url))
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [script, 'sync', 'PT', '--json'], {
    cwd: ctx.root, env: ctx.env, timeout: 30_000,
  })
  assert.equal(JSON.parse(stdout).fields.length, 9)
  assert.ok(!stdout.includes(fakeKey) && !stderr.includes(fakeKey))
  assert.ok(ctx.server.requests.every(({ method, hasAuth }) => method === 'GET' && hasAuth))
})

test('v8 rolls back both tables on a name collision or interruption before commit', async (t) => {
  for (const collision of [true, false]) {
    const ctx = await fixture(t)
    withStore(ctx.path, db => {
      legacyStore(db, 7)
      db.exec("INSERT INTO sync_state VALUES ('PT-1','pr','1','c','w',2,'old',1,'error',3)")
      if (collision) db.exec('CREATE TABLE sync_state_v8 (id INTEGER)')
    })
    const inspect = () => {
      const db = openCurrentReadOnlyStore(ctx.path)
      try {
        return [db.pragma('user_version', { simple: true }), db.pragma('foreign_key_check'),
          db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(),
          db.prepare('SELECT * FROM sync_state').all(), db.prepare('SELECT * FROM assignment_state').all()]
      } finally { db.close() }
    }
    const before = inspect()
    if (collision) {
      assert.throws(() => withStore(ctx.path, () => {}), /already exists/)
    } else {
      const url = new URL('../../tools/plan/store.mjs', import.meta.url).href
      const code = `
        import Database from 'better-sqlite3'
        import { openStore } from ${JSON.stringify(url)}
        const pragma = Database.prototype.pragma
        Database.prototype.pragma = function (sql, options) {
          const result = pragma.call(this, sql, options)
          if (sql === 'user_version = 8') process.kill(process.pid, 'SIGKILL')
          return result
        }
        openStore(process.argv[1]).close()
      `
      const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, ctx.path], { timeout: 30_000 })
      assert.equal(child.signal, 'SIGKILL', child.stderr.toString())
    }
    assert.deepEqual(inspect(), before)
    if (collision) {
      const db = new Database(ctx.path)
      try { db.exec('DROP TABLE sync_state_v8') } finally { db.close() }
    }
    withStore(ctx.path, db => assert.equal(db.pragma('user_version', { simple: true }), 8))
    assert.deepEqual(inspect()[3], before[3])
  }
})

test('SIGKILL before v5 commits rolls back both new tables and preserves the v4 task', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => legacyStore(db, 4))
  const storeUrl = new URL('../../tools/plan/store.mjs', import.meta.url).href
  const code = `
    import Database from 'better-sqlite3'
    import { openStore } from ${JSON.stringify(storeUrl)}
    const pragma = Database.prototype.pragma
    Database.prototype.pragma = function (sql, options) {
      const result = pragma.call(this, sql, options)
      if (sql === 'user_version = 5') process.kill(process.pid, 'SIGKILL')
      return result
    }
    openStore(process.argv[1]).close()
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, ctx.path], { timeout: 30_000 })
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString())
  const db = openCurrentReadOnlyStore(ctx.path)
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 4)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('sync_state', 'sync_run')").get().n, 0)
    assert.equal(db.prepare('SELECT task_id FROM task_state').get().task_id, task.key)
  } finally { db.close() }
  await preview(ctx)
  withStore(ctx.path, (upgraded) => assert.equal(upgraded.pragma('user_version', { simple: true }), 8))
})

test('sync checks the complete task set before reporting any actions', async (t) => {
  const ctx = await fixture(t)
  snapshot(ctx.root, [{ ...task, key: 'PT-2' }])
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'task_set_mismatch')
  assert.equal(ctx.server.requestCount, 0)
  snapshot(ctx.root, [task])
  const { issues } = ctx.server.state
  issues.push(issue(2))
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'duplicate_task')
  issues[1] = issue(1, 'PT-2')
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'duplicate_issue')
  issues.length = 1
  issues[0].description = 'no block'
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'invalid_block')
  issues.length = 0
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'task_set_mismatch')
})

test('sync distinguishes a missing field definition from an explicit empty PR', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => {
    legacyStore(db, 5)
    db.prepare("INSERT INTO merge_intents VALUES ('PT-1','i',4,?,'m',?,'s',?,NULL)").run(head, at, at)
  })
  const current = ctx.server.state.issues[0]
  const pr = { fieldId: 5, name: 'pr', fieldType: 'url', value: null }
  current.fields = current.fields.filter((row) => row.name !== 'pr')
  const missing = await preview(ctx, ['--json'], 1)
  assert.equal(missing.error.code, 'field_definition_mismatch')
  assert.equal(missing.fields, undefined)
  current.fields.push(pr)
  for (const value of [null, '']) {
    pr.value = value
    const result = await preview(ctx)
    assert.equal(result.fields.find((row) => row.field === 'pr').reason, 'first_write')
  }
  pr.value = 'https://github.com/test/project/pull/5'
  const drift = await preview(ctx, ['--json'], 1)
  assert.equal(drift.fields.find((row) => row.field === 'pr').action, 'drift')
})

test('sync rejects identity changes, duplicate fields, and unsupported board values', async (t) => {
  const ctx = await fixture(t)
  const current = ctx.server.state.issues[0]
  current.projectId = 3
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'identity_mismatch')
  current.projectId = 2
  current.initiative = { id: 4 }
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'identity_mismatch')
  current.initiative.id = 2
  current.description += current.description
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'invalid_block')
  current.description = issue().description
  const row = current.fields.find((item) => item.name === 'pr')
  current.fields.push(row)
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'invalid_board_value')
  current.fields.pop()
  row.value = 123
  assert.equal((await preview(ctx, ['--json'], 1)).error.code, 'invalid_value')
  row.value = ''
  await preview(ctx)
})

test('sync refuses deleted, renamed or retyped definitions before reading issues', async (t) => {
  const ctx = await fixture(t)
  for (const [key, property, value] of [
    ['columns', 'name', 'new'], ['columns', 'stateType', 'started'], ['columns', 'id', 22],
    ['customFields', 'name', 'new'], ['customFields', 'fieldType', 'number'], ['customFields', 'id', 22],
    ['customFields', 'issueTypeId', 3], ['issueTypes', 'projectId', 1],
  ]) {
    ctx.server.state.setup = setup()
    ctx.server.state.setup[key][0][property] = value
    assert.ok((await preview(ctx, ['--json'], 1)).error)
  }
  assert.ok(ctx.server.requests.every(({ path }) => path === '/projects/DSHC'))
})

test('sync hides the request key in errors, board values and text output', async (t) => {
  const ctx = await fixture(t)
  for (const [fault, code] of [[{ status: 403 }, 1], [{ status: 503 }, 2], [{ drop: true }, 2]]) {
    const count = ctx.server.requestCount
    ctx.server.queueFault({ ...fault, body: { error: fakeKey } })
    assert.ok((await preview(ctx, ['--json'], code)).error)
    assert.equal(ctx.server.requestCount, count + 1)
  }
  const session = ctx.server.state.issues[0].fields.find((row) => row.name === 'exec_session')
  session.value = fakeKey
  await preview(ctx)
  await preview(ctx, [])
  session.value = 'https://example.org/preview?token=synthetic-query'
  const result = await preview(ctx)
  assert.ok(!JSON.stringify(result).includes('synthetic-query'))
  session.fieldType = fakeKey
  await preview(ctx, ['--json'], 1)
})

test('sync uses submissions, intent-only PRs, review dates and the latest attempt', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => {
    db.exec("UPDATE task_state SET status = 'merge_ready'")
    legacyStore(db, 5)
    db.prepare("INSERT INTO merge_intents VALUES ('PT-1','i',27,?,'m',?,'s',?,NULL)").run(head, at, at)
    db.prepare("INSERT INTO submissions VALUES ('PT-1',2,'PT-1#10',?,?,'s',?,2)").run(head, base, at)
    db.prepare("INSERT INTO reviews VALUES ('PT-1',2,'pass','test\nmodel','s',NULL,?,2)").run(at)
    for (const [id, session] of [['PT-1#10', '  UTF-8 会话 '], ['PT-1#9', 'old']]) {
      db.prepare("INSERT INTO assignment_state (assignment_id,task_id,state,session_id,reserved_at) VALUES (?,'PT-1','running',?,?)").run(id, session, at)
    }
  })
  ctx.server.state.issues[0].columnId = 8
  const result = await preview(ctx)
  assert.deepEqual(Object.fromEntries(result.fields.map(({ field, target }) => [field, target])), {
    column: '8', base_sha: base, head_sha: head, pr: 'https://github.com/test/project/pull/27',
    branch: null, exec_session: '  UTF-8 会话 ', review: 'pass · test model · 2026-03-07', startDate: '2026-03-07', dueDate: null,
  })
})

test('latest assignment supplies both session and branch, including a missing branch', async (t) => {
  const ctx = await fixture(t)
  const insert = (id, branch) => withStore(ctx.path, db => db.prepare(
    "INSERT INTO assignment_state (assignment_id, task_id, state, session_id, reserved_at, branch) VALUES (?, 'PT-1','running',?,?,?)"
  ).run('PT-1#' + id, 's' + id, at, branch))
  insert(10, 'task/PT-1-new')
  insert(9, 'task/PT-1-old')
  const read = async () => Object.fromEntries((await preview(ctx)).fields.map(row => [row.field, row.target]))
  const latest = await read()
  assert.deepEqual([latest.exec_session, latest.branch], ['s10', 'task/PT-1-new'])
  insert(11, null)
  const missing = await read()
  assert.deepEqual([missing.exec_session, missing.branch], ['s11', null])
})

test('sync compares only the current issue history and warns on archived values', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => db.exec("INSERT INTO sync_state (task_id,field,issue_id,confirmed_value,updated_at) VALUES ('PT-1','column','1','7',0)"))
  const current = ctx.server.state.issues[0]
  current.columnId = 7
  assert.equal((await preview(ctx)).fields[0].action, 'write')
  current.id = 2
  assert.equal((await preview(ctx, ['--json'], 1)).fields[0].action, 'drift')
  current.id = 1
  current.columnId = 10
  assert.match(await preview(ctx, []), /归档后与上次同步不一致.*取消归档.*10.*7/u)
  current.columnId = 6
  current.archivedAt = at
  const archived = await preview(ctx)
  assert.equal(archived.fields[0].action, 'skip')
  assert.equal(archived.fields[0].warning.reference, '7')
})

test('sync delays an Archived target until non-column values match', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => db.exec(`
    UPDATE task_state SET status = 'cancelled';
    INSERT INTO sync_state (task_id,field,issue_id,confirmed_value,updated_at) VALUES ('PT-1','column','1','6',0)
  `))
  const current = ctx.server.state.issues[0]
  current.dueDate = '2026-01-01'
  assert.equal((await preview(ctx)).fields[0].action, 'write')
  withStore(ctx.path, (db) => {
    legacyStore(db, 5)
    db.prepare("INSERT INTO merge_intents VALUES ('PT-1','i',4,?,'m',?,'s',?,NULL)").run(head, at, at)
  })
  assert.equal((await preview(ctx)).fields[0].reason, 'archive_unconfirmed')
  current.fields.find((row) => row.name === 'pr').value = 'https://github.com/test/project/pull/4'
  assert.equal((await preview(ctx)).fields[0].action, 'write')
})

test('sync uses only the matching Finish without a submission and skips dueDate on reopen', async (t) => {
  const fields = { at, headSha: head, by: 'test' }
  const finish = { ...fields, checksum: finishChecksum('PT', task.key, fields) }
  const ctx = await fixture(t, [{ ...task, finish }, { ...task, key: 'PT-2', scope: ['docs/'] }])
  withStore(ctx.path, (db) => db.exec("UPDATE task_state SET status = 'done' WHERE task_id = 'PT-1'"))
  const current = ctx.server.state.issues[0]
  current.columnId = 9
  const done = await preview(ctx)
  assert.equal(done.fields.find((row) => row.field === 'head_sha').target, head)
  assert.equal(done.fields.find((row) => row.field === 'dueDate').target, '2026-03-07')
  withStore(ctx.path, (db) => db.exec("UPDATE task_state SET status = 'ready' WHERE task_id = 'PT-1'"))
  current.columnId = 7
  current.dueDate = '2026-03-07'
  const reopened = await preview(ctx)
  assert.equal(reopened.fields.find((row) => row.field === 'dueDate').action, 'skip')
  assert.equal(reopened.fields.find((row) => row.field === 'head_sha' && row.task === 'PT-2').target, null)
})

test('sync recognizes PT day boundaries, rejects invalid dates and accepts only GitHub HTTPS PRs', () => {
  assert.equal(ptDate(at), '2026-03-07')
  assert.equal(ptDate('2026-03-09T07:00:00.000Z'), '2026-03-09')
  assert.equal(ptDate('2026-11-01T08:30:00.000Z'), ptDate('2026-11-01T09:30:00.000Z'))
  assert.equal(ptDate('2024-02-29T08:30:00.000Z'), '2024-02-29')
  assert.throws(() => ptDate('2026-02-29T09:00:00.000Z'))
  assert.throws(() => boardValueOf('dueDate', { dueDate: '2026-02-29' }, mapping))
  assert.equal(boardValueOf('branch', issue(), mapping), null)
  assert.throws(() => boardValueOf('worktree', issue(), mapping))
  assert.equal(repositorySlugFromPackage({ repository: 'https://github.com/test/repo' }), 'test/repo')
  for (const repository of ['git@github.com:test/repo.git', 'https://example.org/test/repo', 'https://github.com/test/repo?q=1']) {
    assert.throws(() => repositorySlugFromPackage({ repository }))
  }
  for (const pr of [0, -1, 2 ** 53]) assert.throws(() => pullRequestUrl('test/repo', pr))
})
