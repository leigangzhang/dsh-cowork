import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  withTempDir, legacyAssignments, legacyStore, stateOf, fixedClock, T0, prepareMergeReady,
  runtimeDb, leaveIntent, cli, mergeArgs, makeGh, prView, assertStatus,
} from './plan-merge-fixture.mjs'
import { openStore, openCurrentReadOnlyStore } from '../../tools/plan/store.mjs'
import { readInbox, issueCursor, acknowledge } from '../../tools/itsaplan/inbox-state.mjs'
import { runInbox } from '../../tools/itsaplan/inbox.mjs'
import { runCli } from '../../tools/plan/cli.mjs'
import { fixture as syncFixture, mapping, createFakeItsaPlan, fakeKey } from '../support/fake-itsaplan.mjs'

const scope = { key: 'PT', actor: 'reader', project: 'demo', initiative: 1, document: 2 }
const batch = ['a'.repeat(64)]
const cursor = 'b'.repeat(64)

const timestamp = '2026-01-01T01:00:00.000Z'
async function httpFixture(t, activity = []) {
  const tmp = await syncFixture(t, undefined, false)
  const { initiativeId, documentId } = mapping.plans.PT
  const issue = { ...tmp.issues[0], typeId: 99, title: 'Synthetic title', identifier: 'DEMO-1', createdAt: timestamp }
  const server = await createFakeItsaPlan({
    ...tmp, issues: [issue, { ...issue, id: 2, archived: true }],
    currentUser: { authenticated: true, user: { id: 'reader' } },
    initiatives: { [initiativeId]: { id: initiativeId, title: 'Initiative' } },
    documents: { [documentId]: { id: documentId, title: 'Document' } },
    documentComments: { [documentId]: [{
      id: 'doc-1', documentId, authorId: 'author', parentId: null, body: 'document',
      createdAt: timestamp, updatedAt: timestamp,
    }] },
    activity,
  })
  t.after(() => server.close())
  return { ...tmp, server, env: { ITSAPLAN_URL: server.url, ITSAPLAN_API_KEY: fakeKey } }
}

async function command(ctx, ...args) {
  let stdout = '', stderr = ''
  const code = await runCli(['inbox', 'PT', ...args], {
    cwd: ctx.root, resolveCheckoutRoot: () => ctx.root, env: ctx.env,
    stdout: {
      write: (text) => {
        stdout += text
        ctx.onOutput?.()
      },
    },
    stderr: { write: (text) => { stderr += text } },
  })
  assert.ok(!stdout.includes(fakeKey) && !stderr.includes(fakeKey))
  return { code, stdout, stderr }
}

function activity(id, extra = {}) {
  return { id, issueId: 1, kind: 'comment', actorUserId: 'author', actorName: 'Example',
    body: 'issue', createdAt: timestamp, editedAt: null, replyToId: null, ...extra }
}

test('HTTP inbox lists visible non-Task issues and documents, then acknowledges only that batch', async (t) => {
  const ctx = await httpFixture(t, [activity(1), activity(2, { replyToId: 1 }),
    activity(3, { actorUserId: 'reader' }), activity(4, { issueId: 2 })])
  const first = await command(ctx, '--json')
  assert.equal(first.code, 0)
  const data = JSON.parse(first.stdout)
  assert.equal(data.count, 3)
  assert.equal(data.items.find((item) => item.id === 2).parentId, 1)
  assert.equal((await command(ctx, '--ack', data.cursor)).code, 0)
  ctx.server.state.activity.push(activity(5))
  const later = JSON.parse((await command(ctx, '--json')).stdout)
  assert.equal(later.count, 1)
  assert.equal(later.items[0].id, 5)
  assert.ok(ctx.server.requests.every(({ method }) => method === 'GET'))
  assert.ok(ctx.server.requests.some(({ path }) => path === '/me'))
  assert.ok(!ctx.server.requests.some(({ path }) => path === '/issues/2/feed'))
})

test('initiative feed without reply and edit fields cannot issue a cursor', async (t) => {
  const ctx = await httpFixture(t, [{
    id: 1, source: 'initiative', issueId: null, initiativeId: mapping.plans.PT.initiativeId,
    actorUserId: 'author', kind: 'comment', body: 'direct', createdAt: timestamp,
  }])
  const before = inspect(ctx.path)
  const first = await command(ctx, '--json')
  assert.equal(first.code, 1)
  assert.match(first.stderr, /Initiative/u)
  assert.ok(!first.stdout.includes('cursor'))
  const all = await command(ctx, '--all', '--json')
  assert.equal(all.code, 0)
  const result = JSON.parse(all.stdout)
  assert.equal(result.cursor, null)
  assert.equal(result.items.find((item) => item.type === 'initiative').metadataUnknown, true)
  assert.deepEqual(inspect(ctx.path), before)
})

test('a missing metadata scan cannot replace a previously issued batch', async (t) => {
  const ctx = await httpFixture(t)
  const previous = JSON.parse((await command(ctx, '--json')).stdout)
  const before = inspect(ctx.path)
  ctx.server.state.activity.push(activity(3, {
    issueId: null, initiativeId: mapping.plans.PT.initiativeId, body: 'direct',
  }))
  assert.equal((await command(ctx)).code, 1)
  const all = await command(ctx, '--all')
  assert.equal(all.code, 0)
  assert.match(all.stdout, /回复及编辑信息未知/u)
  assert.deepEqual(inspect(ctx.path), before)
  const requests = ctx.server.requestCount
  assert.equal((await command(ctx, '--ack', previous.cursor)).code, 0)
  assert.deepEqual(ctx.server.requests.slice(requests).map((r) => r.path), ['/me'])
  assert.equal((await command(ctx, '--ack', previous.cursor)).code, 0)
  assert.equal((await command(ctx, '--json')).code, 1)
})

test('missing issue metadata, document identity or a disconnected reply cannot sign a batch', async (t) => {
  const ctx = await httpFixture(t, [activity(1)])
  const before = inspect(ctx.path)
  const entry = ctx.server.state.activity[0]
  const doc = ctx.server.state.documentComments[mapping.plans.PT.documentId][0]
  delete entry.editedAt
  assert.equal((await command(ctx)).code, 1)
  assert.equal((await command(ctx, '--all')).code, 1)
  entry.editedAt = null
  delete entry.replyToId
  assert.equal((await command(ctx)).code, 1)
  entry.replyToId = null
  doc.documentId = 99
  assert.equal((await command(ctx)).code, 1)
  doc.documentId = mapping.plans.PT.documentId
  doc.parentId = 'missing'
  assert.equal((await command(ctx)).code, 1)
  assert.deepEqual(inspect(ctx.path), before)
})

test('a changed scan is not signed and invalid arguments do not make a request', async (t) => {
  const ctx = await httpFixture(t)
  const before = inspect(ctx.path)
  for (const args of [['--all', '--ack', cursor], ['--ack'], ['--json', '--json'], ['--bad']]) {
    assert.equal((await command(ctx, ...args)).code, 2)
  }
  assert.equal(ctx.server.requestCount, 0)
  let changed = false
  ctx.server.setAfterRoute((server, path) => {
    if (!changed && path === '/issues/1/feed') {
      changed = true
      server.state.activity.push(activity(1))
    }
  })
  assert.equal((await command(ctx, '--json')).code, 1)
  assert.deepEqual(inspect(ctx.path), before)
  assert.equal(JSON.parse((await command(ctx, '--json')).stdout).count, 2)
})
test('HTTP feed pages keep replies with their roots and do not double-count initiative mirrors', async (t) => {
  const records = Array.from({ length: 101 }, (_, index) => activity(index + 1))
  records.push(activity(102, { replyToId: 1 }), activity(103, { replyToId: 102 }))
  const ctx = await httpFixture(t, records)
  const result = await command(ctx, '--json')
  assert.equal(result.code, 0)
  assert.equal(JSON.parse(result.stdout).count, 104)
  for (const path of ['/issues/1/feed', '/initiatives/' + mapping.plans.PT.initiativeId + '/feed']) {
    const pages = ctx.server.requests.filter((req) => req.path === path)
    assert.equal(pages.length, 4)
    assert.ok(pages[1].query.cursor)
  }
})

async function rejectWithoutReplacing(ctx) {
  const before = inspect(ctx.path)
  const result = await command(ctx, '--json')
  assert.equal(result.code, 1)
  assert.equal(result.stdout, '')
  assert.deepEqual(inspect(ctx.path), before)
}

for (const [path, body] of [
  ['/projects/DSHC/issues', []],
  ['/issues/1/feed', { items: [], nextCursor: null }],
]) {
  test(`persistent mirror gap at ${path} preserves the earlier cursor`, async (t) => {
    const ctx = await httpFixture(t, [activity(1), activity(2, { issueId: 2 })])
    const previous = JSON.parse((await command(ctx, '--json')).stdout)
    assert.equal(previous.count, 2)
    ctx.server.setBeforeResponse((phase, request) => {
      if (phase === 'before' && request.path === path) ctx.server.queueFault({ status: 200, body })
    })
    await rejectWithoutReplacing(ctx)
    await rejectWithoutReplacing(ctx)
    assert.equal((await command(ctx, '--ack', previous.cursor)).code, 0)
    assert.ok(!ctx.server.requests.some(({ path }) => path === '/issues/2/feed'))
  })
}

test('summary and detail conflicts never replace a pending batch', async (t) => {
  const ctx = await httpFixture(t, [activity(1)])
  const previous = JSON.parse((await command(ctx, '--json')).stdout)
  const issue = ctx.server.state.issues[0]
  issue.initiative = { id: 99 }
  await rejectWithoutReplacing(ctx)
  issue.initiative = { id: mapping.plans.PT.initiativeId }
  ctx.server.setBeforeResponse((phase, request) => {
    if (phase === 'before' && request.path === '/issues/1') {
      ctx.server.queueFault({ status: 200, body: { ...issue, initiativeId: 99 } })
    }
  })
  await rejectWithoutReplacing(ctx)
  ctx.server.setBeforeResponse(null)
  for (const mismatch of [{ projectId: 99 }, { archived: true }, { columnId: mapping.columns.archived.id }]) {
    ctx.server.setBeforeResponse((phase, request) => {
      if (phase === 'before' && request.path === '/projects/DSHC/issues') {
        ctx.server.queueFault({ status: 200, body: [{ ...issue, archived: false, ...mismatch }, ctx.server.state.issues[1]] })
      }
    })
    await rejectWithoutReplacing(ctx)
  }
  assert.equal((await command(ctx, '--ack', previous.cursor)).code, 0)
})

test('a foreign store is rejected before reading and inside the issuing transaction', () => withTempDir((directory) => {
  const path = fixture(directory, 6)
  const initial = readInbox(path, scope)
  const writable = openStore(path)
  try {
    writable.prepare("INSERT INTO meta (key, value) VALUES ('plan_key', 'XX')").run()
    legacyStore(writable, 6)
  } finally {
    writable.close()
  }
  const before = inspect(path)
  assert.throws(() => readInbox(path, scope), /inbox 状态或游标无效/u)
  assert.throws(() => issueCursor(path, scope, initial, cursor, batch), /inbox 状态或游标无效/u)
  assert.deepEqual(inspect(path), before)
}))

test('a failed issuance warns that the displayed cursor is invalid', async (t) => {
  const ctx = await httpFixture(t)
  const previous = JSON.parse((await command(ctx, '--json')).stdout)
  const before = inspect(ctx.path)
  ctx.onOutput = () => {
    const db = openStore(ctx.path)
    try {
      db.exec("CREATE TRIGGER reject_issuance BEFORE UPDATE ON inbox_state BEGIN SELECT RAISE(ABORT, 'synthetic'); END")
    } finally {
      db.close()
    }
  }
  const result = await command(ctx, '--json')
  assert.equal(result.code, 2)
  assert.match(result.stderr, /刚显示的游标无效/u)
  assert.notEqual(JSON.parse(result.stdout).cursor, previous.cursor)
  assert.deepEqual(inspect(ctx.path).store, before.store)
  ctx.onOutput = undefined
  const db = openStore(ctx.path)
  try {
    db.exec('DROP TRIGGER reject_issuance')
  } finally {
    db.close()
  }
  assert.equal((await command(ctx, '--ack', previous.cursor)).code, 0)
})

test('HTTP errors and incomplete pages cannot replace an earlier valid cursor', async (t) => {
  const ctx = await httpFixture(t, [activity(1)])
  const first = JSON.parse((await command(ctx, '--json')).stdout)
  const before = inspect(ctx.path)
  for (const fault of [{ status: 401 }, { status: 403 }, { drop: true }, { status: 500 }]) {
    ctx.server.queueFault(fault)
    assert.equal((await command(ctx, '--json')).code, 2)
  }
  for (const body of [{ items: [] }, { items: [], nextCursor: { id: 1, ts: timestamp } },
    { items: [activity(1)], nextCursor: { id: 9, ts: timestamp } }]) {
    for (let i = 0; i < 3; i += 1) ctx.server.queueFault({})
    ctx.server.queueFault({ status: 200, body })
    assert.equal((await command(ctx, '--json')).code, 1)
  }
  assert.deepEqual(inspect(ctx.path), before)
  assert.equal((await command(ctx, '--ack', first.cursor)).code, 0)
})

test('a missing cursor on both scans is not a terminal page', async (t) => {
  const ctx = await httpFixture(t)
  const before = inspect(ctx.path)
  ctx.server.setAfterRoute((server, path) => {
    if (path === '/documents/' + mapping.plans.PT.documentId) {
      server.queueFault({ status: 200, body: { items: [] } })
    }
  })
  assert.equal((await command(ctx, '--json')).code, 1)
  assert.deepEqual(inspect(ctx.path), before)
})

test('a response lacking an explicit authentication decision cannot identify the reader', async (t) => {
  const ctx = await httpFixture(t)
  ctx.server.state.currentUser = { user: { id: 'reader' } }
  assert.equal((await command(ctx, '--json')).code, 2)
  assert.equal(ctx.server.requestCount, 1)
})

test('an archived column is excluded even if the archived flag is false', async (t) => {
  const ctx = await httpFixture(t, [activity(1)])
  ctx.server.state.issues[0].columnId = mapping.columns.archived.id
  const result = await command(ctx, '--json')
  assert.equal(result.code, 0)
  assert.equal(JSON.parse(result.stdout).count, 1)
  assert.ok(!ctx.server.requests.some(({ path }) => path === '/issues/1/feed'))
})

test('an asynchronous output failure cannot issue a cursor', () => withTempDir(async (directory) => {
  const path = fixture(directory, 5)
  const before = inspect(path)
  await assert.rejects(listing(directory, board([]), {
    write: async () => { throw new Error('interrupted') },
  }))
  assert.deepEqual(inspect(path), before)
}))

test('confirmation is unavailable while the output stream is still pending', () => withTempDir(async (directory) => {
  const path = fixture(directory, 5)
  const before = inspect(path)
  const ready = Promise.withResolvers()
  const listingDone = listing(directory, board([]), { write: () => ready.promise })
  assert.deepEqual(inspect(path), before)
  ready.resolve()
  await listingDone
  assert.equal(inspect(path).store.version, 8)
}))

test('an archived issue can return and an edited document is shown again', async (t) => {
  const ctx = await httpFixture(t, [activity(2, { issueId: 2 })])
  const first = JSON.parse((await command(ctx, '--json')).stdout)
  assert.equal((await command(ctx, '--ack', first.cursor)).code, 0)
  ctx.server.state.issues[1].archived = false
  ctx.server.state.documentComments[mapping.plans.PT.documentId][0].updatedAt = '2026-01-01T02:00:00Z'
  const next = JSON.parse((await command(ctx, '--json')).stdout)
  assert.equal(next.count, 2)
  assert.equal(next.items.find((item) => item.type === 'document').edited, true)
})

test('anonymous or changed identity cannot read or acknowledge another account', async (t) => {
  const ctx = await httpFixture(t)
  const first = JSON.parse((await command(ctx, '--json')).stdout)
  ctx.server.state.currentUser = { authenticated: false }
  assert.equal((await command(ctx, '--json')).code, 2)
  ctx.server.state.currentUser = { authenticated: true, user: { id: 'other' } }
  assert.equal((await command(ctx, '--ack', first.cursor)).code, 1)
  ctx.server.state.currentUser.user.id = 'reader'
  assert.equal((await command(ctx, '--ack', first.cursor)).code, 0)
})

function comment(id, body, extra = {}) {
  return { id, body, author: 'writer', createdAt: timestamp, ...extra }
}

function listing(directory, sources, options = {}) {
  const path = join(directory, 'test.db')
  const output = []
  const context = {
    path, scope, approver: 'approver', sources, complete: true,
    write: (line) => { output.push(line) }, ...options,
  }
  return runInbox(context).then(() => output.join(''))
}

function source(type, id, comments) {
  return { type, id, title: 'Example', comments }
}

function board(comments) {
  return [source('issue', 4, comments), source('initiative', 1, []), source('document', 2, [])]
}

test('ack only consumes the displayed versions, including when a smaller id arrives late', () => withTempDir(async (directory) => {
  const path = fixture(directory, 5)
  const old = comment(9, 'first')
  const first = JSON.parse(await listing(directory, board([old, comment(10, 'unchanged')]), { json: true }))
  assert.equal(first.count, 2)
  acknowledge(path, scope, first.cursor)
  const late = comment(1, 'late')
  const edited = { ...old, body: 'edited', editedAt: timestamp }
  const sources = board([edited, late, comment(10, 'unchanged')])
  sources[1].comments.push(comment(9, 'initiative'))
  sources[2].comments.push(comment(9, 'document'))
  const next = JSON.parse(await listing(directory, sources, { json: true }))
  assert.deepEqual(next.items.map((item) => item.body).sort(), ['document', 'edited', 'initiative', 'late'])
  assert.equal(next.items.find((item) => item.body === 'edited').edited, true)
  acknowledge(path, scope, next.cursor)
  assert.equal(JSON.parse(await listing(directory, sources, { json: true })).count, 0)
}))

test('all is read-only and incomplete scans and interrupted output preserve the previous batch', () => withTempDir(async (directory) => {
  const path = fixture(directory, 4)
  const sources = board([comment(1, 'abc')])
  const before = inspect(path)
  const all = JSON.parse(await listing(directory, sources, { all: true, json: true }))
  assert.equal(all.cursor, null)
  assert.deepEqual(inspect(path), before)
  await assert.rejects(listing(directory, sources, { complete: false }))
  await assert.rejects(listing(directory, sources.filter((item) => item.type !== 'initiative')))
  await assert.rejects(listing(directory, sources.filter((item) => item.type !== 'document')))
  await assert.rejects(listing(directory, board([comment(1, 'abc'), comment(1, 'conflict')])))
  await assert.rejects(listing(directory, sources, { write: () => { throw new Error('write failed') } }))
  assert.deepEqual(inspect(path), before)
  const first = JSON.parse(await listing(directory, sources, { json: true }))
  const pending = readInbox(path, scope)
  await listing(directory, sources, { all: true })
  await assert.rejects(listing(directory, sources, { complete: false }))
  assert.deepEqual(readInbox(path, scope), pending)
  acknowledge(path, scope, first.cursor)
}))

test('a change at the same timestamp is distinct from the acknowledged content', () => withTempDir(async (directory) => {
  const path = fixture(directory, 6)
  const original = comment(8, 'before', { editedAt: timestamp })
  const first = JSON.parse(await listing(directory, board([original]), { json: true }))
  acknowledge(path, scope, first.cursor)
  const changed = { ...original, body: 'after' }
  const next = JSON.parse(await listing(directory, board([changed]), { json: true }))
  assert.equal(next.count, 1)
  assert.equal(next.items[0].body, 'after')
}))

test('reply to self, approval, truncation and redaction are safe in both formats', () => withTempDir(async (directory) => {
  fixture(directory, 6)
  const marker = 'synthetic-private-value'
  const comments = [
    comment(1, 'self', { author: scope.actor }),
    comment(2, '批准\n\x1b[31m\r\nFAKE', { author: 'approver', parentId: 1 }),
    comment(3, '字'.repeat(501)),
    comment(4, marker),
  ]
  const sources = board(comments)
  sources[0].title = marker
  const opts = { all: true, sensitive: marker }
  const text = await listing(directory, sources, opts)
  assert.ok(!text.includes(marker) && !text.includes('\x1b'))
  assert.match(text, /\n +FAKE/u)
  const json = await listing(directory, sources, { ...opts, json: true })
  assert.ok(!json.includes(marker))
  const result = JSON.parse(json)
  assert.equal(result.untrusted, true)
  assert.equal(result.count, 3)
  assert.equal(result.items[0].parentId, 1)
  assert.equal(result.items[0].approval, '批准')
  assert.equal(result.items[1].truncated, true)
  assert.equal(result.items[1].body.length, 500)
}))


function fixture(directory, version) {
  const path = join(directory, 'test.db')
  const db = openStore(path)
  try {
    legacyStore(db, version)
    if (version >= 5) {
      db.exec("INSERT INTO sync_state (task_id,field,issue_id,pending_value,updated_at) VALUES ('T','column','I','ready',1)")
    }
    return path
  } finally {
    db.close()
  }
}

function inspect(path) {
  const db = openCurrentReadOnlyStore(path)
  try {
    const schema = db.prepare("SELECT name,sql FROM sqlite_master ORDER BY name").all()
    const sync = db.pragma('user_version', { simple: true }) === 4 ? [] : db.prepare('SELECT * FROM sync_state').all()
    return { schema, sync, store: stateOf(path) }
  } finally {
    db.close()
  }
}

for (const version of [4, 5, 6, 7]) {
  test(`v${version} first listing and acknowledgement preserve the old store`, () => withTempDir((directory) => {
    const path = fixture(directory, version)
    const before = inspect(path)
    const initial = readInbox(path, scope)
    assert.deepEqual(inspect(path), before)
    assert.deepEqual(initial.confirmed, [])
    assert.throws(() => acknowledge(path, scope, cursor))
    assert.deepEqual(inspect(path), before)
    issueCursor(path, scope, initial, cursor, batch)
    const pending = readInbox(path, scope)
    assert.deepEqual(pending.confirmed, [])
    const after = inspect(path)
    assert.equal(after.store.version, 8)
    assert.deepEqual({ ...after.store, version }, before.store)
    assert.deepEqual(after.sync, before.sync)
    acknowledge(path, scope, cursor)
    assert.deepEqual(readInbox(path, scope).confirmed, batch)
    acknowledge(path, scope, cursor)
    assert.deepEqual(readInbox(path, scope).confirmed, batch)
  }))
}

test('stale issuance, foreign scope and unknown cursors cannot consume a valid batch', () => withTempDir((directory) => {
  const path = fixture(directory, 6)
  const initial = readInbox(path, scope)
  issueCursor(path, scope, initial, cursor, batch)
  const next = 'c'.repeat(64)
  assert.throws(() => issueCursor(path, scope, initial, next, []))
  assert.throws(() => acknowledge(path, scope, next))
  assert.throws(() => acknowledge(path, { ...scope, key: 'XX' }, cursor))
  assert.throws(() => acknowledge(path, { ...scope, actor: 'other' }, cursor))
  assert.throws(() => readInbox(path, { ...scope, document: 3 }))
  assert.deepEqual(readInbox(path, scope).confirmed, [])
  acknowledge(path, scope, cursor)
  const current = readInbox(path, scope)
  issueCursor(path, scope, current, next, [])
  assert.throws(() => acknowledge(path, scope, cursor))
  acknowledge(path, scope, next)
  assert.deepEqual(readInbox(path, scope).confirmed, batch)
}))

test('failed issuance rolls back all migrations', () => withTempDir((directory) => {
  const path = fixture(directory, 4)
  const before = inspect(path)
  const initial = readInbox(path, scope)
  assert.throws(() => issueCursor(path, scope, { ...initial, generation: 1 }, cursor, batch))
  assert.deepEqual(inspect(path), before)
}))

for (const kind of ['pending', 'registered']) {
  test(`v6 ${kind} binding survives v8 issuance and acknowledgement`, () => withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const path = runtimeDb(directory)
    if (kind === 'pending') await leaveIntent(directory, clock)
    else {
      await prepareMergeReady(directory, clock)
      assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, makeGh(prView()).gh), 0)
    }
    const db = openStore(path)
    try {
      legacyStore(db, 6)
    } finally {
      db.close()
    }
    const before = stateOf(path)
    const rows = kind === 'pending' ? before.mergeIntents : before.merges
    assert.equal(rows.length, 1)
    assert.notEqual(rows[0].binding, 'legacy')
    issueCursor(path, scope, readInbox(path, scope), cursor, batch)
    acknowledge(path, scope, cursor)
    const after = stateOf(path)
    assert.deepEqual({ ...after, assignments: legacyAssignments(after.assignments) }, { ...before, version: 8 })
  }))
}
