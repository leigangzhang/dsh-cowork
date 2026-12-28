import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeItsaPlan } from '../support/fake-itsaplan.mjs'
import { runCli } from '../../tools/plan/cli.mjs'
import { finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { openStore, openCurrentReadOnlyStore } from '../../tools/plan/store.mjs'
import { boardValueOf, ptDate } from '../../tools/itsaplan/sync-rules.mjs'
import { repositorySlugFromPackage, pullRequestUrl } from '../../tools/itsaplan/sync-targets.mjs'
import { loadMapping } from '../../tools/itsaplan/mapping.mjs'

const mapping = loadMapping().value
const fakeKey = 'synthetic-sync-header'
const at = '2026-03-08T07:59:00.000Z'
const head = 'a'.repeat(40)
const base = 'b'.repeat(40)
const task = { key: 'PT-1', title: 'Test', brief: 'Check', dimension: 'behavior', scope: ['src/'],
  outOfScope: [], acceptance: ['test'], dependsOn: [], sensitivity: 'low', resources: [], approval: null, finish: null }
const source = { kind: 'itsaplan', project: 'DSHC', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: at }

function snapshot(root, tasks) {
  const body = { schemaVersion: 1, key: 'PT', title: 'Test', goal: 'Preview', source, tasks, approval: null }
  writeFileSync(join(root, '.plan/PT.lock.json'), JSON.stringify({ ...body, checksum: snapshotChecksum(body) }))
}

function issue(id = 1, key = task.key) {
  const { brief, dimension, scope, outOfScope, acceptance } = task
  const block = JSON.stringify({ schemaVersion: 1, key, brief, dimension, scope, outOfScope, acceptance })
  const fields = setup().customFields.map(({ id: fieldId, name, fieldType }) => ({ fieldId, name, fieldType, value: null }))
  return { id, projectId: 2, typeId: 4, columnId: 6, initiativeId: 2, archivedAt: null,
    description: '```plan-task\n' + block + '\n```', fields, startDate: null, dueDate: null }
}

function setup() {
  const states = ['backlog', 'unstarted', 'started', 'completed', 'completed']
  const types = ['text', 'text', 'text', 'text', 'url', 'text', 'text', 'select', 'text', 'multi_select']
  return {
    project: mapping.project,
    columns: Object.values(mapping.columns).map((column, index) => ({ ...column, projectId: 2, stateType: states[index] })),
    issueTypes: [{ id: 4, projectId: 2, name: 'Task' }],
    customFields: Object.entries(mapping.fields).map(([name, id], index) => ({ name, id, issueTypeId: null, fieldType: types[index] })),
  }
}

function withStore(path, change) {
  const db = openStore(path)
  try { change(db) } finally { db.close() }
}

async function fixture(t, tasks = [task]) {
  const root = mkdtempSync(join(tmpdir(), 'plan-sync-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.plan'))
  snapshot(root, tasks)
  writeFileSync(join(root, 'package.json'), JSON.stringify({ repository: { url: 'git+https://github.com/test/project.git' } }))
  const path = join(root, '.dsh-cowork/plan/PT.db')
  withStore(path, (db) => {
    for (const { key } of tasks) db.prepare("INSERT INTO task_state VALUES (?, 'PT', 'A', 'Test', 'pending', 0, 1, NULL, NULL)").run(key)
  })
  const server = await createFakeItsaPlan({ setup: setup(), issues: tasks.map(({ key }, i) => issue(i + 1, key)), requireAuth: true })
  t.after(() => server.close())
  const env = { ITSAPLAN_URL: server.url, ITSAPLAN_API_KEY: fakeKey }
  return { root, path, server, env }
}

async function preview({ root, server, env }, args = ['--json'], expected = 0) {
  let stdout = '', stderr = ''
  const code = await runCli(['sync', 'PT', ...args], {
    cwd: root, env, resolveCheckoutRoot: () => root,
    stdout: { write: (chunk) => { stdout += chunk } }, stderr: { write: (chunk) => { stderr += chunk } },
  })
  assert.ok(!stdout.includes(fakeKey) && !stderr.includes(fakeKey))
  assert.ok(server.requests.every(({ method, hasAuth }) => method === 'GET' && hasAuth))
  assert.equal(code, expected, stdout + stderr)
  return args.includes('--json') ? JSON.parse(stdout) : stdout + stderr
}

test('sync rejects write flags before opening the store or contacting the board', async (t) => {
  const ctx = await fixture(t)
  for (const flag of ['--apply', '--force']) assert.match(await preview(ctx, [flag], 2), /还没实现/u)
  assert.equal(ctx.server.requestCount, 0)
})

test('sync previews v4 without migration or database writes and reads all project definitions', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => db.exec('DROP TABLE sync_state; DROP TABLE sync_run; PRAGMA user_version = 4'))
  const before = readFileSync(ctx.path)
  const result = await preview(ctx)
  assert.equal(result.fields.length, 8)
  assert.deepEqual(result.fields.map(({ action }) => action), ['confirm', ...Array(7).fill('skip')])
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
  assert.equal(JSON.parse(stdout).fields.length, 8)
  assert.ok(!stdout.includes(fakeKey) && !stderr.includes(fakeKey))
  assert.ok(ctx.server.requests.every(({ method, hasAuth }) => method === 'GET' && hasAuth))
})

test('SIGKILL before v5 commits rolls back both new tables and preserves the v4 task', async (t) => {
  const ctx = await fixture(t)
  withStore(ctx.path, (db) => db.exec('DROP TABLE sync_state; DROP TABLE sync_run; PRAGMA user_version = 4'))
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
  withStore(ctx.path, (upgraded) => assert.equal(upgraded.pragma('user_version', { simple: true }), 5))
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
  withStore(ctx.path, (db) => db.prepare("INSERT INTO merge_intents VALUES ('PT-1','i',4,?,'m',?,'s',?,NULL)").run(head, at, at))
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
    for (let i = 0; i < (code === 2 ? 3 : 1); i += 1) ctx.server.queueFault({ ...fault, body: { error: fakeKey } })
    assert.ok((await preview(ctx, ['--json'], code)).error)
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
    exec_session: '  UTF-8 会话 ', review: 'pass · test model · 2026-03-07', startDate: '2026-03-07', dueDate: null,
  })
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
  withStore(ctx.path, (db) => db.prepare("INSERT INTO merge_intents VALUES ('PT-1','i',4,?,'m',?,'s',?,NULL)").run(head, at, at))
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
  assert.throws(() => boardValueOf('branch', issue(), mapping))
  assert.throws(() => boardValueOf('worktree', issue(), mapping))
  assert.equal(repositorySlugFromPackage({ repository: 'https://github.com/test/repo' }), 'test/repo')
  for (const repository of ['git@github.com:test/repo.git', 'https://example.org/test/repo', 'https://github.com/test/repo?q=1']) {
    assert.throws(() => repositorySlugFromPackage({ repository }))
  }
  for (const pr of [0, -1, 2 ** 53]) assert.throws(() => pullRequestUrl('test/repo', pr))
})
