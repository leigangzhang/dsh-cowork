import '../support/ts-hook.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { canonicalJson, finishChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { openStore, STORE_SCHEMA_VERSION } from '../../tools/plan/store.mjs'
import {
  T0, fixedClock, snapshotTask, snapshotWith as buildSnapshot, writeSnapshot, runtimeDb, withTempDir,
  jsonOf, assertStatus, assertRejected, readOnlyState, leaseStateOf as v2StateOf, coreState, downgradeStore,
  legacyAssignments, spawnNode, waitForText, waitForExit, cleanupChildren,
} from './plan-merge-fixture.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const HEAD1 = 'a'.repeat(40)
const HEAD2 = 'c'.repeat(40)
const BASE = 'b'.repeat(40)
function snapshotWith(tasks, overrides = {}) {
  return buildSnapshot(tasks, { title: 'Plan workflow', goal: 'Workflow writes', ...overrides })
}
function finishOf(taskKey, fields) {
  return { ...fields, checksum: finishChecksum('PT', taskKey, fields) }
}
const snapshotFile = (directory) => join(directory, '.plan', 'PT.lock.json')
async function runCli(directory, args, clock) {
  let stdout = ''
  let stderr = ''
  const status = await runPlanCli(args, {
    cwd: directory,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
    resolveCheckoutRoot: (root) => root,
    clock,
  })
  return { status, stdout, stderr }
}
function stateOf(dbPath) {
  return readOnlyState(dbPath, (db) => ({
    ...coreState(db),
    leases: db.prepare('SELECT * FROM leases ORDER BY lease_key').all(),
    commandLog: db.prepare('SELECT * FROM command_log ORDER BY idempotency_key').all(),
    submissions: db.prepare('SELECT * FROM submissions ORDER BY task_id, seq').all(),
    reviews: db.prepare('SELECT * FROM reviews ORDER BY task_id, seq').all(),
  }))
}
function tamper(dbPath, sql) {
  const raw = new Database(dbPath)
  try {
    raw.exec(sql)
  } finally {
    raw.close()
  }
}
async function cli(directory, args, clock) {
  return await runCli(directory, args, clock.clock)
}
function dispatchArgs(taskId, session, extra = []) {
  return ['dispatch', 'PT', '--task', taskId, '--session', session, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
}
function doneArgs(taskId, session, generation, head, base, extra = []) {
  return ['done', 'PT', '--task', taskId, '--session', session, '--generation', String(generation), '--head', head, '--base', base, ...extra, '--json']
}
function reviewArgs(taskId, head, base, verdict, reviewer, extra = []) {
  return [
    'review', 'PT', '--task', taskId, '--head', head, '--base', base, '--verdict', verdict,
    '--model', 'gpt-test', '--reviewer-session', reviewer, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json',
  ]
}
async function acquirePlan(directory, clock, ttl = null) {
  const args = ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S1', ...(ttl === null ? [] : ['--ttl-minutes', String(ttl)]), '--json']
  return assertStatus(await cli(directory, args, clock), 0)
}
async function indexOk(directory, clock) {
  const result = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 0)
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, key: 'PT', issues: [] })
}
async function setupSubmitted(directory, clock) {
  writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
  await acquirePlan(directory, clock)
  assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
  assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
}
test('dispatch validates branch before granting a lease and persists it on v8', () => withTempDir(async (dir) => {
  const clock = fixedClock(T0)
  const branch = 'task/PT-1-work'
  const run = (...args) => cli(dir, dispatchArgs('PT-1', 'W1', args), clock)
  writeSnapshot(dir, snapshotWith(['PT-1', 'PT-2'].map(key => snapshotTask(key))))
  await acquirePlan(dir, clock)
  const before = stateOf(runtimeDb(dir))
  for (const value of ['main', 'plan/PT-work', 'task/XX-1-x', 'task/PT-2-x', 'task/PT-3-x',
    'task/PT-01-x', 'task/PT-1-a..b', 'task/PT-1-a.lock', 'task/PT-1-a.', ' ']) {
    assertRejected(await run('--branch', value), 'invalid_branch')
  }
  assertStatus(await run('--branch='), 2)
  assertStatus(await run('--branch', branch, '--branch=' + branch), 2)
  assertStatus(await cli(dir, [...doneArgs('PT-1', 'W1', 1, HEAD1, BASE), '--branch', branch], clock), 2)
  assert.deepEqual(stateOf(runtimeDb(dir)), before)
  const first = assertStatus(await run('--key', 'old', '--branch=' + branch, '--ttl-minutes', '5'), 0)
  const state = stateOf(runtimeDb(dir))
  assert.equal(state.assignments[0].branch, branch)
  const payload = JSON.parse(state.events.find(row => row.type === 'assignment.dispatched').payload)
  assert.deepEqual([payload.branch, payload.topicId, payload.sessionId], [branch, 'PT-1', 'W1'])
  const retry = (...args) => run('--key', 'old', '--ttl-minutes', '5', ...args)
  assert.deepEqual(jsonOf(assertStatus(await retry('--branch', branch), 0)), jsonOf(first))
  assertRejected(await retry('--branch', branch + '2'), 'idempotency_conflict')
  assertRejected(await retry(), 'idempotency_conflict')
  assert.deepEqual(stateOf(runtimeDb(dir)), state)
  clock.advance(6)
  assertStatus(await cli(dir, dispatchArgs('PT-1', 'W2'), clock), 0)
  assert.deepEqual(stateOf(runtimeDb(dir)).assignments.map(row => row.branch), [branch, null])
  await indexOk(dir, clock)
}))
test('dispatch rejects ambiguous branch numbers', () => withTempDir(async (dir) => {
  const clock = fixedClock(T0)
  writeSnapshot(dir, snapshotWith([snapshotTask('PT1'), snapshotTask('PT-1')]))
  await acquirePlan(dir, clock)
  const args = dispatchArgs('PT1', 'W1', ['--branch', 'task/PT-1-work'])
  assertRejected(await cli(dir, args, clock), 'invalid_branch')
}))
test('dispatch, done, review lifecycle updates state, show, and replays idempotently', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    const dispatched = assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--key', 'd1']), clock), 0)
    const dispatchJson = jsonOf(dispatched)
    assert.equal(dispatchJson.command, 'dispatch')
    assert.equal(dispatchJson.taskId, 'T1')
    assert.equal(dispatchJson.assignmentId, 'T1#1')
    assert.equal(dispatchJson.generation, 1)
    assert.equal(dispatchJson.lease.leaseKey, 'task:T1')
    assert.equal(dispatchJson.lease.holderSession, 'W1')
    assert.equal(dispatchJson.lease.expiresAt, new Date(T0 + 120 * 60_000).toISOString())
    let state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks[0].status, 'dispatched')
    assert.equal(state.tasks[0].attempts, 1)
    assert.equal(state.assignments[0].state, 'dispatched')
    assert.equal(state.assignments[0].topic_id, 'T1')
    assert.equal(state.assignments[0].session_id, 'W1')
    const request = { command: 'dispatch', key: 'PT', taskId: 'T1', session: 'W1',
      planSession: 'S1', planGeneration: 1, ttlMinutes: null }
    assert.equal(state.commandLog[0].request_hash, createHash('sha256').update(canonicalJson(request)).digest('hex'))
    assert.equal('branch' in JSON.parse(state.events.find(row => row.type === 'assignment.dispatched').payload), false)
    const changed = dispatchArgs('T1', 'W1', ['--key', 'd1', '--branch', 'task/PT-1-work'])
    assertRejected(await cli(directory, changed, clock), 'idempotency_conflict')
    const reserved = JSON.parse(state.events.find((row) => row.type === 'assignment.reserved').payload).assignment
    assert.equal(reserved.leaseUntil, dispatchJson.lease.expiresAt)
    assert.equal(reserved.lockedPaths.length, 0)
    assert.equal(reserved.deadlines.startToDoneMinutes, 60)
    await indexOk(directory, clock)
    downgradeStore(runtimeDb(directory), 7)
    const replayDispatch = assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--key', 'd1']), clock), 0)
    assert.deepEqual(jsonOf(replayDispatch), dispatchJson)
    assert.deepEqual(stateOf(runtimeDb(directory)), state)
    assertRejected(await cli(directory, dispatchArgs('T1', 'W2', ['--key', 'd1']), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(runtimeDb(directory)), state)
    const done = assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE, ['--key', 'done1']), clock), 0)
    const doneJson = jsonOf(done)
    assert.equal(doneJson.status, 'in_review')
    assert.equal(doneJson.seq, 1)
    state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks[0].status, 'in_review')
    assert.equal(state.submissions.length, 1)
    assert.equal(state.submissions[0].reported_event_seq, state.events.find((row) => row.type === 'task.status_changed' && JSON.parse(row.payload).to === 'reported').seq)
    assert.equal(state.leases.find((row) => row.lease_key === 'task:T1').released_at, null)
    const inReviewShow = assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0)
    assert.equal(jsonOf(inReviewShow).tasks[0].statusLabel, '评审中')
    assert.equal(jsonOf(inReviewShow).tasks[0].latestHead, HEAD1)
    assert.equal(jsonOf(inReviewShow).tasks[0].reviewVerdict, null)
    const inReviewText = assertStatus(await cli(directory, ['show', 'PT'], clock), 0)
    assert.match(inReviewText.stdout, /^  运行状态: 评审中$/mu)
    assert.match(inReviewText.stdout, /^  最新提交: a{40}$/mu)
    await indexOk(directory, clock)
    const replayDone = assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE, ['--key', 'done1']), clock), 0)
    assert.deepEqual(jsonOf(replayDone), doneJson)
    assert.deepEqual(stateOf(runtimeDb(directory)), state)
    assertRejected(await cli(directory, doneArgs('T1', 'W1', 1, HEAD2, BASE, ['--key', 'done1']), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(runtimeDb(directory)), state)
    const review1 = assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'needs_revision', 'R1', ['--key', 'rev1']), clock), 0)
    const review1Json = jsonOf(review1)
    assert.equal(review1Json.status, 'running')
    state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks[0].status, 'running')
    assert.equal(state.reviews.length, 1)
    assert.equal(state.reviews[0].verdict, 'needs_revision')
    assert.equal(state.reviews[0].seq, 1)
    const recorded = state.events.find((row) => row.type === 'review.recorded')
    const reviewStatus = state.events.find((row) => row.type === 'task.status_changed' && JSON.parse(row.payload).cause === 'needs_revision')
    assert.ok(recorded.seq < reviewStatus.seq)
    assert.equal(JSON.parse(recorded.payload).sessionId, 'W1')
    assert.equal(JSON.parse(recorded.payload).topicId, 'T1')
    await indexOk(directory, clock)
    const needsRevisionShow = assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0)
    assert.equal(jsonOf(needsRevisionShow).tasks[0].latestHead, HEAD1)
    assert.equal(jsonOf(needsRevisionShow).tasks[0].reviewVerdict, 'needs_revision')
    const replayReview = assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'needs_revision', 'R1', ['--key', 'rev1']), clock), 0)
    assert.deepEqual(jsonOf(replayReview), review1Json)
    assert.deepEqual(stateOf(runtimeDb(directory)), state)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1', ['--key', 'rev1']), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(runtimeDb(directory)), state)
    const done2 = assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD2, BASE), clock), 0)
    assert.equal(jsonOf(done2).seq, 2)
    await indexOk(directory, clock)
    const pendingReviewShow = assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0)
    assert.equal(jsonOf(pendingReviewShow).tasks[0].latestHead, HEAD2)
    assert.equal(jsonOf(pendingReviewShow).tasks[0].reviewVerdict, null)
    const pendingReviewText = assertStatus(await cli(directory, ['show', 'PT'], clock), 0)
    assert.match(pendingReviewText.stdout, /^  最新提交: c{40}$/mu)
    assert.doesNotMatch(pendingReviewText.stdout, /评审结论/u)
    const review2 = assertStatus(await cli(directory, reviewArgs('T1', HEAD2, BASE, 'pass', 'R1', ['--key', 'rev2', '--review-url', 'https://example.com/reviews/2']), clock), 0)
    assert.equal(jsonOf(review2).status, 'merge_ready')
    state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks[0].status, 'merge_ready')
    assert.equal(state.reviews.length, 2)
    assert.equal(state.reviews[1].review_url, 'https://example.com/reviews/2')
    await indexOk(directory, clock)
    const mergedShow = assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0)
    const shown = jsonOf(mergedShow).tasks[0]
    assert.equal(shown.statusLabel, '待合并')
    assert.equal(shown.boardColumn, 'Inflight')
    assert.equal(shown.latestHead, HEAD2)
    assert.equal(shown.reviewVerdict, 'pass')
    const mergedText = assertStatus(await cli(directory, ['show', 'PT'], clock), 0)
    assert.match(mergedText.stdout, /^  运行状态: 待合并$/mu)
    assert.match(mergedText.stdout, /^  看板: Inflight$/mu)
    assert.match(mergedText.stdout, /^  评审结论: pass$/mu)
  })
})
test('an expired task lease can be re-dispatched to a new session and fences the old one', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2', { dependsOn: ['T1'] })]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--ttl-minutes', '5']), clock), 0)
    clock.advance(6)
    const second = assertStatus(await cli(directory, dispatchArgs('T1', 'W2'), clock), 0)
    const secondJson = jsonOf(second)
    assert.equal(secondJson.assignmentId, 'T1#2')
    assert.equal(secondJson.generation, 2)
    assert.equal(secondJson.lease.holderSession, 'W2')
    const state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks.find((row) => row.task_id === 'T1').status, 'dispatched')
    assert.equal(state.tasks.find((row) => row.task_id === 'T1').attempts, 2)
    assert.equal(state.assignments.find((row) => row.assignment_id === 'T1#1').state, 'released')
    assert.equal(state.assignments.find((row) => row.assignment_id === 'T1#2').session_id, 'W2')
    const causes = state.events.filter((row) => row.type === 'task.status_changed').map((row) => JSON.parse(row.payload).cause)
    assert.deepEqual(causes.slice(-4), ['lease_expired', 'requeued', 'scheduled', 'delivered'])
    assert.ok(state.events.some((row) => row.type === 'assignment.released' && JSON.parse(row.payload).reason === 'requeued'))
    await indexOk(directory, clock)
    await assertRejected(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 'lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), state)
  })
})
test('revoking a task lease does not let another session take it over without redispatch', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    const dbPath = runtimeDb(directory)
    assertStatus(await cli(directory, ['lease', 'revoke', 'PT', '--scope', 'task:T1', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock), 0)
    const afterRevoke = stateOf(dbPath)
    const takeover = assertRejected(
      await cli(directory, ['lease', 'acquire', 'PT', '--scope', 'task:T1', '--session', 'W2', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock),
      'redispatch_required',
    )
    assert.match(jsonOf(takeover).message, /dispatch/u)
    assert.deepEqual(stateOf(dbPath), afterRevoke)
    const reacquired = assertStatus(
      await cli(directory, ['lease', 'acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock),
      0,
    )
    assert.equal(jsonOf(reacquired).lease.generation, 2)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 2, HEAD1, BASE), clock), 0)
    await indexOk(directory, clock)
  })
})
test('done rejects a different session than the active assignment even when it holds the task lease row', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    const dbPath = runtimeDb(directory)
    tamper(dbPath, "UPDATE leases SET holder_session = 'W2', generation = 2 WHERE lease_key = 'task:T1'")
    const before = stateOf(dbPath)
    assertRejected(await cli(directory, doneArgs('T1', 'W2', 2, HEAD1, BASE), clock), 'assignment_session_mismatch')
    assert.deepEqual(stateOf(dbPath), before)
  })
})
test('a v2 database upgrades to v8 with unchanged data and empty workflow tables', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    const dbPath = runtimeDb(directory)
    downgradeStore(dbPath, 2)
    const before = v2StateOf(dbPath)
    assert.equal(before.version, 2)
    const upgraded = openStore(dbPath)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), STORE_SCHEMA_VERSION)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM submissions').get().count, 0)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM reviews').get().count, 0)
    } finally {
      upgraded.close()
    }
    const after = v2StateOf(dbPath)
    const afterMeta = after.meta.filter((row) => !['workflow_rows_after_seq', 'merge_rows_after_seq'].includes(row.key))
    assert.deepEqual({ ...after, assignments: legacyAssignments(after.assignments), meta: afterMeta, version: 2 }, before)
    const metaAfter = new Map(after.meta.map((row) => [row.key, row.value]))
    assert.equal(metaAfter.get('workflow_rows_after_seq'), String(before.events.at(-1)?.seq ?? 0))
    assert.equal(metaAfter.get('merge_rows_after_seq'), String(before.events.at(-1)?.seq ?? 0))
    await indexOk(directory, clock)
  })
})
test('a v2 database with historical reported and review events upgrades without backfilling rows', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2'), snapshotTask('T3')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
    assertStatus(await cli(directory, dispatchArgs('T2', 'W2'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T2', 'W2', 1, HEAD1, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T2', HEAD1, BASE, 'needs_revision', 'R1'), clock), 0)
    const dbPath = runtimeDb(directory)
    const historicalLastSeq = v2StateOf(dbPath).events.at(-1).seq
    downgradeStore(dbPath, 2)
    assert.equal(v2StateOf(dbPath).version, 2)
    assertStatus(await cli(directory, ['lease', 'renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    const meta = readOnlyState(dbPath, (db) => new Map(db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value])))
    assert.equal(meta.get('workflow_rows_after_seq'), String(historicalLastSeq))
    await indexOk(directory, clock)
    const beforeHistoricalReview = stateOf(dbPath)
    const missingReview = assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1'), clock), 'submission_missing')
    assert.match(jsonOf(missingReview).message, /reopen 退回/u)
    assert.deepEqual(stateOf(dbPath), beforeHistoricalReview)
    assertStatus(await cli(directory, doneArgs('T2', 'W2', 1, HEAD2, BASE), clock), 0)
    await indexOk(directory, clock)
    const afterNewSubmission = stateOf(dbPath)
    const t1Reported = afterNewSubmission.events.find((row) => row.type === 'task.status_changed' && JSON.parse(row.payload).taskId === 'T1' && JSON.parse(row.payload).to === 'reported')
    const t2Submission = afterNewSubmission.submissions.find((row) => row.task_id === 'T2')
    tamper(dbPath, `DROP TRIGGER submissions_no_update; UPDATE submissions SET reported_event_seq = ${t1Reported.seq} WHERE task_id = 'T2' AND seq = 1;`)
    const historicalSubmission = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
    assert.ok(JSON.parse(historicalSubmission.stdout).issues.some((issue) => issue.code === 'submission_event_historical'))
    tamper(dbPath, `UPDATE submissions SET reported_event_seq = ${t2Submission.reported_event_seq} WHERE task_id = 'T2' AND seq = 1;`)
    await indexOk(directory, clock)
    assertStatus(await cli(directory, reviewArgs('T2', HEAD2, BASE, 'pass', 'R1'), clock), 0)
    await indexOk(directory, clock)
    const afterNewReview = stateOf(dbPath)
    const historicalReview = afterNewReview.events.find((row) => row.type === 'review.recorded' && JSON.parse(row.payload).taskId === 'T2' && JSON.parse(row.payload).verdict === 'needs_revision')
    const newReview = afterNewReview.reviews.find((row) => row.task_id === 'T2')
    tamper(dbPath, `DROP TRIGGER reviews_no_update; UPDATE reviews SET recorded_event_seq = ${historicalReview.seq} WHERE task_id = 'T2' AND seq = 1;`)
    const historicalReviewResult = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
    assert.ok(JSON.parse(historicalReviewResult.stdout).issues.some((issue) => issue.code === 'review_event_historical'))
    tamper(dbPath, `UPDATE reviews SET recorded_event_seq = ${newReview.recorded_event_seq} WHERE task_id = 'T2' AND seq = 1;`)
    await indexOk(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T3', 'W3'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T3', 'W3', 1, HEAD1, BASE), clock), 0)
    await indexOk(directory, clock)
    tamper(dbPath, "DROP TRIGGER submissions_no_delete; DELETE FROM submissions WHERE task_id = 'T3';")
    const missingRow = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
    assert.ok(JSON.parse(missingRow.stdout).issues.some((issue) => issue.code === 'submission_missing'))
  })
})
test('snapshot failures return before opening the database unless an idempotent key is present', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    const dbPath = runtimeDb(directory)
    downgradeStore(dbPath, 2)
    rmSync(snapshotFile(directory))
    const beforeBytes = readFileSync(dbPath)
    for (const args of [
      ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--json'],
      ['lease', 'renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'],
      dispatchArgs('T1', 'W2'),
      reviewArgs('T1', HEAD1, BASE, 'pass', 'R2'),
    ]) {
      const failed = assertStatus(await cli(directory, args, clock), 2)
      assert.equal(jsonOf(failed).code, 'snapshot_missing')
      assert.equal(readFileSync(dbPath).equals(beforeBytes), true)
      const raw = new Database(dbPath, { readonly: true })
      try {
        assert.equal(raw.pragma('user_version', { simple: true }), 2)
        const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('submissions', 'reviews')").all()
        assert.deepEqual(tables, [])
      } finally {
        raw.close()
      }
    }
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    const first = assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--key', 'dispatch-replay']), clock), 0)
    const dbPath = runtimeDb(directory)
    const before = stateOf(dbPath)
    rmSync(snapshotFile(directory))
    const replay = assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--key', 'dispatch-replay']), clock), 0)
    assert.deepEqual(jsonOf(replay), jsonOf(first))
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, dispatchArgs('T1', 'W2', ['--key', 'dispatch-replay']), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(dbPath), before)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
    const rev = assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'needs_revision', 'R1', ['--key', 'review-replay']), clock), 0)
    const afterReview = stateOf(dbPath)
    rmSync(snapshotFile(directory))
    const replayReview = assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'needs_revision', 'R1', ['--key', 'review-replay']), clock), 0)
    assert.deepEqual(jsonOf(replayReview), jsonOf(rev))
    assert.deepEqual(stateOf(dbPath), afterReview)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1', ['--key', 'review-replay']), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(dbPath), afterReview)
    const noKey = await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1'), clock)
    assertStatus(noKey, 2)
    assert.equal(jsonOf(noKey).code, 'snapshot_missing')
    assert.deepEqual(stateOf(dbPath), afterReview)
  })
})
test('dispatch rejects missing Plan authority, unfinished dependencies, unapproved high-risk tasks, active leases, and invalid states', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([
      snapshotTask('T1'),
      snapshotTask('T2', { dependsOn: ['T1'] }),
      snapshotTask('T3', { sensitivity: 'high' }),
      snapshotTask('T4', { finish: finishOf('T4', { at: '2026-12-26T05:00:00.000Z', by: 'session', headSha: HEAD1 }) }),
    ]))
    await acquirePlan(directory, clock)
    const dbPath = runtimeDb(directory)
    let before = stateOf(dbPath)
    const deps = assertRejected(await cli(directory, dispatchArgs('T2', 'W1'), clock), 'dependencies_unfinished')
    assert.deepEqual(jsonOf(deps).details.unfinished, [{ taskId: 'T1', status: 'ready' }])
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, dispatchArgs('T3', 'W1'), clock), 'approval_required')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, dispatchArgs('T4', 'W1'), clock), 'invalid_transition')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, dispatchArgs('T9', 'W1'), clock), 'task_not_found')
    assert.deepEqual(stateOf(dbPath), before)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--ttl-minutes', '5']), clock), 0)
    before = stateOf(dbPath)
    assertRejected(await cli(directory, dispatchArgs('T1', 'W2'), clock), 'task_lease_active')
    assert.deepEqual(stateOf(dbPath), before)
    assertStatus(await cli(directory, ['lease', 'release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    before = stateOf(dbPath)
    assertRejected(await cli(directory, dispatchArgs('T1', 'W2'), clock), 'plan_lease_not_held')
    assert.deepEqual(stateOf(dbPath), before)
  })
})
test('done rejects missing or stale task leases, repeated submissions, unchanged heads, and invalid shas', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    const dbPath = runtimeDb(directory)
    let before = stateOf(dbPath)
    assertRejected(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 'lease_not_held')
    assert.deepEqual(stateOf(dbPath), before)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--ttl-minutes', '5']), clock), 0)
    before = stateOf(dbPath)
    for (const args of [
      doneArgs('T1', 'W1', 1, 'A'.repeat(40), BASE),
      doneArgs('T1', 'W1', 1, HEAD1, 'short'),
      doneArgs('T1', 'W1', 1, HEAD1, HEAD1),
    ]) {
      assertRejected(await cli(directory, args, clock), 'invalid_sha')
      assert.deepEqual(stateOf(dbPath), before)
    }
    assertRejected(await cli(directory, doneArgs('T1', 'W1', 2, HEAD1, BASE), clock), 'lease_not_held')
    assert.deepEqual(stateOf(dbPath), before)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
    before = stateOf(dbPath)
    assertRejected(await cli(directory, doneArgs('T1', 'W1', 1, HEAD2, BASE), clock), 'already_submitted')
    assert.deepEqual(stateOf(dbPath), before)
    assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'needs_revision', 'R1'), clock), 0)
    before = stateOf(dbPath)
    assertRejected(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 'head_unchanged')
    assert.deepEqual(stateOf(dbPath), before)
    assertStatus(await cli(directory, ['lease', 'release', 'PT', '--scope', 'task:T1', '--session', 'W1', '--generation', '1', '--json'], clock), 0)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W2'), clock), 0)
    before = stateOf(dbPath)
    assertRejected(await cli(directory, doneArgs('T1', 'W1', 1, HEAD2, BASE), clock), 'lease_not_held')
    assert.deepEqual(stateOf(dbPath), before)
  })
})
test('review rejects mismatched heads, reject verdicts, non-independent reviewers, invalid links, and wrong states', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--ttl-minutes', '5']), clock), 0)
    assertStatus(await cli(directory, dispatchArgs('T2', 'W3', ['--ttl-minutes', '5']), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
    const dbPath = runtimeDb(directory)
    let before = stateOf(dbPath)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD2, BASE, 'pass', 'R1'), clock), 'review_head_mismatch')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, 'd'.repeat(40), 'pass', 'R1'), clock), 'review_head_mismatch')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'reject', 'R1'), clock), 'verdict_requires_user')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'W1'), clock), 'review_not_independent')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1', ['--review-url', 'http://example.com/r']), clock), 'invalid_review_url')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'maybe', 'R1'), clock), 'invalid_verdict')
    assert.deepEqual(stateOf(dbPath), before)
    assertRejected(await cli(directory, reviewArgs('T1', 'bad', BASE, 'pass', 'R1'), clock), 'invalid_sha')
    assert.deepEqual(stateOf(dbPath), before)
    assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1'), clock), 0)
    const runningState = stateOf(dbPath)
    assertRejected(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1'), clock), 'invalid_transition')
    assert.deepEqual(stateOf(dbPath), runningState)
    clock.advance(6)
    assertStatus(await cli(directory, dispatchArgs('T2', 'W4'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T2', 'W4', 2, HEAD1, BASE), clock), 0)
    const beforeEarlier = stateOf(dbPath)
    assertRejected(await cli(directory, reviewArgs('T2', HEAD1, BASE, 'pass', 'W3'), clock), 'review_not_independent')
    assert.deepEqual(stateOf(dbPath), beforeEarlier)
  })
})
test('index checks submission and review rows against events, sequence, shas, and URLs', async () => {
  const cases = [
    ['missing submission', "DROP TRIGGER submissions_no_delete; DELETE FROM submissions WHERE seq = 1;", 'submission_missing'],
    ['missing review', "DROP TRIGGER reviews_no_delete; DELETE FROM reviews WHERE seq = 1;", 'review_missing'],
    ['duplicate submission row', `INSERT INTO submissions (task_id, seq, assignment_id, head, base, session_id, submitted_at, reported_event_seq)
      SELECT task_id, 2, assignment_id, head, base, session_id, submitted_at, reported_event_seq FROM submissions WHERE seq = 1;`, 'submission_duplicate'],
    ['duplicate review row', `INSERT INTO reviews (task_id, seq, verdict, model, reviewer_session, review_url, reviewed_at, recorded_event_seq)
      SELECT task_id, 2, verdict, model, reviewer_session, review_url, reviewed_at, recorded_event_seq FROM reviews WHERE seq = 1;`, 'review_duplicate'],
    ['verdict mismatch', "DROP TRIGGER reviews_no_update; UPDATE reviews SET verdict = 'pass' WHERE seq = 1;", 'review_event_mismatch'],
    ['submission sequence gap', "DROP TRIGGER submissions_no_update; UPDATE submissions SET seq = 2 WHERE seq = 1;", 'submission_seq_gap'],
    ['review points to missing submission', "DROP TRIGGER reviews_no_update; UPDATE reviews SET seq = 2 WHERE seq = 1;", 'review_submission_missing'],
    ['bad sha and url', `DROP TRIGGER submissions_no_update; UPDATE submissions SET head = 'bad';
      DROP TRIGGER reviews_no_update; UPDATE reviews SET review_url = 'http://example.com/r';`, 'submission_sha_invalid'],
  ]
  for (const [name, sql, code] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      await setupSubmitted(directory, clock)
      assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'needs_revision', 'R1'), clock), 0)
      const dbPath = runtimeDb(directory)
      tamper(dbPath, sql)
      const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
      const codes = new Set(JSON.parse(failed.stdout).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${name}: expected ${code}, got ${[...codes].join(', ')}`)
      if (name === 'bad sha and url') assert.ok(codes.has('review_url_invalid'))
      if (name === 'verdict mismatch') assert.ok(codes.has('review_event_mismatch'))
    })
  }
})
test('index checks submission assignment existence, task, and session binding', async () => {
  const cases = [
    ['missing assignment', "DROP TRIGGER submissions_no_update; UPDATE submissions SET assignment_id = 'T1#99' WHERE task_id = 'T1' AND seq = 1;", 'submission_assignment_missing'],
    ['other task assignment', "DROP TRIGGER submissions_no_update; UPDATE submissions SET assignment_id = 'T2#1' WHERE task_id = 'T1' AND seq = 1;", 'submission_assignment_task_mismatch'],
    ['session mismatch', "DROP TRIGGER submissions_no_update; UPDATE submissions SET session_id = 'W9' WHERE task_id = 'T1' AND seq = 1;", 'submission_assignment_session_mismatch'],
  ]
  for (const [name, sql, code] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2')]))
      await acquirePlan(directory, clock)
      assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
      assertStatus(await cli(directory, dispatchArgs('T2', 'W2'), clock), 0)
      assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
      assertStatus(await cli(directory, doneArgs('T2', 'W2', 1, HEAD1, BASE), clock), 0)
      const dbPath = runtimeDb(directory)
      tamper(dbPath, sql)
      const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
      const codes = new Set(JSON.parse(failed.stdout).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${name}: expected ${code}, got ${[...codes].join(', ')}`)
    })
  }
})
test('index rejects submission and review rows that reference invalid events', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, dispatchArgs('T2', 'W2'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
    assertStatus(await cli(directory, doneArgs('T2', 'W2', 1, HEAD1, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'needs_revision', 'R1'), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T2', HEAD1, BASE, 'needs_revision', 'R1'), clock), 0)
    await indexOk(directory, clock)
    const dbPath = runtimeDb(directory)
    const state = stateOf(dbPath)
    const eventSeq = (type, predicate) => state.events.find((row) => row.type === type && predicate(JSON.parse(row.payload))).seq
    const t1Reported = eventSeq('task.status_changed', (payload) => payload.taskId === 'T1' && payload.to === 'reported')
    const t2Reported = eventSeq('task.status_changed', (payload) => payload.taskId === 'T2' && payload.to === 'reported')
    const t1Review = eventSeq('review.recorded', (payload) => payload.taskId === 'T1')
    const t2Review = eventSeq('review.recorded', (payload) => payload.taskId === 'T2')
    const missingSeq = state.events.at(-1).seq + 1000
    const unsafeSeq = 9007199254740992
    tamper(dbPath, 'DROP TRIGGER submissions_no_update; DROP TRIGGER reviews_no_update;')
    const cases = [
      ['submission missing event', `UPDATE submissions SET reported_event_seq = ${missingSeq} WHERE task_id = 'T1' AND seq = 1;`, 'submission_event_missing'],
      ['submission wrong type', `UPDATE submissions SET reported_event_seq = ${t1Review} WHERE task_id = 'T1' AND seq = 1;`, 'submission_event_mismatch'],
      ['submission other task', `UPDATE submissions SET reported_event_seq = ${t2Reported} WHERE task_id = 'T1' AND seq = 1;`, 'submission_event_mismatch'],
      ['submission unsafe seq', `UPDATE submissions SET reported_event_seq = ${unsafeSeq} WHERE task_id = 'T1' AND seq = 1;`, 'submission_event_seq_invalid'],
      ['review missing event', `UPDATE reviews SET recorded_event_seq = ${missingSeq} WHERE task_id = 'T1' AND seq = 1;`, 'review_event_missing'],
      ['review wrong type', `UPDATE reviews SET recorded_event_seq = ${t1Reported} WHERE task_id = 'T1' AND seq = 1;`, 'review_event_mismatch'],
      ['review other task', `UPDATE reviews SET recorded_event_seq = ${t2Review} WHERE task_id = 'T1' AND seq = 1;`, 'review_event_mismatch'],
      ['review unsafe seq', `UPDATE reviews SET recorded_event_seq = ${unsafeSeq} WHERE task_id = 'T1' AND seq = 1;`, 'review_event_seq_invalid'],
    ]
    for (const [name, sql, code] of cases) {
      tamper(dbPath, sql)
      const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
      const codes = new Set(JSON.parse(failed.stdout).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${name}: expected ${code}, got ${[...codes].join(', ')}`)
      tamper(dbPath, `UPDATE submissions SET reported_event_seq = ${t1Reported} WHERE task_id = 'T1' AND seq = 1; UPDATE reviews SET recorded_event_seq = ${t1Review} WHERE task_id = 'T1' AND seq = 1;`)
    }
    await indexOk(directory, clock)
  })
})
test('a mid-write failure rolls back events, state, leases, workflow rows, and idempotency records', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    const dbPath = runtimeDb(directory)
    let before = stateOf(dbPath)
    tamper(dbPath, `CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected dispatch failure'); END`)
    const failedDispatch = assertStatus(await cli(directory, dispatchArgs('T1', 'W1', ['--key', 'kd']), clock), 2)
    assert.match(failedDispatch.stderr, /injected dispatch failure/u)
    assert.deepEqual(stateOf(dbPath), before)
    tamper(dbPath, 'DROP TRIGGER fail_log')
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    before = stateOf(dbPath)
    tamper(dbPath, `CREATE TRIGGER fail_sub BEFORE INSERT ON submissions BEGIN SELECT RAISE(ABORT, 'injected submission failure'); END`)
    const failedDone = assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE, ['--key', 'kdone']), clock), 2)
    assert.match(failedDone.stderr, /injected submission failure/u)
    assert.deepEqual(stateOf(dbPath), before)
    tamper(dbPath, 'DROP TRIGGER fail_sub')
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, HEAD1, BASE), clock), 0)
    before = stateOf(dbPath)
    tamper(dbPath, `CREATE TRIGGER fail_review BEFORE INSERT ON reviews BEGIN SELECT RAISE(ABORT, 'injected review failure'); END`)
    const failedReview = assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1', ['--key', 'krev']), clock), 2)
    assert.match(failedReview.stderr, /injected review failure/u)
    assert.deepEqual(stateOf(dbPath), before)
    tamper(dbPath, 'DROP TRIGGER fail_review')
    assertStatus(await cli(directory, reviewArgs('T1', HEAD1, BASE, 'pass', 'R1'), clock), 0)
    await indexOk(directory, clock)
  })
})
test('two processes racing to dispatch the same task produce exactly one winner', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    const dbPath = runtimeDb(directory)
    const cliUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'cli.mjs')).href
    const script = `
      import { readSync, writeSync } from 'node:fs'
      import { runCli } from ${JSON.stringify(cliUrl)}
      writeSync(1, 'ready\\n')
      readSync(0, Buffer.alloc(16), 0, 16, null)
      let stdout = '', stderr = ''
      const status = await runCli(['dispatch', 'PT', '--task', 'T1', '--session', process.env.SESSION, '--plan-session', 'S1', '--plan-generation', '1', '--json'], {
        cwd: process.env.DIR, resolveCheckoutRoot: (root) => root,
        clock: () => new Date(Number(process.env.NOW)),
        stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } },
      })
      writeSync(1, JSON.stringify({ status, stdout, stderr }) + '\\n')
    `
    const handles = [
      spawnNode(script, { DIR: directory, NOW: String(T0), SESSION: 'W1' }),
      spawnNode(script, { DIR: directory, NOW: String(T0), SESSION: 'W2' }),
    ]
    try {
      for (const handle of handles) await waitForText(handle, 'ready')
      for (const handle of handles) handle.child.stdin.write('go\n')
      const results = await Promise.all(handles.map(async (handle) => {
        const exit = await waitForExit(handle)
        assert.equal(exit.code, 0, handle.stderr)
        return JSON.parse(handle.stdout.split('\n').find((entry) => entry.startsWith('{')))
      }))
      const winners = results.filter((result) => result.status === 0)
      const losers = results.filter((result) => result.status === 1)
      assert.equal(winners.length, 1)
      assert.equal(losers.length, 1)
      assert.equal(JSON.parse(losers[0].stdout).code, 'task_lease_active')
      const state = stateOf(dbPath)
      assert.equal(state.tasks[0].status, 'dispatched')
      assert.equal(state.tasks[0].attempts, 1)
      assert.equal(state.assignments.length, 1)
      assert.equal(state.leases.filter((row) => row.lease_key === 'task:T1').length, 1)
    } finally {
      await cleanupChildren(handles)
    }
  })
})
