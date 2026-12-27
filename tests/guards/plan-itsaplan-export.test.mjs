import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import {
  existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createFakeItsaPlan } from '../support/fake-itsaplan.mjs'
import { assertRequestUrl, createItsaPlanClient } from '../../tools/itsaplan/client.mjs'
import {
  evaluateDocumentApproval, runSnapshot, snapshotPath, writeSnapshotAtomicWith,
} from '../../tools/itsaplan/export.mjs'
import { parseSnapshotArgs } from '../../tools/plan/snapshot-args.mjs'
import { planTaskConflicts, issueToSnapshotTask } from '../../tools/itsaplan/task.mjs'
import { finishChecksum, snapshotChecksum, validateSnapshot } from '../../tools/plan/snapshot.mjs'
import { runCli } from '../../tools/plan/cli.mjs'

const MAPPING = JSON.parse(readFileSync(new URL('../../tools/itsaplan/mapping.json', import.meta.url), 'utf8'))
const APPROVER = MAPPING.approverUserId
const SENS = MAPPING.fields.sensitivity
const RES = MAPPING.fields.resources
const FAKE_KEY = 'fake-key-7f3a9c1e2d5b8a4f'
const T = (seconds) => `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`
const FIXED_CLOCK = () => new Date(T(30))
const STREAM = () => ({ text: '', write(chunk) { this.text += chunk } })

function block(overrides = {}) {
  return JSON.stringify({
    schemaVersion: 1,
    key: 'PT-1',
    brief: 'Test task brief',
    dimension: 'behavior',
    scope: ['src/'],
    outOfScope: [],
    acceptance: ['pnpm test'],
    ...overrides,
  }, null, 2)
}

function description(fence = block()) {
  return `# Human text\n\n\`\`\`plan-task\n${fence}\n\`\`\`\n\nTail\n`
}

function taskIssue(id, key, overrides = {}) {
  return {
    id,
    projectId: 2,
    sequenceNumber: id,
    identifier: `DSHC-${String(id)}`,
    title: `Task ${key}`,
    description: description(block({ key })),
    columnId: 6,
    typeId: MAPPING.issueTypeId,
    initiativeId: MAPPING.plans.PT.initiativeId,
    updatedAt: T(2),
    archived: false,
    fields: [
      { fieldId: SENS, name: 'sensitivity', fieldType: 'select', optionIds: [MAPPING.options.sensitivity.low] },
      { fieldId: RES, name: 'resources', fieldType: 'multiSelect', optionIds: [] },
    ],
    links: [],
    ...overrides,
  }
}

function feedFor(issue, approve = true) {
  const records = [{
    id: issue.id * 100, issueId: issue.id, kind: 'activity', action: 'created', createdAt: T(0),
    payload: { title: { value: issue.title }, description: { value: issue.description } },
  }, {
    id: issue.id * 100 + 1, issueId: issue.id, kind: 'activity', action: 'field', createdAt: T(1),
    payload: { subject: { id: SENS }, to: { id: MAPPING.options.sensitivity.low, value: '低' } },
  }]
  for (const [index, link] of (issue.links ?? []).entries()) {
    if (link.kind !== 'blocks' || link.direction !== 'inward') continue
    records.push({
      id: issue.id * 100 + 10 + index,
      issueId: issue.id,
      kind: 'activity',
      action: 'link_add',
      createdAt: T(1),
      payload: { subject: { value: 'blocked_by' }, to: { value: link.issue?.identifier ?? '', id: link.issue?.id } },
    })
  }
  if (approve) {
    records.push({
      id: issue.id * 100 + 2, issueId: issue.id, kind: 'comment', action: null,
      actorUserId: APPROVER, body: '批准', createdAt: T(2),
    })
  }
  return records
}

function documentComment(overrides = {}) {
  return {
    id: 'doc-comment-1',
    documentId: MAPPING.plans.PT.documentId,
    parentId: null,
    authorId: APPROVER,
    body: '批准',
    documentVersion: 3,
    createdAt: T(5),
    updatedAt: T(5),
    ...overrides,
  }
}

function boardState(issues, options = {}) {
  const activity = options.activity ?? issues.flatMap((issue) => feedFor(issue, options.approve !== false))
  return {
    issues,
    initiatives: {
      [MAPPING.plans.PT.initiativeId]: {
        id: MAPPING.plans.PT.initiativeId, title: options.title ?? 'Plan title',
        description: options.goal ?? '  Goal text  ', updatedAt: T(2),
      },
    },
    documents: {
      [MAPPING.plans.PT.documentId]: { id: MAPPING.plans.PT.documentId, title: 'PLAN', version: 3, updatedAt: T(2) },
    },
    documentComments: { [MAPPING.plans.PT.documentId]: options.comments ?? [documentComment()] },
    activity,
  }
}

async function world(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pt6b-export-'))
  const server = await createFakeItsaPlan(options)
  t.after(async () => {
    await server.close()
    rmSync(root, { recursive: true, force: true })
  })
  const env = {
    ITSAPLAN_URL: server.url,
    ITSAPLAN_API_KEY: FAKE_KEY,
    ...(options.env ?? {}),
  }
  async function run(args = ['snapshot', 'PT'], extra = {}) {
    const stdout = STREAM()
    const stderr = STREAM()
    const code = await runCli(args, {
      cwd: root,
      env: { ...env, ...(extra.env ?? {}) },
      clock: extra.clock ?? FIXED_CLOCK,
      stdout,
      stderr,
    })
    return { code, stdout: stdout.text, stderr: stderr.text }
  }
  return { root, server, env, run }
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code)
    return true
  })
}

test('client: validates URL and API key rules without echoing the key', async () => {
  const key = 'fake-url-test-key'
  for (const [url, message] of [
    ['http://example.com/', 'http'],
    ['http://user:pass@localhost:3010/', '用户名或密码'],
    ['ftp://localhost:3010/', 'http 或 https'],
    ['not a url', '不是有效'],
  ]) {
    assert.throws(
      () => createItsaPlanClient({ env: { ITSAPLAN_URL: url, ITSAPLAN_API_KEY: key } }),
      (error) => error.code === 'invalid_url' && error.message.includes(message),
    )
  }
  assert.throws(
    () => createItsaPlanClient({ env: { ITSAPLAN_URL: 'http://localhost:3010/' } }),
    (error) => error.code === 'missing_api_key' && error.message.includes('~/.config/dsh-cowork/itsaplan.env'),
  )
  let seen
  const fetchImpl = async (url, init) => {
    seen = { url: String(url), method: init.method, headers: init.headers, redirect: init.redirect }
    return new Response(JSON.stringify({ id: 2, title: 'Initiative' }), { status: 200 })
  }
  const defaultClient = createItsaPlanClient({ env: { ITSAPLAN_API_KEY: key }, fetchImpl })
  assert.equal((await defaultClient.getInitiative(2)).title, 'Initiative')
  assert.equal(seen.url, 'http://localhost:3010/initiatives/2')
  assert.equal(seen.headers['x-api-key'], key)
  assert.equal(seen.headers.authorization, undefined)
  assert.equal(seen.redirect, 'manual')
  assert.equal(seen.method, 'GET')
  const httpsClient = createItsaPlanClient({ env: { ITSAPLAN_URL: 'https://itsaplan.example/', ITSAPLAN_API_KEY: key }, fetchImpl })
  await httpsClient.getInitiative(2)
  assert.equal(seen.url, 'https://itsaplan.example/initiatives/2')
})
test('client: errors never contain the key for success, 4xx, 5xx, bad JSON, network and disconnect', async () => {
  const key = 'fake-secret-4d9e0a7b2c1f'
  const server = await createFakeItsaPlan({
    initiatives: { 2: { id: 2, title: 'ok' } },
  })
  try {
    const env = { ITSAPLAN_URL: server.url, ITSAPLAN_API_KEY: key }
    const make = () => createItsaPlanClient({ env, sleep: async () => {} })
    assert.equal((await make().getInitiative(2)).id, 2)
    for (const fault of [
      { status: 401 },
      { status: 500 },
      { status: 500 },
      { status: 500 },
      { badJson: true },
      { drop: true },
      { drop: true },
      { drop: true },
    ]) server.queueFault(fault)
    for (const [call, expected] of [
      [() => make().getInitiative(2), 'auth'],
      [() => make().getInitiative(2), 'server'],
      [() => make().getInitiative(2), 'bad_json'],
      [() => make().getInitiative(2), 'network'],
    ]) {
      await assert.rejects(call, (error) => {
        const serialized = `${String(error)} ${JSON.stringify(error)} ${error.message}`
        assert.equal(error.code, expected)
        assert.equal(serialized.includes(key), false)
        return true
      })
    }
    assert.equal(JSON.stringify(server.requests).includes(key), false)
    assert.ok(server.requests.every((item) => item.hasAuth === true))
    assert.equal('headers' in server.requests[0], false)
    // 401 consumed only one request; the 500 sequence exhausted three attempts.
    assert.equal(server.requests[1].path, '/initiatives/2')
  } finally {
    await server.close()
  }
  const missing = createItsaPlanClient({ env: { ITSAPLAN_URL: 'http://127.0.0.1:1', ITSAPLAN_API_KEY: key } })
  await assert.rejects(() => missing.getInitiative(2), (error) => {
    assert.equal(error.code, 'network')
    assert.equal(`${String(error)} ${JSON.stringify(error)}`.includes(key), false)
    return true
  })
})
test('client: retries GET only, honors bounded Retry-After, timeouts, redirects and response cap', async () => {
  const key = 'fake-retry-key-77aa'
  const server = await createFakeItsaPlan({
    initiatives: { 2: { id: 2, title: 'ok' } },
    documents: { 9: { id: 9, title: 'x'.repeat(500), version: 1 } },
  })
  try {
    const sleeps = []
    const env = { ITSAPLAN_URL: server.url, ITSAPLAN_API_KEY: key }
    const client = createItsaPlanClient({
      env,
      sleep: async (ms) => { sleeps.push(ms) },
      now: () => new Date(T(0)),
      maxResponseBytes: 32,
    })
    server.queueFault({ status: 429, retryAfter: '120' })
    assert.equal((await client.getInitiative(2)).id, 2)
    assert.deepEqual(sleeps, [30000])
    const later = new Date(Date.parse(T(0)) + 25 * 60 * 60 * 1000).toUTCString()
    server.queueFault({ status: 429, retryAfter: later })
    await client.getInitiative(2)
    assert.deepEqual(sleeps, [30000, 30000])
    server.queueFault({ status: 429, retryAfter: '2' })
    await client.getInitiative(2)
    assert.deepEqual(sleeps, [30000, 30000, 2000])
    const past = new Date(Date.parse(T(0)) - 25 * 60 * 60 * 1000).toUTCString()
    server.queueFault({ status: 429, retryAfter: past })
    await client.getInitiative(2)
    assert.equal(sleeps.at(-1), 0)
    const rateBefore = server.requestCount
    for (let index = 0; index < 3; index += 1) server.queueFault({ status: 429, retryAfter: '0' })
    await rejectsCode(client.getInitiative(2), 'rate_limit')
    assert.equal(server.requestCount - rateBefore, 3)
    assert.deepEqual(sleeps.slice(-2), [0, 0])
    const before = server.requestCount
    server.queueFault({ status: 400 })
    await rejectsCode(client.getInitiative(2), 'http')
    assert.equal(server.requestCount - before, 1)
    const retryBefore = server.requestCount
    server.queueFault({ status: 500 })
    server.queueFault({ status: 503 })
    assert.equal((await client.getInitiative(2)).id, 2)
    assert.equal(server.requestCount - retryBefore, 3)
    server.queueFault({ status: 500 })
    server.queueFault({ status: 500 })
    server.queueFault({ status: 500 })
    await rejectsCode(client.getInitiative(2), 'server')
    assert.equal(server.requestCount - retryBefore, 6)
    const dropBefore = server.requestCount
    server.queueFault({ drop: true })
    assert.equal((await client.getInitiative(2)).id, 2)
    assert.equal(server.requestCount - dropBefore, 2)
    const badBefore = server.requestCount
    server.queueFault({ badJson: true })
    await rejectsCode(client.getInitiative(2), 'bad_json')
    assert.equal(server.requestCount - badBefore, 1)
    await rejectsCode(client.getDocument(9), 'too_large')
  } finally {
    await server.close()
  }
  let timeoutCalls = 0
  const timeoutClient = createItsaPlanClient({
    env: { ITSAPLAN_URL: 'http://localhost:3010/', ITSAPLAN_API_KEY: key },
    timeoutMs: 1,
    fetchImpl: (url, init) => {
      timeoutCalls += 1
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  await rejectsCode(timeoutClient.getInitiative(2), 'timeout')
  assert.equal(timeoutCalls, 3)
  const target = await createFakeItsaPlan({ initiatives: { 2: { id: 2, title: 'should not receive' } } })
  const redirector = createServer((request, response) => {
    response.writeHead(302, { location: `${target.url}/initiatives/2` })
    response.end()
  })
  redirector.listen(0, '127.0.0.1')
  await once(redirector, 'listening')
  try {
    const address = redirector.address()
    const port = typeof address === 'object' && address !== null ? address.port : 0
    const redirectClient = createItsaPlanClient({
      env: { ITSAPLAN_URL: `http://127.0.0.1:${String(port)}/`, ITSAPLAN_API_KEY: key },
    })
    await rejectsCode(redirectClient.getInitiative(2), 'redirect')
    assert.equal(target.requests.length, 0)
  } finally {
    redirector.close()
    redirector.closeAllConnections?.()
    await once(redirector, 'close')
    await target.close()
  }
})
test('client: paginates issues and feed fully and rejects stuck cursors', async () => {
  const issues = [1, 2, 3].map((id) => taskIssue(id, `PT-${String(id)}`))
  const activity = issues.flatMap((issue) => feedFor(issue))
  const server = await createFakeItsaPlan({ issues, activity })
  try {
    const env = { ITSAPLAN_URL: server.url, ITSAPLAN_API_KEY: FAKE_KEY }
    const client = createItsaPlanClient({ env, issuePageSize: 1, feedPageSize: 1 })
    const listed = await client.listIssues('DSHC', {
      initiativeId: 2, includeArchived: true, sort: 'created', dir: 'asc',
    })
    assert.deepEqual(listed.map((item) => item.id), [1, 2, 3])
    const listRequests = server.requests.filter((item) => item.path === '/projects/DSHC/issues')
    assert.equal(listRequests.length, 4)
    assert.deepEqual(listRequests.map((item) => item.query.startingAfter), [undefined, '1', '2', '3'])
    const feed = await client.getIssueFeed(1)
    assert.deepEqual(feed.map((item) => item.id), [100, 101, 102])
    const feedRequests = server.requests.filter((item) => item.path === '/issues/1/feed')
    assert.equal(feedRequests.length, 3)
    assert.equal(feedRequests[0].query.order, 'asc')
    assert.equal(feedRequests[1].query.cursor === undefined, false)
    let changedMidPage = 0
    server.setAfterListPage(() => {
      if (changedMidPage > 0) return
      changedMidPage += 1
      server.state.issues[1].updatedAt = T(99)
    })
    const paged = await client.listIssues('DSHC', {
      initiativeId: 2, includeArchived: true, sort: 'created', dir: 'asc',
    })
    assert.deepEqual(paged.map((item) => item.id), [1, 2, 3])
    assert.equal(changedMidPage, 1)
  } finally {
    await server.close()
  }
  let issueCalls = 0
  const stuckIssues = createItsaPlanClient({
    env: { ITSAPLAN_URL: 'http://127.0.0.1:1/', ITSAPLAN_API_KEY: FAKE_KEY },
    issuePageSize: 1,
    fetchImpl: async () => {
      issueCalls += 1
      return new Response(JSON.stringify([{ id: 7 }]), { status: 200 })
    },
  })
  await rejectsCode(stuckIssues.listIssues('DSHC'), 'pagination_cursor')
  assert.equal(issueCalls, 2)
  let feedCalls = 0
  const stuckFeed = createItsaPlanClient({
    env: { ITSAPLAN_URL: 'http://127.0.0.1:1/', ITSAPLAN_API_KEY: FAKE_KEY },
    feedPageSize: 1,
    fetchImpl: async () => {
      feedCalls += 1
      return new Response(JSON.stringify({
        items: [],
        nextCursor: { ts: T(1), id: 5 },
      }), { status: 200 })
    },
  })
  await rejectsCode(stuckFeed.getIssueFeed(1), 'pagination_cursor')
  assert.equal(feedCalls, 2)
})
test('snapshot: preview, write, stable no-change, ordering and plan approval', async () => {
  const first = taskIssue(1, 'PT-1')
  const second = taskIssue(2, 'PT-2', {
    links: [{ kind: 'blocks', direction: 'inward', issue: { id: 1, identifier: 'DSHC-1', title: 'Task PT-1' } }],
  })
  const tenth = taskIssue(10, 'PT-10')
  const bug = { ...taskIssue(99, 'BUG-1'), typeId: 9, identifier: 'DSHC-99' }
  const { root, run, server } = await world(test, boardState(
    [tenth, second, first, bug],
    { title: 'Plan\nTitle\u0007', goal: '  Goal text  ' },
  ))
  const preview = await run(['snapshot', 'PT'])
  assert.equal(preview.code, 0, preview.stderr + preview.stdout)
  assert.equal(preview.stdout.includes('预览 .plan/PT.lock.json'), true)
  assert.equal(preview.stdout.includes(FAKE_KEY), false)
  assert.equal(existsSync(snapshotPath(root, 'PT')), false)
  const jsonPreview = await run(['snapshot', 'PT', '--json'])
  const payload = JSON.parse(jsonPreview.stdout)
  assert.equal(payload.ok, true)
  assert.equal(payload.changed, true)
  assert.equal(payload.written, false)
  assert.equal(payload.snapshot.title, 'Plan\nTitle\u0007')
  assert.equal(payload.snapshot.goal, 'Goal text')
  assert.deepEqual(payload.snapshot.tasks.map((task) => task.key), ['PT-1', 'PT-2', 'PT-10'])
  const pt2 = payload.snapshot.tasks.find((task) => task.key === 'PT-2')
  assert.deepEqual(pt2.dependsOn, ['PT-1'])
  assert.equal(payload.snapshot.approval.decision, 'approved')
  assert.equal(payload.snapshot.approval.by, APPROVER)
  assert.equal(payload.snapshot.tasks.every((task) => task.approval?.decision === 'approved'), true)
  assert.deepEqual(payload.snapshot.source, {
    kind: 'itsaplan', project: 'DSHC', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: T(30),
  })
  assert.equal(jsonPreview.stdout.includes(FAKE_KEY), false)
  const skipped = payload.issues.find((item) => item.code === 'non_task_skipped')
  assert.ok(skipped.message.includes('1'))
  assert.equal(server.requests.some((item) => item.method !== 'GET'), false)
  const write = await run(['snapshot', 'PT', '--write'])
  assert.equal(write.code, 0, write.stderr + write.stdout)
  assert.ok(existsSync(snapshotPath(root, 'PT')))
  const written = readFileSync(snapshotPath(root, 'PT'), 'utf8')
  assert.deepEqual(readdirSync(join(root, '.plan')), ['PT.lock.json'])
  const again = await run(['snapshot', 'PT', '--write'], { clock: () => new Date(T(50)) })
  assert.equal(again.code, 0, again.stderr + again.stdout)
  assert.ok(again.stdout.includes('无变化'))
  assert.equal(readFileSync(snapshotPath(root, 'PT'), 'utf8'), written)
  const againJsonResult = await run(['snapshot', 'PT', '--json'], { clock: () => new Date(T(59)) })
  assert.equal(againJsonResult.code, 0, againJsonResult.stderr + againJsonResult.stdout)
  const againJson = JSON.parse(againJsonResult.stdout)
  assert.equal(againJson.unchanged, true)
  assert.equal(againJson.changed, false)
  assert.equal(validateSnapshot(JSON.parse(written), { expectedKey: 'PT' }).ok, true)
})
test('snapshot: reports all block and key errors at once and never writes', async () => {
  const duplicateA = taskIssue(1, 'PT-1')
  const duplicateB = { ...taskIssue(2, 'PT-1'), identifier: 'DSHC-2' }
  const missing = taskIssue(3, 'PT-3', { description: '# no block here' })
  const badScope = taskIssue(4, 'PT-4', {
    description: description(block({ key: 'PT-4', scope: ['plan-*.test.mjs'] })),
  })
  const duplicateMember = taskIssue(5, 'PT-5', {
    description: description('{"schemaVersion":1,"schemaVersion":1}'),
  })
  const { root, run } = await world(test, boardState(
    [duplicateA, duplicateB, missing, badScope, duplicateMember],
  ))
  const result = await run(['snapshot', 'PT', '--write', '--json'])
  assert.equal(result.code, 1)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, false)
  const codes = payload.issues.map((item) => item.code)
  for (const expected of ['duplicate_task_key', 'missing_plan_task', 'invalid_scope', 'duplicate_member']) {
    assert.ok(codes.includes(expected), `${expected}: ${codes.join(',')}`)
  }
  assert.equal(existsSync(snapshotPath(root, 'PT')), false)
  assert.equal(existsSync(join(root, '.plan')), false)
})
test('snapshot: document approval rules, edit/version invalidation and tie by id', async () => {
  const base = { mapping: MAPPING, documentVersion: 3 }
  assert.equal(evaluateDocumentApproval([], base).status, 'none')
  assert.equal(evaluateDocumentApproval([documentComment()], base).approval.decision, 'approved')
  assert.equal(evaluateDocumentApproval([documentComment({ authorId: 'claudecode' })], base).status, 'none')
  assert.equal(evaluateDocumentApproval([documentComment({ body: ' 批准 ' })], base).status, 'approved')
  for (const body of ['不批准', '批准吗？', '> 批准', '同意', '']) {
    assert.equal(evaluateDocumentApproval([documentComment({ body })], base).status, 'none', body)
  }
  const edited = evaluateDocumentApproval([documentComment({ updatedAt: T(6) })], base)
  assert.equal(edited.approval, null)
  assert.equal(edited.status, 'invalid')
  assert.ok(edited.reason.includes('编辑'))
  const oldVersion = evaluateDocumentApproval([documentComment({ documentVersion: 2 })], base)
  assert.equal(oldVersion.approval, null)
  assert.ok(oldVersion.reason.includes('documentVersion'))
  const badDate = evaluateDocumentApproval([documentComment({ createdAt: 'not-a-date' })], base)
  assert.equal(badDate.approval, null)
  assert.ok(badDate.reason.includes('createdAt'))
  const reply = evaluateDocumentApproval([documentComment({ parentId: 'p1' })], base)
  assert.equal(reply.status, 'none')
  const fingerprint = evaluateDocumentApproval([documentComment({ body: '批准 abcdef123456' })], base)
  assert.equal(fingerprint.approval, null)
  assert.ok(fingerprint.reason.includes('指纹'))
  const plainAfterFingerprint = evaluateDocumentApproval([
    documentComment({ id: 'a', body: '批准 abcdef123456', createdAt: T(1), updatedAt: T(1) }),
    documentComment({ id: 'b', createdAt: T(2), updatedAt: T(2) }),
  ], base)
  assert.equal(plainAfterFingerprint.approval?.decision, 'approved')
  const withdrawn = evaluateDocumentApproval([
    documentComment({ id: '1', body: '批准', createdAt: T(1), updatedAt: T(1) }),
    documentComment({ id: '2', body: '撤回批准', createdAt: T(2), updatedAt: T(2) }),
  ], base)
  assert.equal(withdrawn.approval?.decision, 'rejected')
  const tie = evaluateDocumentApproval([
    documentComment({ id: 'b', body: '撤回批准', createdAt: T(3), updatedAt: T(3) }),
    documentComment({ id: 'a', body: '批准', createdAt: T(3), updatedAt: T(3) }),
  ], base)
  assert.equal(tie.approval?.decision, 'rejected')
  assert.equal(tie.approval?.at, T(3))
  const worldState = await world(test, boardState([taskIssue(1, 'PT-1')], {
    comments: [documentComment({ updatedAt: T(6) })],
  }))
  const result = await worldState.run(['snapshot', 'PT', '--json'])
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.snapshot.approval, null)
  assert.ok(payload.issues.some((item) => item.code === 'plan_approval' && item.message.includes('编辑')))
})
test('snapshot: task approval invalidated or unconfirmed becomes null with reasons and hints', async () => {
  const changed = taskIssue(1, 'PT-1', { title: 'Changed title' })
  const anonymous = taskIssue(2, 'PT-2')
  const activity = [
    ...feedFor({ ...changed, title: 'Task PT-1' }, true),
    { id: 103, issueId: 1, kind: 'activity', action: 'title', createdAt: T(3), payload: { from: { value: 'Task PT-1' }, to: { value: 'Changed title' } } },
  ]
  const { root, run } = await world(test, boardState([changed, anonymous], { activity }))
  // PT-1 has a title change after approval; PT-2 has no activity records at all.
  const result = await run(['snapshot', 'PT', '--json'])
  assert.equal(result.code, 0, result.stderr + result.stdout)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.snapshot.tasks.every((task) => task.approval === null), true)
  const codes = payload.issues.map((item) => item.code)
  assert.ok(codes.includes('task_approval_invalidated'))
  assert.ok(codes.includes('task_approval_unconfirmed'))
  assert.equal(payload.approvalProblems.length, 2)
  for (const problem of payload.approvalProblems) {
    assert.match(problem.hint, /^批准 [0-9a-f]{12}$/u)
  }
  const text = (await run(['snapshot', 'PT'])).stdout
  assert.ok(text.includes('可照抄：批准 ') || text.includes('批准 '))
  assert.equal(existsSync(snapshotPath(root, 'PT')), false)
})
test('snapshot: preserves Finish, rejects changed/missing finished task and handles archived tasks', async () => {
  const one = taskIssue(1, 'PT-1')
  const two = taskIssue(2, 'PT-2')
  const { root, run, server } = await world(test, boardState([one, two]))
  const initial = await run(['snapshot', 'PT', '--write'])
  assert.equal(initial.code, 0, initial.stderr + initial.stdout)
  const target = snapshotPath(root, 'PT')
  const base = JSON.parse(readFileSync(target, 'utf8'))
  const finish = { at: T(4), by: 'session', headSha: 'a'.repeat(40) }
  finish.checksum = finishChecksum('PT', 'PT-1', finish)
  base.tasks[0].finish = finish
  writeFileSync(target, `${JSON.stringify(base, null, 2)}\n`)
  const preserved = JSON.parse((await run(['snapshot', 'PT', '--json'])).stdout)
  assert.equal(preserved.snapshot.tasks[0].finish.headSha, finish.headSha)
  assert.equal(preserved.unchanged, true)
  server.state.issues[0].title = 'Edited after finish'
  const changed = await run(['snapshot', 'PT', '--write'])
  assert.equal(changed.code, 1)
  assert.ok(changed.stdout.includes('finished_task_changed'))
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), base)
  server.state.issues[0].title = 'Task PT-1'
  server.state.issues[0].archived = true
  const archivedFinished = await run(['snapshot', 'PT', '--json'])
  assert.equal(archivedFinished.code, 0, archivedFinished.stderr + archivedFinished.stdout)
  server.state.issues.push(taskIssue(3, 'PT-3', { archived: true }))
  const archivedNoFinish = await run(['snapshot', 'PT'])
  assert.equal(archivedNoFinish.code, 1)
  assert.ok(archivedNoFinish.stdout.includes('archived_task'))
  server.state.issues.splice(0, server.state.issues.length, two)
  const missing = await run(['snapshot', 'PT'])
  assert.equal(missing.code, 1)
  assert.ok(missing.stdout.includes('finished_task_missing'))
  assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), base)
})
test('snapshot: finished task preserves approval and Finish without re-evaluation', async () => {
  const issue = taskIssue(1, 'PT-1')
  const { root, run, server } = await world(test, boardState([issue]))
  assert.equal((await run(['snapshot', 'PT', '--write'])).code, 0)
  const target = snapshotPath(root, 'PT')
  const base = JSON.parse(readFileSync(target, 'utf8'))
  const finish = { at: T(4), by: 'session', headSha: 'b'.repeat(40) }
  finish.checksum = finishChecksum('PT', 'PT-1', finish)
  base.tasks[0].finish = finish
  base.tasks[0].approval = { decision: 'approved', by: 'existing-approver', at: T(3), note: 'kept' }
  base.checksum = snapshotChecksum(base)
  writeFileSync(target, `${JSON.stringify(base, null, 2)}\n`)
  const changedDescription = description(block()).replace('Human text', 'Edited human text')
  server.state.issues[0].description = changedDescription
  server.state.activity.push({
    id: 999, issueId: 1, kind: 'activity', action: 'description', createdAt: T(3),
    payload: { from: { value: issue.description }, to: { value: changedDescription } },
  })
  const result = await run(['snapshot', 'PT', '--json'])
  assert.equal(result.code, 0, result.stderr + result.stdout)
  const payload = JSON.parse(result.stdout)
  assert.deepEqual(payload.snapshot.tasks[0].approval, base.tasks[0].approval)
  assert.deepEqual(payload.snapshot.tasks[0].finish, finish)
  assert.deepEqual(payload.approvalProblems, [])
  assert.equal(payload.issues.some((item) => String(item.code).startsWith('task_approval_')), false)
  assert.equal(payload.unchanged, true)
  const preview = await run(['snapshot', 'PT'])
  assert.equal(preview.code, 0, preview.stderr + preview.stdout)
  assert.equal(preview.stdout.includes('重新批准'), false)
})
test('snapshot: rejects task detail initiative mismatch or missing', async () => {
  const other = taskIssue(1, 'PT-1', { initiative: { id: 999, title: 'Other', status: 'active' } })
  const missing = taskIssue(2, 'PT-2', { initiative: null })
  const { root, run } = await world(test, boardState([other, missing]))
  const result = await run(['snapshot', 'PT', '--write', '--json'])
  assert.equal(result.code, 1)
  const payload = JSON.parse(result.stdout)
  const errors = payload.issues.filter((item) => item.code === 'task_initiative_mismatch')
  assert.equal(errors.length, 2)
  assert.ok(errors.some((item) => item.message.includes('DSHC-1')))
  assert.ok(errors.some((item) => item.message.includes('DSHC-2')))
  assert.equal(existsSync(snapshotPath(root, 'PT')), false)
})
test('snapshot: retries once when the board changes mid-read and fails if it keeps changing', async () => {
  const issue = taskIssue(1, 'PT-1')
  const { root, run, server } = await world(test, boardState([issue]))
  let hooked = false
  server.setAfterListPage(() => {
    if (hooked) return
    hooked = true
    server.state.documents[9].version = 4
    server.state.documents[9].updatedAt = T(9)
    server.state.issues[0].updatedAt = T(9)
    server.state.initiatives[2].description = 'Changed goal'
  })
  const result = await run(['snapshot', 'PT', '--json'])
  assert.equal(result.code, 0, result.stderr + result.stdout)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.snapshot.source.documentVersion, 4)
  assert.equal(payload.snapshot.goal, 'Changed goal')
  assert.equal(hooked, true)
  server.setAfterListPage(() => {
    server.state.documents[9].version += 1
    server.state.documents[9].updatedAt = T(19)
  })
  const unstable = await run(['snapshot', 'PT', '--write'])
  assert.equal(unstable.code, 1)
  assert.ok(unstable.stderr.includes('读取期间看板发生变化'))
  assert.equal(existsSync(snapshotPath(root, 'PT')), false)
})
test('snapshot: rejects missing mapping, missing key, auth/server failures and empty goal', async () => {
  const { root, run, server } = await world(test, boardState([taskIssue(1, 'PT-1')]))
  const unknown = await run(['snapshot', 'ZZ'])
  assert.equal(unknown.code, 2)
  assert.ok(unknown.stderr.includes('不在 mapping.json'))
  const missingKey = await run(['snapshot', 'PT'], { env: { ITSAPLAN_API_KEY: '' } })
  assert.equal(missingKey.code, 2)
  assert.ok(missingKey.stderr.includes('~/.config/dsh-cowork/itsaplan.env'))
  assert.equal(server.requests.length, 0)
  for (const fault of [{ status: 401 }, { status: 500 }, { status: 500 }, { status: 500 }, { badJson: true }]) {
    server.queueFault(fault)
  }
  const unauthorized = await run(['snapshot', 'PT'])
  assert.equal(unauthorized.code, 2)
  assert.equal((unauthorized.stderr + unauthorized.stdout).includes(FAKE_KEY), false)
  const serverDown = await run(['snapshot', 'PT'])
  assert.equal(serverDown.code, 2)
  assert.equal((serverDown.stderr + serverDown.stdout).includes(FAKE_KEY), false)
  await server.close()
  const network = await run(['snapshot', 'PT'])
  assert.equal(network.code, 2)
  assert.equal((network.stderr + network.stdout).includes(FAKE_KEY), false)
  const empty = await world(test, boardState([taskIssue(1, 'PT-1')], { goal: '  \n ' }))
  const emptyGoal = await empty.run(['snapshot', 'PT', '--write'])
  assert.equal(emptyGoal.code, 1)
  assert.ok(emptyGoal.stdout.includes('empty_goal'))
  assert.equal(existsSync(snapshotPath(empty.root, 'PT')), false)
})

test('snapshot: refuses symlink target and atomic write survives a killed process', async () => {
  const issue = taskIssue(1, 'PT-1')
  const { root, run } = await world(test, boardState([issue]))
  mkdirSync(join(root, '.plan'), { recursive: true })
  const outside = join(root, 'outside.json')
  writeFileSync(outside, 'old')
  symlinkSync(outside, snapshotPath(root, 'PT'))
  const result = await run(['snapshot', 'PT', '--write'])
  assert.equal(result.code, 2)
  assert.ok(result.stderr.includes('符号链接'))
  assert.equal(readFileSync(outside, 'utf8'), 'old')
  const killRoot = mkdtempSync(join(tmpdir(), 'pt6b-kill-'))
  try {
    const target = join(killRoot, '.plan', 'PT.lock.json')
    mkdirSync(join(killRoot, '.plan'), { recursive: true })
    writeFileSync(target, 'previous-content')
    const moduleUrl = new URL('../../tools/itsaplan/export.mjs', import.meta.url).href
    const script = `
      import { writeSync } from 'node:fs'
      import { writeSnapshotAtomicWith } from ${JSON.stringify(moduleUrl)}
      writeSnapshotAtomicWith(${JSON.stringify(target)}, 'new-content-that-is-long', {
        write(fd, text) {
          writeSync(fd, text.slice(0, 7))
          process.kill(process.pid, 'SIGKILL')
        },
      })
    `
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
    assert.equal(child.signal, 'SIGKILL')
    assert.equal(readFileSync(target, 'utf8'), 'previous-content')
    assert.equal(readdirSync(join(killRoot, '.plan')).some((name) => name.endsWith('.tmp')), true)
  } finally {
    rmSync(killRoot, { recursive: true, force: true })
  }
})

test('snapshot: argument parser, duplicate issue id conflicts and task approval cannot be cleared', async () => {
  assert.deepEqual(parseSnapshotArgs(['PT', '--write', '--json']), {
    command: 'snapshot', key: 'PT', write: true, json: true,
  })
  assert.throws(() => parseSnapshotArgs([]), /需要一个 KEY/u)
  assert.throws(() => parseSnapshotArgs(['PT', '--bogus']), /未知选项/u)
  assert.throws(() => parseSnapshotArgs(['PT', '--api-key', 'fake']), /未知选项/u)
  assert.throws(() => parseSnapshotArgs(['bad-key!']), /KEY 格式无效/u)
  const conflicts = planTaskConflicts([
    { key: 'PT-1', issueId: 7 },
    { key: 'PT-2', issueId: '7' },
  ])
  assert.equal(conflicts[0].code, 'duplicate_plan_issue')
  const issue = taskIssue(7, 'PT-1')
  const conversion = issueToSnapshotTask(issue, {
    mapping: MAPPING,
    planTasks: [{ key: 'PT-1', issueId: 7 }, { key: 'PT-2', issueId: '7' }],
  })
  assert.equal(conversion.ok, false)
  assert.ok(conversion.issues.some((item) => item.code === 'duplicate_plan_issue'))
})


test('client: URL guards block path escapes and assertRequestUrl rejects foreign origins', async (t) => {
  let localHits = 0
  let foreignHits = 0
  const start = async (onHit) => {
    const server = createServer((req, res) => {
      onHit()
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ id: 2, title: 'ok' }))
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    return server.address().port
  }
  const localPort = await start(() => { localHits += 1 })
  const foreignPort = await start(() => { foreignHits += 1 })
  const key = 'fake-url-guard-key'
  const escapes = [
    `//127.0.0.1:${foreignPort}`,
    `/\\127.0.0.1:${foreignPort}`,
    `/..//127.0.0.1:${foreignPort}`,
    `/%2f%2f127.0.0.1:${foreignPort}`,
    `/%5c%5c127.0.0.1:${foreignPort}`,
    '?x=1',
    '#frag',
  ]
  for (const path of escapes) {
    const bad = `http://127.0.0.1:${localPort}${path === '?x=1' || path === '#frag' ? `/${path}` : path}`
    assert.throws(
      () => createItsaPlanClient({ env: { ITSAPLAN_URL: bad, ITSAPLAN_API_KEY: key } }),
      (error) => error.code === 'invalid_url',
    )
  }
  assert.equal(localHits, 0)
  assert.equal(foreignHits, 0)
  const atBase = `http://127.0.0.1:${localPort}/@127.0.0.1:${foreignPort}/`
  const client = createItsaPlanClient({ env: { ITSAPLAN_URL: atBase, ITSAPLAN_API_KEY: key } })
  assert.equal((await client.getInitiative(2)).id, 2)
  assert.equal(localHits, 1)
  assert.equal(foreignHits, 0)
  const base = new URL(`http://127.0.0.1:${localPort}/base/`)
  assert.equal(
    assertRequestUrl(base, new URL(`http://127.0.0.1:${localPort}/base/initiatives/2`)).pathname,
    '/base/initiatives/2',
  )
  for (const bad of [
    new URL(`http://127.0.0.1:${foreignPort}/base/initiatives/2`),
    new URL(`http://127.0.0.1:${localPort}/other/initiatives/2`),
    new URL(`http://127.0.0.1:${localPort}/base/`),
  ]) {
    assert.throws(
      () => assertRequestUrl(base, bad),
      (error) => error.code === 'invalid_request_url',
    )
  }
  assert.equal(localHits, 1)
  assert.equal(foreignHits, 0)
})

test('client: feed cursor validates time and id and compares microseconds', async () => {
  const env = { ITSAPLAN_URL: 'http://127.0.0.1:1/', ITSAPLAN_API_KEY: 'fake-feed-key' }
  const run = async (pages) => {
    let calls = 0
    const fetchImpl = async () => {
      calls += 1
      return new Response(JSON.stringify(pages.shift()), { status: 200 })
    }
    const client = createItsaPlanClient({ env, fetchImpl, feedPageSize: 1 })
    return { calls: () => calls, result: await client.getIssueFeed(1) }
  }
  for (const cursor of [
    { ts: 'not-a-time', id: 5 },
    { ts: '2026-12-27 02:46:45.546194+00', id: '5' },
    { ts: '2026-12-27 02:46:45.000000+00', id: 5.5 },
  ]) {
    let calls = 0
    const client = createItsaPlanClient({
      env,
      feedPageSize: 1,
      fetchImpl: async () => {
        calls += 1
        return new Response(JSON.stringify({ items: [], nextCursor: cursor }), { status: 200 })
      },
    })
    await rejectsCode(client.getIssueFeed(1), 'protocol')
    assert.equal(calls, 1)
  }
  for (const [first, second] of [
    [
      { ts: '2026-12-27 02:46:45.546194+00', id: 10 },
      { ts: '2026-12-27 02:46:45.546193+00', id: 11 },
    ],
    [
      { ts: '2026-12-27 02:46:45.000000+00', id: 10 },
      { ts: '2026-12-27 02:46:45.0000000+00', id: 10 },
    ],
  ]) {
    let calls = 0
    const pages = [
      { items: [], nextCursor: first },
      { items: [], nextCursor: second },
    ]
    const client = createItsaPlanClient({
      env,
      feedPageSize: 1,
      fetchImpl: async () => {
        calls += 1
        return new Response(JSON.stringify(pages.shift()), { status: 200 })
      },
    })
    await rejectsCode(client.getIssueFeed(1), 'pagination_cursor')
    assert.equal(calls, 2)
  }
  const result = await run([
    { items: [], nextCursor: { ts: '2026-12-27 02:46:45.546193+00', id: 10 } },
    { items: [{ id: 1, kind: 'comment', body: 'x' }], nextCursor: null },
  ])
  assert.equal(result.calls(), 2)
  assert.equal(result.result.length, 1)
})

test('snapshot: both full reads rerun on every between-read board change', async (t) => {
  const initiativePath = `/initiatives/${MAPPING.plans.PT.initiativeId}`
  const documentId = MAPPING.plans.PT.documentId
  const scenarios = [
    {
      name: 'document withdrawal',
      state: () => boardState([taskIssue(1, 'PT-1')]),
      mutate: (server) => {
        server.state.documentComments[documentId].push(documentComment({
          id: 'doc-withdraw', body: '撤回批准', createdAt: T(8), updatedAt: T(8),
        }))
      },
      verify: (snap) => assert.notEqual(snap.approval?.decision, 'approved'),
    },
    {
      name: 'comment deletion',
      state: () => boardState([taskIssue(1, 'PT-1')], { comments: [documentComment()] }),
      mutate: (server) => { server.state.documentComments[documentId] = [] },
      verify: (snap) => assert.equal(snap.approval, null),
    },
    {
      name: 'issue withdrawal',
      state: () => boardState([taskIssue(1, 'PT-1')]),
      mutate: (server) => {
        server.state.activity.push({
          id: 99999, issueId: 1, kind: 'comment', action: null, actorUserId: APPROVER,
          body: '撤回批准', createdAt: T(9), updatedAt: T(9),
        })
      },
      verify: (snap) => assert.notEqual(snap.tasks[0].approval?.decision, 'approved'),
    },
    {
      name: 'description edit without updatedAt change',
      state: () => boardState([taskIssue(1, 'PT-1')]),
      mutate: (server) => {
        server.state.issues[0].description = description(block({ brief: 'Changed brief' }))
      },
      verify: (snap) => assert.equal(snap.tasks[0].brief, 'Changed brief'),
    },
    {
      name: 'link removal without updatedAt change',
      state: () => boardState([
        taskIssue(1, 'PT-1', {
          links: [{ kind: 'blocks', direction: 'inward', issue: { id: 2, identifier: 'DSHC-2' } }],
        }),
        taskIssue(2, 'PT-2'),
      ]),
      mutate: (server) => { server.state.issues[0].links = [] },
      verify: (snap) => assert.deepEqual(snap.tasks.find((task) => task.key === 'PT-1').dependsOn, []),
    },
    {
      name: 'new Task added',
      state: () => boardState([taskIssue(1, 'PT-1')]),
      mutate: (server) => {
        const added = taskIssue(2, 'PT-2')
        server.state.issues.push(added)
        server.state.activity.push(...feedFor(added, true))
      },
      verify: (snap) => assert.deepEqual(snap.tasks.map((task) => task.key), ['PT-1', 'PT-2']),
    },
  ]
  for (const scenario of scenarios) {
    const w = await world(t, scenario.state())
    let initiativeReads = 0
    w.server.setAfterRoute((api, pathname) => {
      if (pathname !== initiativePath) return
      initiativeReads += 1
      if (initiativeReads === 2) scenario.mutate(api)
    })
    const result = await w.run(['snapshot', 'PT', '--write'])
    assert.equal(result.code, 0, `${scenario.name}: ${result.stderr}`)
    scenario.verify(JSON.parse(readFileSync(snapshotPath(w.root, 'PT'), 'utf8')))
    assert.equal(
      w.server.requests.filter((request) => request.path === initiativePath).length,
      4,
      `${scenario.name}: should rerun one full read pair`,
    )
  }
})

test('snapshot: refuses to overwrite local snapshot changes during a network read', async (t) => {
  const initial = await world(t, boardState([taskIssue(1, 'PT-1')]))
  assert.equal((await initial.run(['snapshot', 'PT', '--write'])).code, 0)
  const target = snapshotPath(initial.root, 'PT')
  const valid = readFileSync(target, 'utf8')
  initial.server.state.initiatives[MAPPING.plans.PT.initiativeId].title = 'Changed title'
  initial.server.setAfterRoute(() => { writeFileSync(target, `${valid} `) })
  const changed = await initial.run(['snapshot', 'PT', '--write'])
  assert.equal(changed.code, 1)
  assert.match(changed.stderr, /重跑/u)
  assert.equal(readFileSync(target, 'utf8'), `${valid} `)

  const appeared = await world(t, boardState([taskIssue(1, 'PT-1')]))
  const appearedTarget = snapshotPath(appeared.root, 'PT')
  appeared.server.setAfterRoute(() => {
    mkdirSync(join(appeared.root, '.plan'), { recursive: true })
    writeFileSync(appearedTarget, 'appeared')
  })
  const created = await appeared.run(['snapshot', 'PT', '--write'])
  assert.equal(created.code, 1)
  assert.match(created.stderr, /重跑/u)
  assert.equal(readFileSync(appearedTarget, 'utf8'), 'appeared')

  const symlinked = await world(t, boardState([taskIssue(1, 'PT-1')]))
  const linkTarget = snapshotPath(symlinked.root, 'PT')
  const outside = join(symlinked.root, 'outside-file')
  let hooked = false
  symlinked.server.setAfterRoute(() => {
    if (hooked) return
    hooked = true
    writeFileSync(outside, 'keep')
    mkdirSync(join(symlinked.root, '.plan'), { recursive: true })
    symlinkSync(outside, linkTarget)
  })
  const rejected = await symlinked.run(['snapshot', 'PT', '--write'])
  assert.equal(rejected.code, 1)
  assert.equal(lstatSync(linkTarget).isSymbolicLink(), true)
  assert.equal(readFileSync(outside, 'utf8'), 'keep')
})

test('snapshot: atomic writer loops short writes, verifies bytes and cleans temp files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pt6b-atomic-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const target = join(root, '.plan', 'PT.lock.json')
  let writeCalls = 0
  writeSnapshotAtomicWith(target, 'hello world', {
    write(fd, bytes) {
      writeCalls += 1
      const count = Math.min(4, bytes.length)
      writeSync(fd, bytes.subarray(0, count))
      return count
    },
  })
  assert.equal(readFileSync(target, 'utf8'), 'hello world')
  assert.ok(writeCalls >= 3)
  const temps = () => readdirSync(join(root, '.plan')).filter((name) => name.endsWith('.tmp'))
  assert.deepEqual(temps(), [])
  assert.throws(
    () => writeSnapshotAtomicWith(target, 'new content', { write() { return 0 } }),
    /没有写出全部字节/u,
  )
  assert.equal(readFileSync(target, 'utf8'), 'hello world')
  assert.deepEqual(temps(), [])
  assert.throws(
    () => writeSnapshotAtomicWith(target, 'new content', {
      write(fd, bytes) {
        writeSync(fd, Buffer.alloc(bytes.length, 0x78))
        return bytes.length
      },
    }),
    /不一致/u,
  )
  assert.equal(readFileSync(target, 'utf8'), 'hello world')
  assert.deepEqual(temps(), [])
})

test('snapshot: directory fsync failure after rename warns but keeps the write and exits 0', async (t) => {
  const { root, env } = await world(t, boardState([taskIssue(1, 'PT-1')]))
  const stdout = STREAM()
  const stderr = STREAM()
  const code = await runSnapshot(root, parseSnapshotArgs(['PT', '--write', '--json']), {
    env,
    clock: FIXED_CLOCK,
    stdout,
    stderr,
    atomicOps: { fsyncDirectory() { throw new Error('fsync denied') } },
  })
  assert.equal(code, 0, stderr.text + stdout.text)
  const payload = JSON.parse(stdout.text)
  assert.equal(payload.written, true)
  const warning = payload.issues.find((item) => item.code === 'write_unconfirmed')
  assert.ok(warning)
  assert.equal(warning.severity, 'warning')
  assert.match(warning.message, /已写入，但未确认落盘/u)
  assert.match(warning.message, /fsync denied/u)
  assert.ok(JSON.parse(readFileSync(snapshotPath(root, 'PT'), 'utf8')).tasks.length === 1)
})

test('snapshot: directory fsync ignores only unsupported codes and warns on permission errors', async (t) => {
  const permission = await world(t, boardState([taskIssue(1, 'PT-1')]))
  const permissionOut = STREAM()
  const denied = new Error('permission denied')
  denied.code = 'EACCES'
  const permissionCode = await runSnapshot(permission.root, parseSnapshotArgs(['PT', '--write', '--json']), {
    env: permission.env,
    clock: FIXED_CLOCK,
    stdout: permissionOut,
    stderr: STREAM(),
    atomicOps: { fsyncDirectory() { throw denied } },
  })
  assert.equal(permissionCode, 0)
  const permissionPayload = JSON.parse(permissionOut.text)
  assert.ok(permissionPayload.issues.some((item) => item.code === 'write_unconfirmed'))
  const unsupported = await world(t, boardState([taskIssue(1, 'PT-1')]))
  const unsupportedOut = STREAM()
  const unsupportedCode = await runSnapshot(unsupported.root, parseSnapshotArgs(['PT', '--write', '--json']), {
    env: unsupported.env,
    clock: FIXED_CLOCK,
    stdout: unsupportedOut,
    stderr: STREAM(),
    atomicOps: {
      fsyncDirectory() {
        const error = new Error('not supported')
        error.code = 'EINVAL'
        throw error
      },
    },
  })
  assert.equal(unsupportedCode, 0)
  assert.equal(JSON.parse(unsupportedOut.text).issues.some((item) => item.code === 'write_unconfirmed'), false)
})

test('snapshot: default directory fsync surfaces low-level permission errors as a warning', async (t) => {
  const { root, env } = await world(t, boardState([taskIssue(1, 'PT-1')]))
  const stdout = STREAM()
  const directory = dirname(snapshotPath(root, 'PT'))
  let directoryFd = null
  const code = await runSnapshot(root, parseSnapshotArgs(['PT', '--write', '--json']), {
    env,
    clock: FIXED_CLOCK,
    stdout,
    stderr: STREAM(),
    atomicOps: {
      open(path, flags, mode) {
        const fd = openSync(path, flags, mode)
        if (path === directory) directoryFd = fd
        return fd
      },
      fsync(fd) {
        if (fd === directoryFd) {
          const error = new Error('directory fsync denied')
          error.code = 'EACCES'
          throw error
        }
        return fsyncSync(fd)
      },
    },
  })
  assert.equal(code, 0, stdout.text)
  const payload = JSON.parse(stdout.text)
  assert.equal(payload.written, true)
  const warning = payload.issues.find((item) => item.code === 'write_unconfirmed')
  assert.ok(warning)
  assert.match(warning.message, /已写入，但未确认落盘/u)
  assert.match(warning.message, /directory fsync denied/u)
})

test('snapshot: comment and activity page order changes do not trigger a board change', async (t) => {
  const { root, run, server } = await world(t, boardState([taskIssue(1, 'PT-1')], {
    comments: [
      documentComment({ id: 'a', createdAt: T(5), updatedAt: T(5) }),
      documentComment({ id: 'b', createdAt: T(6), updatedAt: T(6), body: '撤回批准' }),
    ],
  }))
  const initial = await run(['snapshot', 'PT', '--write'])
  assert.equal(initial.code, 0, initial.stderr + initial.stdout)
  const before = readFileSync(snapshotPath(root, 'PT'), 'utf8')
  server.state.documentComments[MAPPING.plans.PT.documentId].reverse()
  server.state.activity.reverse()
  server.setAfterRoute((_, pathname) => {
    if (pathname === `/documents/${String(MAPPING.plans.PT.documentId)}/comments`) {
      server.state.documentComments[MAPPING.plans.PT.documentId].reverse()
    }
  })
  const preview = await run(['snapshot', 'PT', '--json'])
  assert.equal(preview.code, 0, preview.stderr + preview.stdout)
  const payload = JSON.parse(preview.stdout)
  assert.equal(payload.unchanged, true)
  assert.equal(payload.written, false)
  assert.equal(readFileSync(snapshotPath(root, 'PT'), 'utf8'), before)
})
