import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../../tools/plan/cli.mjs'
import { openCurrentReadOnlyStore } from '../../tools/plan/store.mjs'
import { acquirePlan, fixedClock, leaveIntent, legacyStore, T0, withTempDir } from './plan-merge-fixture.mjs'
import { approvalFingerprint, evaluateApproval } from '../../tools/itsaplan/approval.mjs'
import { createItsaPlanClient } from '../../tools/itsaplan/client.mjs'
import { readBoardStable } from '../../tools/itsaplan/export.mjs'
import { createFakeItsaPlan, fixture, mapping, fakeKey, withStore, issue, task, snapshot } from '../support/fake-itsaplan.mjs'

const privateText = 'synthetic-private-data'
const imageHeader = "docker image inspect --format '{{json .RepoTags}} {{json .RepoDigests}}' <images>"

function git(root, ...args) {
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  }
  execFileSync('git', args, { cwd: root, env, stdio: 'pipe', timeout: 10_000 })
}

async function context(t) {
  const local = await fixture(t, [], false)
  mkdirSync(join(local.root, 'src'))
  git(local.root, 'init', '--quiet', '-b', 'task/PT-6-doctor')
  git(local.root, 'add', '.plan/PT.lock.json')
  git(local.root, 'commit', '-m', 'fixture')
  const { setup } = local
  for (const [name, options] of Object.entries(mapping.options)) {
    const field = setup.customFields.find((entry) => entry.name === name)
    field.options = Object.entries(options).map(([value, id]) => ({ id, value }))
    if (name === 'sensitivity') {
      field.options = [{ id: options.low, value: '低' }, { id: options.high, value: '高' }]
    }
  }
  const server = await createFakeItsaPlan({
    ...local,
    currentUser: { authenticated: true, user: { id: 'synthetic-user', role: 'user' }, version: '2.1.0' },
    initiatives: { 2: { id: 2, projects: [mapping.project], title: 'Test', description: 'Preview' } },
    documents: { 9: { id: 9, projectId: 2, archivedAt: null, title: privateText, version: 3 } },
  })
  t.after(() => server.close())
  const env = { HOME: local.root, ITSAPLAN_API_KEY: fakeKey, ITSAPLAN_URL: server.url }
  return { ...local, server, env }
}

async function doctor(ctx, args = ['--json'], key = 'PT') {
  let stdout = ''
  let stderr = ''
  const code = await runCli(['doctor', key, ...args], {
    doctorDiagnostics: ctx.doctorDiagnostics,
    cwd: ctx.root, env: ctx.env, clock: ctx.clock, resolveCheckoutRoot: () => assert.fail('unexpected Git root lookup'),
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
  })
  for (const value of [privateText, fakeKey, ctx.env.ITSAPLAN_URL, ctx.root, mapping.approverUserId]) {
    assert.ok(!stdout.includes(value) && !stderr.includes(value))
  }
  const data = args.includes('--json') && stdout ? JSON.parse(stdout) : null
  if (data) {
    assert.equal(data.skipped, data.checks.filter((row) => row.status === 'skip').length)
    assert.ok(data.checks.every((row) => row.next && ['ok', 'warn', 'fail', 'skip'].includes(row.status)))
  }
  return { code, stdout, stderr, rows: new Map(data?.checks.map((row) => [row.check, row])) }
}

test('offline keeps the old store intact and makes no HTTP requests', async (t) => {
  const ctx = await context(t)
  withStore(ctx.path, (db) => legacyStore(db, 4))
  const before = readFileSync(ctx.path)
  const result = await doctor(ctx, ['--offline', '--json'])
  assert.equal(result.code, 0)
  assert.equal(ctx.server.requestCount, 0)
  assert.equal(result.rows.get('store').version, 4)
  assert.equal(result.rows.get('syncQueue').status, 'skip')
  assert.equal(result.rows.get('syncRun').status, 'skip')
  assert.equal(result.rows.get('comparison').status, 'skip')
  assert.equal(result.rows.get('snapshot').status, 'ok')
  assert.equal(result.rows.get('index').status, 'ok')
  assert.deepEqual(readFileSync(ctx.path), before)
  const db = openCurrentReadOnlyStore(ctx.path)
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 4)
  } finally {
    db.close()
  }
  const plain = await doctor(ctx, ['--offline'])
  assert.match(plain.stdout, /未检查 \d+ 项/u)
  assert.equal(ctx.server.requestCount, 0)
})

test('invalid arguments and unregistered plan keys fail without echoing user input', async (t) => {
  const ctx = await context(t)
  for (const args of [['--images'], ['--images', '--json'], ['--offline', '--offline'], ['--json', '--json'],
    ['--images', 'x', '--images', 'y'], ['--unknown', privateText]]) {
    assert.equal((await doctor(ctx, args)).code, 2)
  }
  assert.equal((await doctor(ctx, ['--json'], 'XX')).code, 2)
  assert.equal(ctx.server.requestCount, 0)
})

test('credential file checks use metadata only and preserve local checks', async (t) => {
  const ctx = await context(t)
  const dir = join(ctx.root, '.config/dsh-cowork')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'itsaplan.env')
  writeFileSync(file, privateText, { mode: 0o600 })
  assert.equal((await doctor(ctx, ['--offline', '--json'])).rows.get('permissions').status, 'ok')
  chmodSync(file, 0o644)
  const result = await doctor(ctx, ['--offline', '--json'])
  assert.equal(result.code, 1)
  assert.equal(result.rows.get('permissions').status, 'fail')
  assert.equal(result.rows.get('tracked').status, 'ok')
})

test('authentication errors and disallowed accounts fail independently', async (t) => {
  const ctx = await context(t)
  const { currentUser } = ctx.server.state
  currentUser.user.role = 'admin'
  currentUser.user.id = mapping.approverUserId
  const forbidden = await doctor(ctx)
  assert.equal(forbidden.code, 1)
  assert.equal(forbidden.rows.get('administrator').status, 'fail')
  assert.equal(forbidden.rows.get('approver').status, 'fail')
  currentUser.user.id = 'another-user'
  currentUser.user.role = 'god'
  assert.equal((await doctor(ctx)).rows.get('administrator').status, 'fail')
  currentUser.user.role = null
  delete currentUser.version
  const unknown = await doctor(ctx)
  assert.equal(unknown.rows.get('administrator').status, 'skip')
  assert.equal(unknown.rows.get('version').status, 'skip')
  ctx.server.queueFault({ status: 401, body: { message: privateText } })
  const anonymous = await doctor(ctx)
  assert.equal(anonymous.code, 1)
  assert.equal(anonymous.rows.get('authentication').status, 'fail')
  assert.equal(anonymous.rows.get('project').status, 'skip')
  assert.equal(anonymous.rows.get('snapshot').status, 'ok')
})

test('a forbidden project read does not block initiative or document checks', async (t) => {
  const ctx = await context(t)
  ctx.server.setBeforeResponse((phase, request) => {
    if (phase === 'before' && request.path === '/projects/DSHC') ctx.server.queueFault({ status: 403 })
  })
  const result = await doctor(ctx)
  assert.equal(result.rows.get('project').status, 'skip')
  assert.equal(result.rows.get('initiative').status, 'ok')
  assert.equal(result.rows.get('document').status, 'ok')
  assert.ok(ctx.server.requests.every((request) => request.method === 'GET'))
})

function approvedTask(ctx) {
  const entry = { ...issue(), title: task.title, links: [], identifier: 'DSHC-1', createdAt: '2026-01-01T00:00:00Z' }
  entry.fields.find((field) => field.name === 'sensitivity').optionIds = [mapping.options.sensitivity.low]
  entry.fields.find((field) => field.name === 'resources').optionIds = []
  ctx.server.state.issues.push(entry)
  ctx.server.state.activity.push({
    id: 1, issueId: 1, kind: 'comment', actorUserId: mapping.approverUserId,
    body: '批准 ' + approvalFingerprint(entry, mapping), createdAt: entry.createdAt, replyToId: null,
  })
  ctx.server.state.documentComments[9] = [{
    id: 'document-approval', documentId: 9, authorId: mapping.approverUserId, body: '批准',
    documentVersion: 3, createdAt: entry.createdAt, updatedAt: entry.createdAt, parentId: null,
  }]
  return entry
}

test('stable comparison identifies task fields and reports invalidated approval separately', async (t) => {
  const ctx = await context(t)
  const entry = approvedTask(ctx)
  const file = join(ctx.root, '.plan/PT.lock.json')
  const before = readFileSync(file)
  const added = await doctor(ctx)
  assert.deepEqual(added.rows.get('comparison').added, ['PT-1'])
  assert.equal(added.rows.get('approvals').status, 'ok')
  assert.deepEqual(readFileSync(file), before)
  snapshot(ctx.root, [task])
  entry.title = privateText
  const changed = await doctor(ctx)
  assert.equal(changed.rows.get('comparison').status, 'fail')
  assert.ok(changed.rows.get('comparison').changedTasks[0].fields.includes('title'))
  assert.deepEqual(changed.rows.get('approvals').tasks, [{ key: 'PT-1', status: 'invalidated' }])
  assert.equal(changed.rows.get('approvals').status, 'fail')
  assert.ok(ctx.server.requests.every((request) => request.method === 'GET'))
})

async function saveMatchingSnapshot(ctx) {
  const client = createItsaPlanClient({ env: ctx.env, inbox: true, singleAttempt: true })
  const plan = { ...mapping.plans.PT, key: 'PT' }
  const board = await readBoardStable(client, mapping, plan, { exists: false, snapshot: null },
    '2026-01-01T00:00:00.000Z', ctx.root)
  const file = join(ctx.root, '.plan/PT.lock.json')
  writeFileSync(file, JSON.stringify(board.snapshot))
  git(ctx.root, 'add', '.plan/PT.lock.json')
  git(ctx.root, 'commit', '-m', 'matching fixture')
  withStore(ctx.path, (db) => db.exec('UPDATE leases SET released_at = heartbeat_at'))
  const clock = fixedClock(T0)
  await acquirePlan(ctx.root, clock)
  ctx.clock = clock.clock
  return file
}

for (const target of ['Plan', 'Task']) {
  test(`a matching snapshot with withdrawn ${target} approval still fails doctor`, async (t) => {
    const ctx = await context(t)
    approvedTask(ctx)
    const { documentComments, activity } = ctx.server.state
    const comment = target === 'Plan' ? documentComments[9][0] : activity[0]
    comment.body = '撤回批准'
    const file = await saveMatchingSnapshot(ctx)
    const before = readFileSync(file)
    const result = await doctor(ctx)
    assert.equal(result.rows.get('comparison').status, 'ok')
    assert.equal(result.rows.get('index').status, 'ok')
    assert.equal(result.rows.get('approvals').status, 'fail')
    assert.equal(result.code, 1)
    assert.equal(result.rows.get('approvals').plan, target === 'Task')
    assert.deepEqual(result.rows.get('approvals').tasks,
      target === 'Task' ? [{ key: 'PT-1', status: 'withdrawn' }] : [])
    assert.deepEqual(readFileSync(file), before)
  })
}

test('a previously approved task with complete history but no approval is invalidated', async (t) => {
  const ctx = await context(t)
  const entry = approvedTask(ctx)
  const file = await saveMatchingSnapshot(ctx)
  const before = readFileSync(file)
  const history = [
    {
      id: 1, issueId: entry.id, kind: 'activity', action: 'created', createdAt: entry.createdAt,
      payload: { title: { value: entry.title }, description: { value: entry.description } },
    },
    {
      id: 2, issueId: entry.id, kind: 'activity', action: 'field', createdAt: '2026-01-01T00:00:01Z',
      payload: { subject: { id: mapping.fields.sensitivity }, to: { id: mapping.options.sensitivity.low } },
    },
  ]
  assert.equal(evaluateApproval(history, { issue: entry, mapping, complete: true }).status, 'none')
  ctx.server.state.activity = history
  const result = await doctor(ctx)
  assert.equal(result.code, 1)
  assert.equal(result.rows.get('comparison').status, 'fail')
  assert.deepEqual(result.rows.get('comparison').changedTasks, [{ key: 'PT-1', fields: ['approval'] }])
  assert.equal(result.rows.get('approvals').status, 'fail')
  assert.deepEqual(result.rows.get('approvals').tasks, [{ key: 'PT-1', status: 'invalidated' }])
  assert.deepEqual(readFileSync(file), before)
})

test('matching snapshots ignore export time and expose removed tasks without writing', async (t) => {
  const ctx = await context(t)
  approvedTask(ctx)
  const file = await saveMatchingSnapshot(ctx)
  const before = readFileSync(file)
  const same = await doctor(ctx)
  assert.equal(same.rows.get('comparison').status, 'ok')
  assert.equal(same.rows.get('approvals').status, 'ok')
  assert.equal(same.code, 0)
  ctx.server.state.issues = []
  const removed = await doctor(ctx)
  assert.deepEqual(removed.rows.get('comparison').removed, ['PT-1'])
  assert.deepEqual(readFileSync(file), before)
})

test('an unreadable board fails comparison but skips uninspected approvals', async (t) => {
  const ctx = await context(t)
  ctx.server.setBeforeResponse((phase, request) => {
    if (phase === 'before' && request.path === '/initiatives/2') ctx.server.queueFault({ status: 500 })
  })
  const result = await doctor(ctx)
  assert.equal(result.rows.get('comparison').status, 'fail')
  assert.equal(result.rows.get('comparison').reason, 'read_or_protocol_error')
  assert.equal(result.rows.get('approvals').status, 'skip')
  assert.equal(result.rows.get('document').status, 'ok')
})

test('lease expiry compares instants when milliseconds are omitted', async (t) => {
  const ctx = await context(t)
  withStore(ctx.path, (db) => db.exec("UPDATE leases SET expires_at='2026-01-01T00:00:00Z'"))
  ctx.clock = () => new Date('2026-01-01T00:00:00.500Z')
  const result = await doctor(ctx, ['--offline', '--json'])
  assert.equal(result.rows.get('expiredLeases').count, 1)
  assert.equal(result.rows.get('expiredLeases').status, 'warn')
})

test('branch matching requires the complete Plan branch grammar and exact key', async (t) => {
  const ctx = await context(t)
  for (const branch of ['task/PT-0-example', 'sync/PT-invalid', 'task/XX-1-example', 'snapshot/PT-20260101-1']) {
    git(ctx.root, 'branch', '-m', branch)
    const result = await doctor(ctx, ['--offline', '--json'])
    assert.equal(result.rows.get('branch').status, 'fail', branch)
  }
  git(ctx.root, 'branch', '-m', 'sync/PT-20260101')
  assert.equal((await doctor(ctx, ['--offline', '--json'])).rows.get('branch').status, 'ok')
})

test('unstable reads and denied document comments never claim a verified comparison', async (t) => {
  const ctx = await context(t)
  ctx.server.setAfterRoute((server, path) => {
    if (path === '/initiatives/2') server.state.initiatives[2].title += 'x'
  })
  const unstable = await doctor(ctx)
  assert.equal(unstable.rows.get('comparison').status, 'fail')
  assert.equal(unstable.rows.get('comparison').reason, 'unstable_board')
  assert.equal(unstable.rows.get('approvals').status, 'skip')
  ctx.server.setAfterRoute(null)
  ctx.server.setBeforeResponse((phase, request) => {
    if (phase === 'before' && request.path === '/documents/9/comments') ctx.server.queueFault({ status: 403 })
  })
  const denied = await doctor(ctx)
  assert.equal(denied.rows.get('comparison').status, 'skip')
  assert.equal(denied.rows.get('approvals').status, 'skip')
})

test('invalid board data and unconfirmed approvals retain distinct outcomes', async (t) => {
  const ctx = await context(t)
  approvedTask(ctx)
  await saveMatchingSnapshot(ctx)
  ctx.server.state.activity = []
  const unconfirmed = await doctor(ctx)
  assert.deepEqual(unconfirmed.rows.get('approvals').tasks, [{ key: 'PT-1', status: 'unconfirmed' }])
  ctx.server.state.initiatives[2].description = ''
  ctx.doctorDiagnostics = { options: {}, boardErrors: Object.create(null) }
  const invalid = await doctor(ctx)
  assert.deepEqual({ ...ctx.doctorDiagnostics.boardErrors }, { empty_goal: 1, invalid_value: 1 })
  assert.ok(!invalid.stdout.includes('empty_goal'))
  assert.equal(invalid.rows.get('comparison').reason, 'invalid_board')
  assert.equal(invalid.rows.get('approvals').status, 'skip')
})

test('malformed initiative data does not hide a later document result', async (t) => {
  const ctx = await context(t)
  ctx.server.state.initiatives[2].projects = {}
  const result = await doctor(ctx)
  assert.equal(result.code, 1)
  assert.equal(result.rows.get('initiative').status, 'fail')
  assert.equal(result.rows.get('document').status, 'ok')
  assert.equal(result.rows.get('administrator').status, 'ok')
})

test('missing credentials and store are reported without creating a database', async (t) => {
  const ctx = await context(t)
  const dir = join(ctx.root, 'empty')
  mkdirSync(dir)
  const result = await doctor({ ...ctx, root: dir, env: { HOME: dir } })
  assert.equal(result.code, 1)
  assert.equal(result.rows.get('credential').status, 'warn')
  assert.equal(result.rows.get('store').status, 'fail')
  assert.equal(result.rows.get('authentication').status, 'fail')
  assert.equal(ctx.server.requestCount, 0)
})

test('a pending merge intent is counted without retrying the merge', () => withTempDir(async (root) => {
  const before = await leaveIntent(root, fixedClock(T0))
  const result = await doctor({ root, env: { HOME: root } }, ['--offline', '--json'])
  assert.equal(result.rows.get('mergeIntents').status, 'warn')
  assert.equal(result.rows.get('mergeIntents').count, before.mergeIntents.length)
}))

test('sensitivity requires unique IDs and exact Chinese labels', async (t) => {
  const ctx = await context(t)
  const field = ctx.server.state.setup.customFields.find(({ name }) => name === 'sensitivity')
  const [low, high] = field.options
  ctx.doctorDiagnostics = { options: {}, boardErrors: Object.create(null) }
  const cases = [
    ['correct', [high, low], 'ok', 'ok'],
    ['swapped', [{ ...low, value: '高' }, { ...high, value: '低' }], 'fail', 'fail'],
    ['missing', [low], 'ok', 'fail'],
    ['duplicate', [low, low, high], 'fail', 'ok'],
    ['internal key', [{ ...low, value: 'low' }, high], 'fail', 'ok'],
    ['trailing space', [low, { ...high, value: '高 ' }], 'ok', 'fail'],
  ]
  for (const [label, options, lowStatus, highStatus] of cases) {
    field.options = options
    const { rows } = await doctor(ctx)
    assert.equal(rows.get('option.sensitivity.low').status, lowStatus, label)
    assert.equal(rows.get('option.sensitivity.high').status, highStatus, label)
    assert.equal(rows.get('option.resources.visual').status, 'ok', label)
    const { options: findings } = ctx.doctorDiagnostics
    assert.deepEqual(findings['option.sensitivity.low'], {
      match: label === 'duplicate' ? 'duplicate' : 'unique', nameMatches: lowStatus === 'ok',
    })
    assert.deepEqual(findings['option.sensitivity.high'], {
      match: label === 'missing' ? 'missing' : 'unique', nameMatches: highStatus === 'ok',
    })
  }
})

test('all independent drift findings survive earlier failures', async (t) => {
  const ctx = await context(t)
  const { setup, initiatives, documents, currentUser } = ctx.server.state
  setup.project = { ...setup.project, id: 99 }
  setup.columns[0].name = privateText
  setup.columns[1].stateType = 'started'
  setup.columns[2].projectId = 99
  setup.columns.pop()
  setup.issueTypes[0].name = 'other'
  setup.customFields[0].fieldType = 'url'
  setup.customFields[1].issueTypeId = 99
  setup.customFields[7].options[0].value = privateText
  setup.customFields[9].options.pop()
  initiatives[2].projects = []
  documents[9].projectId = 99
  currentUser.version = '0.0.0'
  const result = await doctor(ctx)
  assert.equal(result.code, 1)
  for (const name of ['project', 'column.draft', 'column.ready', 'column.inflight', 'column.archived',
    'issueType', 'field.branch', 'field.worktree', 'option.sensitivity.low', 'option.resources.visual',
    'initiative', 'document', 'version']) assert.equal(result.rows.get(name).status, 'fail', name)
  assert.equal(result.rows.get('column.finish').status, 'ok')
  assert.ok(ctx.server.requests.every((request) => request.method === 'GET'))
})

test('image evidence is parsed without executing the header or displaying file data', async (t) => {
  const ctx = await context(t)
  const file = join(ctx.root, 'images.txt')
  const lines = mapping.image.services.map(({ repository, tag, digest }) =>
    JSON.stringify([repository + ':' + tag]) + ' ' + JSON.stringify([repository + '@' + digest]))
  const args = ['--images', file, '--offline', '--json']
  writeFileSync(file, [imageHeader, ...lines].join('\n'))
  assert.equal((await doctor(ctx, args)).rows.get('image.api').status, 'ok')
  lines[0] = lines[0].replace(/sha256:[a-f0-9]+/u, 'sha256:' + '0'.repeat(64))
  writeFileSync(file, [imageHeader, ...lines.slice(0, -1)].join('\n'))
  const wrong = await doctor(ctx, args)
  assert.equal(wrong.rows.get('image.api').status, 'fail')
  assert.equal(wrong.rows.get('image.rustfs').status, 'fail')
  writeFileSync(file, privateText)
  assert.equal((await doctor(ctx, args)).rows.get('images').status, 'fail')
  assert.equal(ctx.server.requestCount, 0)
})

test('queued writes, expired leases and dirty snapshots are reported without repair', async (t) => {
  const ctx = await context(t)
  withStore(ctx.path, (db) => {
    db.exec("UPDATE leases SET expires_at='2020-01-01T00:00:00.000Z'")
    db.exec("INSERT INTO sync_state(task_id,field,issue_id,pending_value,updated_at) VALUES ('PT-1','column','1','ready',1)")
    db.exec("INSERT INTO sync_run VALUES (1,'session',1,'synthetic',1,2,1)")
  })
  const file = join(ctx.root, '.plan/PT.lock.json')
  writeFileSync(file, privateText)
  const before = readFileSync(ctx.path)
  const result = await doctor(ctx, ['--offline', '--json'])
  for (const name of ['syncQueue', 'syncRun', 'expiredLeases']) assert.equal(result.rows.get(name).status, 'warn')
  assert.equal(result.rows.get('changes').status, 'fail')
  assert.equal(result.rows.get('snapshot').status, 'fail')
  assert.equal(result.rows.get('index').status, 'skip')
  assert.deepEqual(readFileSync(ctx.path), before)
})
