import '../support/ts-hook.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { canonicalJson, finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { openReadOnlyStore, openStore } from '../../tools/plan/store.mjs'
const T0 = Date.parse('2026-12-26T06:00:00.000Z')
const T1 = 'a'.repeat(40), T2 = 'c'.repeat(40), T3 = 'e'.repeat(40)
const BASE = 'b'.repeat(40), MERGE_COMMIT = 'f'.repeat(40), DIFF = 'd'.repeat(64)
function fixedClock(startMs) {
  let current = startMs
  return { clock: () => new Date(current), advance(minutes) { current += minutes * 60_000 }, now() { return new Date(current).toISOString() } }
}
function snapshotTask(key, overrides = {}) {
  return {
    key, title: `Task ${key}`, brief: 'Do the thing', dependsOn: [], scope: [], outOfScope: [],
    dimension: 'structure', acceptance: ['done'], sensitivity: 'low', resources: [], approval: null, finish: null, ...overrides,
  }
}
function snapshotWith(tasks) {
  const body = {
    schemaVersion: 1, key: 'PT', title: 'Plan gate merge', goal: 'Gate and merge writes',
    source: { kind: 'itsaplan', project: 'proj', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z' },
    approval: null, tasks,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}
function writeSnapshot(directory, snapshot) {
  mkdirSync(join(directory, '.plan'), { recursive: true })
  writeFileSync(join(directory, '.plan', `${snapshot.key}.lock.json`), `${JSON.stringify(snapshot, null, 2)}\n`)
}
function finishTask(directory, tasks, taskId, head, at) {
  const updated = tasks.map((task) => {
    if (task.key !== taskId) return task
    const fields = { at, by: 'hook', headSha: head }
    return { ...task, finish: { ...fields, checksum: finishChecksum('PT', taskId, fields) } }
  })
  writeSnapshot(directory, snapshotWith(updated))
}
const runtimeDb = (directory) => join(directory, '.dsh-cowork', 'plan', 'PT.db')
async function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-merge-'))
  try { return await run(directory) } finally { rmSync(directory, { recursive: true, force: true }) }
}
async function runCli(directory, args, clock, gh) {
  let stdout = '', stderr = ''
  const status = await runPlanCli(args, {
    cwd: directory, stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } },
    resolveCheckoutRoot: (root) => root, clock, gh,
  })
  return { status, stdout, stderr }
}
const cli = (directory, args, clock, gh) => runCli(directory, args, clock.clock, gh)
const jsonOf = (result) => JSON.parse(result.stdout)
function assertStatus(result, status) {
  assert.equal(result.status, status, result.stderr || result.stdout)
  return result
}
function assertRejected(result, code) {
  assertStatus(result, 1)
  assert.equal(jsonOf(result).code, code)
  return result
}
function readOnlyState(dbPath, collect) {
  const db = openReadOnlyStore(dbPath)
  try { return collect(db) } finally { db.close() }
}
function stateOf(dbPath) {
  return readOnlyState(dbPath, (db) => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    const q = (sql) => db.prepare(sql).all()
    return {
      version: db.pragma('user_version', { simple: true }),
      meta: q('SELECT key, value FROM meta ORDER BY key'),
      events: q('SELECT seq, at, project_id, type, actor, payload, hash FROM events ORDER BY seq'),
      plans: q('SELECT * FROM plan_state ORDER BY plan_id'), tasks: q('SELECT * FROM task_state ORDER BY task_id'),
      assignments: q('SELECT * FROM assignment_state ORDER BY assignment_id'), leases: q('SELECT * FROM leases ORDER BY lease_key'),
      commandLog: q('SELECT * FROM command_log ORDER BY idempotency_key'),
      submissions: q('SELECT * FROM submissions ORDER BY task_id, seq'), reviews: q('SELECT * FROM reviews ORDER BY task_id, seq'),
      gates: tables.has('gates') ? q('SELECT * FROM gates ORDER BY gate_id') : [],
      merges: tables.has('merges') ? q('SELECT * FROM merges ORDER BY task_id') : [],
      mergeIntents: tables.has('merge_intents') ? q('SELECT * FROM merge_intents ORDER BY task_id') : [],
    }
  })
}
function withoutIntents(state) { return { ...state, mergeIntents: [] } }
function tamper(dbPath, sql) {
  const raw = new Database(dbPath)
  try { raw.exec(sql) } finally { raw.close() }
}
async function indexOk(directory, clock, gh) {
  const result = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock, gh), 0)
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, key: 'PT', issues: [] })
}
async function indexWarning(directory, clock, gh, code) {
  const payload = jsonOf(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock, gh), 0))
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.issues.map((issue) => [issue.severity, issue.code]), [['warning', code]])
  return payload
}
async function acquirePlan(directory, clock, session = 'S1', generation = null) {
  const args = ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', session, '--json']
  return assertStatus(await cli(directory, args, clock), 0)
}
async function refreshSnapshot(directory, clock, session = 'S1', generation = 1) {
  const args = ['lease', 'renew', 'PT', '--scope', 'plan', '--session', session, '--generation', String(generation), '--json']
  return assertStatus(await cli(directory, args, clock), 0)
}
const dispatchArgs = (taskId, session, extra = []) => ['dispatch', 'PT', '--task', taskId, '--session', session, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
const doneArgs = (taskId, session, generation, head, base, extra = []) => ['done', 'PT', '--task', taskId, '--session', session, '--generation', String(generation), '--head', head, '--base', base, ...extra, '--json']
const reviewArgs = (taskId, head, base, verdict, reviewer, extra = []) => ['review', 'PT', '--task', taskId, '--head', head, '--base', base, '--verdict', verdict, '--model', 'gpt-test', '--reviewer-session', reviewer, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
const mergeArgs = (taskId, pr, session = 'S1', generation = 1, extra = []) => ['merge', 'PT', '--task', taskId, '--pr', String(pr), '--plan-session', session, '--plan-generation', String(generation), ...extra, '--json']
const reopenArgs = (taskId, reason, extra = []) => ['reopen', 'PT', '--task', taskId, '--reason', reason, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
const gateOpenArgs = ({ taskId = null, question = 'Ship?', options = ['yes', 'no'], plan = null, task = null, extra = [] }) => {
  const args = ['gate', 'open', 'PT']
  if (taskId !== null) args.push('--task', taskId)
  args.push('--question', question)
  for (const option of options) args.push('--option', option)
  if (plan !== null) args.push('--plan-session', plan.session, '--plan-generation', String(plan.generation))
  if (task !== null) args.push('--session', task.session, '--generation', String(task.generation))
  args.push(...extra, '--json')
  return args
}
const gateAnswerArgs = (gateId, answer, by = 'user', extra = []) => ['gate', 'answer', 'PT', '--gate', gateId, '--answer', answer, '--by', by, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
function markerBody(verdict, head, base = BASE) {
  return `<!-- review-verdict:v2 head=${head} base=${base} diffSha=${DIFF} verdict=${verdict} reviewer=agentteam model=gpt-test -->`
}
function prView(overrides = {}) {
  return {
    state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', baseRefName: 'plan/PT-tooling',
    headRefOid: T1, mergedAt: '', mergeCommit: null,
    reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T06:00:00.000Z' }],
    ...overrides,
  }
}
function makeGh(initial, { mergeResult = { status: 0, stdout: '', stderr: '' }, mergeCommit = MERGE_COMMIT, onMerge = null } = {}) {
  const state = { pr: JSON.parse(JSON.stringify(initial)), mergeCalls: 0, viewCalls: 0 }
  const calls = []
  const gh = (args) => {
    calls.push(args)
    if (args[0] === 'pr' && args[1] === 'view') {
      state.viewCalls += 1
      return { status: 0, stdout: JSON.stringify(state.pr), stderr: '' }
    }
    if (args[0] === 'pr' && args[1] === 'merge') {
      state.mergeCalls += 1
      if (onMerge !== null) onMerge(state, args)
      const result = typeof mergeResult === 'function' ? mergeResult(state, args) : mergeResult
      if (result.status === 0) state.pr = { ...state.pr, state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: mergeCommit } }
      return result
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`)
  }
  return { gh, calls, state }
}
async function prepareMergeReady(directory, clock, {
  tasks = [snapshotTask('T1')], taskId = 'T1', session = 'W1', head = T1, base = BASE,
} = {}) {
  writeSnapshot(directory, snapshotWith(tasks))
  await acquirePlan(directory, clock)
  assertStatus(await cli(directory, dispatchArgs(taskId, session), clock), 0)
  assertStatus(await cli(directory, doneArgs(taskId, session, 1, head, base), clock), 0)
  assertStatus(await cli(directory, reviewArgs(taskId, head, base, 'pass', 'R1'), clock), 0)
  return { tasks, head, base }
}
async function assertMergeRejected(directory, clock, gh, code, args = mergeArgs('T1', 12)) {
  const before = stateOf(runtimeDb(directory))
  const rejected = assertRejected(await cli(directory, args, clock, gh.gh), code)
  assert.deepEqual(stateOf(runtimeDb(directory)), before)
  assert.equal(gh.state.mergeCalls, 0)
  return rejected
}
async function withMergeReady(run) {
  return await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    return await run(directory, clock)
  })
}
async function leaveIntent(directory, clock) {
  await prepareMergeReady(directory, clock)
  const base = makeGh(prView(), { mergeResult: { status: 1, stdout: '', stderr: 'network failed' } })
  let views = 0
  const gh = (args) => {
    if (args[1] === 'view' && (views += 1) === 2) return { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } }
    return base.gh(args)
  }
  const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 2)
  assert.equal(jsonOf(failed).code, 'gh_failed')
  return stateOf(runtimeDb(directory))
}
test('lease, dispatch, done, pass, merge, downstream ready, and downstream dispatch keep index clean', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const tasks = [snapshotTask('T1'), snapshotTask('T2', { dependsOn: ['T1'] })]
    writeSnapshot(directory, snapshotWith(tasks))
    await acquirePlan(directory, clock)
    const initial = stateOf(runtimeDb(directory))
    assert.equal(initial.tasks.find((row) => row.task_id === 'T1').status, 'ready')
    assert.equal(initial.tasks.find((row) => row.task_id === 'T2').status, 'pending')
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T1, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T1', T1, BASE, 'pass', 'R1'), clock), 0)
    await indexOk(directory, clock)
    const { gh, calls } = makeGh(prView())
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 0)
    const mergedJson = jsonOf(merged)
    assert.deepEqual(calls.filter((args) => args[1] === 'merge'), [['pr', 'merge', '12', '--merge', '--match-head-commit', T1]])
    assert.deepEqual(calls.filter((args) => args[1] === 'merge')[0].slice(3), ['--merge', '--match-head-commit', T1])
    assert.equal(mergedJson.status, 'done')
    assert.equal(mergedJson.mergeCommit, MERGE_COMMIT)
    const state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks.find((row) => row.task_id === 'T1').status, 'done')
    assert.equal(state.tasks.find((row) => row.task_id === 'T2').status, 'ready')
    assert.equal(state.assignments.find((row) => row.assignment_id === 'T1#1').state, 'released')
    assert.notEqual(state.leases.find((row) => row.lease_key === 'task:T1').released_at, null)
    assert.equal(state.merges.length, 1)
    assert.equal(state.merges[0].head, T1)
    assert.equal(state.merges[0].merge_commit, MERGE_COMMIT)
    const doneEvent = state.events.find((row) => row.type === 'task.status_changed'
      && JSON.parse(row.payload).to === 'done')
    assert.equal(JSON.parse(doneEvent.payload).cause, 'merged')
    assert.equal(JSON.parse(doneEvent.payload).note, MERGE_COMMIT)
    assert.equal(state.merges[0].merged_event_seq, doneEvent.seq)
    await indexWarning(directory, clock, undefined, 'finish_not_in_snapshot')
    finishTask(directory, tasks, 'T1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T2', 'W2'), clock), 0)
    await indexOk(directory, clock)
    const shown = jsonOf(assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0))
    assert.equal(shown.tasks.find((task) => task.key === 'T1').pr, 12)
    assert.equal(shown.tasks.find((task) => task.key === 'T1').mergeCommit, MERGE_COMMIT)
    const shownText = assertStatus(await cli(directory, ['show', 'PT'], clock), 0)
    assert.match(shownText.stdout, /^  PR: #12$/mu)
    assert.match(shownText.stdout, /^  合并提交: f{40}$/mu)
  })
})
test('reopen returns in_review and merge_ready tasks to running and allows new heads without continuous review seqs', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const tasks = [snapshotTask('T1')]
    writeSnapshot(directory, snapshotWith(tasks))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T1, BASE), clock), 0)
    const reopened = assertStatus(await cli(directory, reopenArgs('T1', 'merge conflict'), clock), 0)
    assert.equal(jsonOf(reopened).status, 'running')
    let state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks[0].status, 'running')
    const reopenEvents = state.events.slice(-2).map((row) => JSON.parse(row.payload))
    assert.equal(reopenEvents[0].from, 'in_review')
    assert.equal(reopenEvents[0].to, 'blocked')
    assert.equal(reopenEvents[0].cause, 'blocker')
    assert.equal(reopenEvents[0].note, 'merge conflict')
    assert.equal(reopenEvents[1].to, 'running')
    assert.equal(reopenEvents[1].cause, 'answered')
    assert.equal(reopenEvents[1].note, 'merge conflict')
    await indexOk(directory, clock)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T2, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T1', T2, BASE, 'pass', 'R1'), clock), 0)
    state = stateOf(runtimeDb(directory))
    assert.deepEqual(state.reviews.map((row) => row.seq), [2])
    await indexOk(directory, clock)
    assertStatus(await cli(directory, reopenArgs('T1', 'follow-up'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T3, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T1', T3, BASE, 'pass', 'R1'), clock), 0)
    await indexOk(directory, clock)
    const { gh } = makeGh(prView({
      headRefOid: T3,
      reviews: [{ state: 'COMMENTED', commit: { oid: T3 }, body: markerBody('pass', T3), submittedAt: '2026-12-26T06:00:00.000Z' }],
    }))
    assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 0)
    finishTask(directory, tasks, 'T1', T3, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
    const afterDone = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, reopenArgs('T1', 'too late'), clock), 'invalid_transition')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterDone)
  })
})
test('gates block dispatch and merge, answer once, list read-only, and show open gates', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2')]))
    await acquirePlan(directory, clock)
    const beforeGate = stateOf(runtimeDb(directory))
    const opened = assertStatus(await cli(directory, gateOpenArgs({ taskId: 'T1', plan: { session: 'S1', generation: 1 } }), clock, undefined), 0)
    assert.equal(jsonOf(opened).gateId, 'G1')
    const state = stateOf(runtimeDb(directory))
    assert.equal(state.tasks.find((row) => row.task_id === 'T1').status, 'ready')
    assert.deepEqual(state.tasks, beforeGate.tasks)
    assert.deepEqual(state.events, beforeGate.events)
    const blocked = assertRejected(await cli(directory, dispatchArgs('T1', 'W1'), clock), 'gate_open')
    assert.deepEqual(jsonOf(blocked).details.gateIds, ['G1'])
    assertStatus(await cli(directory, dispatchArgs('T2', 'W2'), clock), 0)
    const taskGate = assertStatus(await cli(directory, gateOpenArgs({
      taskId: 'T2', task: { session: 'W2', generation: 1 }, question: 'Continue?', options: ['go', 'stop'],
    }), clock), 0)
    assert.equal(jsonOf(taskGate).gateId, 'G2')
    const planGate = assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 }, question: 'Plan?' }), clock), 0)
    assert.equal(jsonOf(planGate).gateId, 'G3')
    const blockedAgain = assertRejected(await cli(directory, dispatchArgs('T1', 'W1'), clock), 'gate_open')
    assert.deepEqual(jsonOf(blockedAgain).details.gateIds, ['G1', 'G3'])
    const listed = assertStatus(await cli(directory, ['gate', 'list', 'PT', '--json'], clock), 0)
    assert.deepEqual(JSON.parse(listed.stdout).gates.map((gate) => gate.gateId), ['G1', 'G2', 'G3'])
    const shown = jsonOf(assertStatus(await cli(directory, ['show', 'PT', '--json'], clock), 0))
    assert.deepEqual(shown.openGates.map((gate) => gate.gateId), ['G1', 'G2', 'G3'])
    const shownText = assertStatus(await cli(directory, ['show', 'PT'], clock), 0)
    assert.match(shownText.stdout, /^未回答 gate G1 \(T1\): Ship\? \[yes \/ no\]$/mu)
    assertStatus(await cli(directory, ['lease', 'renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    assertStatus(await cli(directory, doneArgs('T2', 'W2', 1, T1, BASE), clock), 0)
    assertStatus(await cli(directory, reopenArgs('T2', 'still blocked'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T2', 'W2', 1, T2, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T2', T2, BASE, 'needs_revision', 'R1'), clock), 0)
    const beforeBadAnswer = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateAnswerArgs('G1', 'maybe'), clock), 'invalid_gate_answer')
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeBadAnswer)
    assertStatus(await cli(directory, gateAnswerArgs('G1', 'yes'), clock), 0)
    const afterAnswer = stateOf(runtimeDb(directory))
    assert.equal(afterAnswer.gates.find((row) => row.gate_id === 'G1').answer, 'yes')
    assert.equal(afterAnswer.gates.find((row) => row.gate_id === 'G1').answered_by, 'user')
    assertRejected(await cli(directory, gateAnswerArgs('G1', 'yes'), clock), 'gate_already_answered')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterAnswer)
    assertRejected(await cli(directory, dispatchArgs('T1', 'W1'), clock), 'gate_open')
    assertStatus(await cli(directory, gateAnswerArgs('G3', 'yes'), clock), 0)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    await indexOk(directory, clock)
  })
  await withTempDir(async (directory) => {
    const missingJson = assertStatus(await cli(directory, ['gate', 'list', 'PT', '--json'], fixedClock(T0)), 0)
    assert.equal(jsonOf(missingJson).database, 'missing')
    const missing = assertStatus(await cli(directory, ['gate', 'list', 'PT'], fixedClock(T0)), 0)
    assert.match(missing.stdout, /没有运行数据库/u)
  })
})
test('Plan-scope gate, merge, and reopen commands return snapshot failures before opening a v3 database', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const dbPath = runtimeDb(directory)
    tamper(dbPath, "DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates; DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges; DROP TABLE merge_intents; DROP TABLE sync_run; DROP TABLE sync_state; DELETE FROM meta WHERE key = 'merge_rows_after_seq'; PRAGMA user_version = 3;")
    rmSync(join(directory, '.plan', 'PT.lock.json'))
    const beforeBytes = readFileSync(dbPath), gh = makeGh(prView())
    for (const args of [gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), gateAnswerArgs('G1', 'yes'), mergeArgs('T1', 12), reopenArgs('T1', 'x')]) {
      const failed = assertStatus(await cli(directory, args, clock, gh.gh), 2)
      assert.equal(jsonOf(failed).code, 'snapshot_missing')
      assert.equal(readFileSync(dbPath).equals(beforeBytes), true)
      assert.equal(stateOf(dbPath).version, 3)
      assert.equal(gh.state.mergeCalls, 0)
    }
  })
})
test('gate open and answer reject invalid options, credentials, wrong task holder, and repeat answers', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2')]))
    await acquirePlan(directory, clock)
    const plan = { session: 'S1', generation: 1 }
    for (const options of [[], ['only'], ['same', 'same'], ['ok', '']]) {
      const rejected = assertStatus(await cli(directory, gateOpenArgs({ plan, options }), clock), 1)
      assert.equal(jsonOf(rejected).code, 'invalid_request')
    }
    for (const args of [
      gateOpenArgs({ plan: null, task: null }),
      gateOpenArgs({ plan, task: { session: 'W1', generation: 1 } }),
      gateOpenArgs({ plan: null, task: { session: 'W1', generation: 1 } }),
    ]) {
      const rejected = assertStatus(await cli(directory, args, clock), 2)
      assert.equal(jsonOf(rejected).code, 'invalid_request')
    }
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, dispatchArgs('T2', 'W2'), clock), 0)
    const before = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateOpenArgs({ taskId: 'T2', task: { session: 'W1', generation: 1 } }), clock), 'lease_not_held')
    assertRejected(await cli(directory, gateOpenArgs({ taskId: 'T2', task: { session: 'W2', generation: 2 } }), clock), 'lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    const opened = assertStatus(await cli(directory, gateOpenArgs({ plan }), clock), 0)
    const gateId = jsonOf(opened).gateId
    const afterOpen = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateAnswerArgs(gateId, 'wrong'), clock), 'invalid_gate_answer')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterOpen)
    assertRejected(await cli(directory, gateAnswerArgs('G999', 'yes'), clock), 'gate_not_found')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterOpen)
    assertStatus(await cli(directory, gateAnswerArgs(gateId, 'yes'), clock), 0)
    const afterAnswer = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, gateAnswerArgs(gateId, 'no'), clock), 'gate_already_answered')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterAnswer)
  })
})
test('merge rejects every precondition without writing the database or calling gh merge', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T1, BASE), clock), 0)
    const gh = makeGh(prView())
    await assertMergeRejected(directory, clock, gh, 'task_not_merge_ready')
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    assertStatus(await cli(directory, ['lease', 'release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock), 0)
    const gh = makeGh(prView())
    await assertMergeRejected(directory, clock, gh, 'plan_lease_not_held')
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), clock), 0)
    const gh = makeGh(prView())
    const blocked = await assertMergeRejected(directory, clock, gh, 'gate_open')
    assert.deepEqual(jsonOf(blocked).details.gateIds, ['G1'])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    assertStatus(await cli(directory, gateOpenArgs({ taskId: 'T1', plan: { session: 'S1', generation: 1 } }), clock), 0)
    const gh = makeGh(prView())
    const blocked = await assertMergeRejected(directory, clock, gh, 'gate_open')
    assert.deepEqual(jsonOf(blocked).details.gateIds, ['G1'])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    tamper(runtimeDb(directory), "DROP TRIGGER reviews_no_update; UPDATE reviews SET verdict = 'needs_revision' WHERE task_id = 'T1' AND seq = 1;")
    const gh = makeGh(prView())
    await assertMergeRejected(directory, clock, gh, 'review_not_pass')
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const cases = [
      ['pr_not_open', prView({ state: 'CLOSED' }), mergeArgs('T1', 12)],
      ['pr_draft', prView({ isDraft: true }), mergeArgs('T1', 12)],
      ['pr_not_clean', prView({ mergeStateStatus: 'DIRTY' }), mergeArgs('T1', 12)],
      ['pr_base_mismatch', prView({ baseRefName: 'main' }), mergeArgs('T1', 12)],
      ['pr_head_mismatch', prView({ headRefOid: T2 }), mergeArgs('T1', 12)],
      ['pr_review_not_pass', prView({ reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T06:00:00.000Z' }] }), mergeArgs('T1', 12)],
      ['pr_review_missing', prView({ reviews: [{ state: 'COMMENTED', commit: { oid: T2 }, body: markerBody('pass', T2), submittedAt: '2026-12-26T06:00:00.000Z' }] }), mergeArgs('T1', 12)],
    ]
    for (const [code, view, args] of cases) {
      const gh = makeGh(view)
      await assertMergeRejected(directory, clock, gh, code, args)
      assert.deepEqual(gh.calls.filter((call) => call[1] === 'merge'), [])
    }
  })
})
test('merge recovery registers after registration failure, accepts an actually merged failed gh call, and rejects unmerged failures', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const { gh, state } = makeGh(prView())
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_merge BEFORE INSERT ON merges BEGIN SELECT RAISE(ABORT, 'injected merge failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 2)
    assert.match(failed.stderr, /injected merge failure/u)
    const failedState = stateOf(runtimeDb(directory))
    assert.deepEqual(withoutIntents(failedState), before)
    assert.equal(failedState.mergeIntents.length, 1)
    assert.equal(failedState.mergeIntents[0].task_id, 'T1')
    assert.equal(state.mergeCalls, 1)
    tamper(runtimeDb(directory), 'DROP TRIGGER fail_merge')
    const first = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 0)
    assert.equal(state.mergeCalls, 1)
    const after = stateOf(runtimeDb(directory))
    assert.equal(after.tasks[0].status, 'done')
    assert.equal(after.mergeIntents.length, 0)
    const replay = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 0)
    assert.deepEqual(jsonOf(replay), jsonOf(first))
    assert.deepEqual(stateOf(runtimeDb(directory)), after)
    assert.equal(state.mergeCalls, 1)
    const mismatch = assertRejected(await cli(directory, mergeArgs('T1', 13), clock, gh), 'merge_state_mismatch')
    assert.ok(mismatch)
    assert.deepEqual(stateOf(runtimeDb(directory)), after)
    finishTask(directory, tasks, 'T1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const gh = makeGh(prView(), {
      mergeResult: { status: 1, stdout: '', stderr: 'network failed' },
      onMerge: (state) => { state.pr = { ...state.pr, state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } } },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0)
    assert.equal(jsonOf(merged).status, 'done')
    assert.equal(gh.state.mergeCalls, 1)
    finishTask(directory, tasks, 'T1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
  })
  for (const mergeResult of [{ status: 1, stdout: '', stderr: 'network failed' }, { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } }]) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      await prepareMergeReady(directory, clock)
      const gh = makeGh(prView(), { mergeResult })
      const before = stateOf(runtimeDb(directory))
      const failed = await cli(directory, mergeArgs('T1', 12), clock, gh.gh)
      assert.equal(failed.status, 2, failed.stderr || failed.stdout)
      assert.equal(jsonOf(failed).code, mergeResult.error === undefined ? 'gh_failed' : 'gh_timeout')
      assert.deepEqual(stateOf(runtimeDb(directory)), before)
      assert.equal(gh.state.mergeCalls, 1)
    })
  }
})
test('Plan lease expiry during merge rejects registration and a reacquired lease finishes recovery', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    const base = makeGh(prView())
    const gh = (args) => { if (args[1] === 'view') clock.advance(61); return base.gh(args) }
    const before = stateOf(runtimeDb(directory))
    assertRejected(await cli(directory, mergeArgs('T1', 12), clock, gh), 'plan_lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    assert.equal(base.state.mergeCalls, 0)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const gh = makeGh(prView(), { onMerge: () => clock.advance(61) })
    const before = stateOf(runtimeDb(directory))
    const rejected = assertRejected(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 'plan_lease_not_held')
    assert.ok(rejected)
    const failedState = stateOf(runtimeDb(directory))
    assert.deepEqual(withoutIntents(failedState), before)
    assert.equal(failedState.mergeIntents.length, 1)
    assert.equal(gh.state.mergeCalls, 1)
    const reacquired = assertStatus(await cli(directory, ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--json'], clock), 0)
    assert.equal(jsonOf(reacquired).lease.generation, 2)
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12, 'S2', 2), clock, gh.gh), 0)
    assert.equal(jsonOf(merged).status, 'done')
    assert.equal(gh.state.mergeCalls, 1)
    finishTask(directory, tasks, 'T1', T1, clock.now())
    await refreshSnapshot(directory, clock, 'S2', 2)
    await indexOk(directory, clock)
  })
})
test('index rejects malformed gate rows for every gate check', async () => {
  const cases = [
    ['gate_id_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET gate_id = 'bad' WHERE gate_id = 'G1';"],
    ['gate_task_missing', "DROP TRIGGER gates_answer_once; UPDATE gates SET task_id = 'NOPE' WHERE gate_id = 'G1';"],
    ['gate_question_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET question = '' WHERE gate_id = 'G1';"],
    ['gate_options_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET options_json = '[\"a\"]' WHERE gate_id = 'G1';"],
    ['gate_options_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET options_json = 'not-json' WHERE gate_id = 'G1';"],
    ['gate_opened_by_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET opened_by = '' WHERE gate_id = 'G1';"],
    ['gate_timestamp_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET opened_at = 'bad' WHERE gate_id = 'G1';"],
    ['gate_answer_incomplete', "DROP TRIGGER gates_answer_once; UPDATE gates SET answer = 'yes' WHERE gate_id = 'G1';"],
    ['gate_answer_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET answer = 'bad', answered_by = 'u', answered_at = '2026-12-26T06:00:00.000Z' WHERE gate_id = 'G1';"],
    ['gate_answered_by_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET answer = 'yes', answered_by = '', answered_at = '2026-12-26T06:00:00.000Z' WHERE gate_id = 'G1';"],
    ['gate_timestamp_invalid', "DROP TRIGGER gates_answer_once; UPDATE gates SET answer = 'yes', answered_by = 'u', answered_at = 'bad' WHERE gate_id = 'G1';"],
  ]
  for (const [code, sql] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
      await acquirePlan(directory, clock)
      assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), clock), 0)
      tamper(runtimeDb(directory), sql)
      const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
      const codes = new Set(JSON.parse(failed.stdout).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${code}: got ${[...codes].join(', ')}`)
    })
  }
})
test('index rejects malformed merge rows and merge boundary metadata for every merge check', async () => {
  const cases = [
    ['merge_missing', 'DROP TRIGGER merges_no_delete; DELETE FROM merges;'],
    ['merge_task_invalid', "DROP TRIGGER merges_no_update; UPDATE merges SET task_id = '' WHERE task_id = 'T1';"],
    ['merge_submission_seq_invalid', 'PRAGMA ignore_check_constraints = ON; DROP TRIGGER merges_no_update; UPDATE merges SET submission_seq = 0;'],
    ['merge_submission_missing', 'DROP TRIGGER merges_no_update; UPDATE merges SET submission_seq = 2;'],
    ['merge_head_mismatch', `DROP TRIGGER merges_no_update; UPDATE merges SET head = '${T2}';`],
    ['merge_pr_invalid', 'PRAGMA ignore_check_constraints = ON; DROP TRIGGER merges_no_update; UPDATE merges SET pr = 0;'],
    ['merge_commit_invalid', "DROP TRIGGER merges_no_update; UPDATE merges SET merge_commit = 'bad';"],
    ['merge_commit_event_mismatch', `DROP TRIGGER merges_no_update; UPDATE merges SET merge_commit = '${T2}' WHERE task_id = 'T1';`],
    ['merge_timestamp_invalid', "DROP TRIGGER merges_no_update; UPDATE merges SET merged_at = 'bad';"],
    ['merge_event_missing', 'DROP TRIGGER merges_no_update; UPDATE merges SET merged_event_seq = 9999;'],
    ['merge_event_seq_invalid', 'DROP TRIGGER merges_no_update; UPDATE merges SET merged_event_seq = 9007199254740992;'],
    ['merge_event_mismatch', "DROP TRIGGER merges_no_update; UPDATE merges SET merged_event_seq = (SELECT seq FROM events WHERE type = 'task.status_changed' AND json_extract(payload, '$.to') = 'reported' LIMIT 1);"],
    ['merge_event_historical', "UPDATE meta SET value = (SELECT CAST(value AS INTEGER) + 1 FROM meta WHERE key = 'workflow_rows_after_seq') WHERE key = 'merge_rows_after_seq';"],
    ['merge_rows_after_seq_missing', "DELETE FROM meta WHERE key = 'merge_rows_after_seq';"],
    ['merge_rows_after_seq_invalid', "UPDATE meta SET value = 'bad' WHERE key = 'merge_rows_after_seq';"],
    ['merge_rows_after_seq_out_of_range', "UPDATE meta SET value = '9999' WHERE key = 'merge_rows_after_seq';"],
  ]
  for (const [code, sql] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      await prepareMergeReady(directory, clock)
      const gh = makeGh(prView())
      assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0)
      let actualSql = sql
      if (code === 'merge_event_historical') {
        const seq = stateOf(runtimeDb(directory)).merges[0].merged_event_seq
        actualSql = `UPDATE meta SET value = '${seq}' WHERE key = 'merge_rows_after_seq';`
      }
      tamper(runtimeDb(directory), actualSql)
      const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
      const codes = new Set(JSON.parse(failed.stdout).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${code}: got ${[...codes].join(', ')}`)
    })
  }
})
test('a v3 database upgrades to v5 with unchanged data and historical done events stay valid', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T1, BASE), clock), 0)
    assertStatus(await cli(directory, reviewArgs('T1', T1, BASE, 'pass', 'R1'), clock), 0)
    const dbPath = runtimeDb(directory)
    tamper(dbPath, `
      DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates;
      DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges;
      DROP TABLE merge_intents; DROP TABLE sync_run; DROP TABLE sync_state;
      DELETE FROM meta WHERE key = 'merge_rows_after_seq';
      PRAGMA user_version = 3;
    `)
    const before = stateOf(dbPath)
    assert.equal(before.version, 3)
    const upgraded = openStore(dbPath)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), 5)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM gates').get().count, 0)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM merges').get().count, 0)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM merge_intents').get().count, 0)
    } finally { upgraded.close() }
    const after = stateOf(dbPath)
    assert.equal(after.version, 5)
    assert.deepEqual({ ...after, version: 3, meta: after.meta.filter((row) => row.key !== 'merge_rows_after_seq') }, before)
    await indexOk(directory, clock)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    const dbPath = runtimeDb(directory)
    assertStatus(await cli(directory, mergeArgs('T1', 12), clock, makeGh(prView()).gh), 0)
    finishTask(directory, tasks, 'T1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    const doneSeq = stateOf(dbPath).events.at(-1).seq
    tamper(dbPath, `
      DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates;
      DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges;
      DROP TABLE merge_intents; DROP TABLE sync_run; DROP TABLE sync_state;
      DELETE FROM meta WHERE key = 'merge_rows_after_seq';
      PRAGMA user_version = 3;
    `)
    openStore(dbPath).close()
    await indexOk(directory, clock)
    const meta = new Map(readOnlyState(dbPath, (db) => db.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value])))
    assert.equal(meta.get('merge_rows_after_seq'), String(doneSeq))
  })
})
test('a mid-write failure rolls back gate, merge, and reopen commands', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const beforeOpen = stateOf(runtimeDb(directory))
    const failedOpen = assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 }, extra: ['--key', 'ko'] }), clock), 2)
    assert.match(failedOpen.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeOpen)
    tamper(runtimeDb(directory), 'DROP TRIGGER fail_log')
    assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 }, extra: ['--key', 'ko'] }), clock), 0)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const beforeAnswer = stateOf(runtimeDb(directory))
    const failedAnswer = assertStatus(await cli(directory, gateAnswerArgs('G1', 'yes', 'user', ['--key', 'ka']), clock), 2)
    assert.match(failedAnswer.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeAnswer)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12, 'S1', 1, ['--key', 'km']), clock, makeGh(prView()).gh), 2)
    assert.match(failed.stderr, /injected log failure/u)
    const failedState = stateOf(runtimeDb(directory))
    assert.deepEqual(withoutIntents(failedState), before)
    assert.equal(failedState.mergeIntents.length, 1)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    await acquirePlan(directory, clock)
    assertStatus(await cli(directory, dispatchArgs('T1', 'W1'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T1, BASE), clock), 0)
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, reopenArgs('T1', 'conflict', ['--key', 'kr']), clock), 2)
    assert.match(failed.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
  })
})
test('merge records an intent before merging, blocks gates and reopen during the merge, and consumes stored review evidence', async () => {
  const { openGate } = await import('../../tools/plan/gate.mjs')
  const { reopenTask } = await import('../../tools/plan/merge.mjs')
  await withMergeReady(async (directory, clock) => {
    const before = stateOf(runtimeDb(directory))
    const base = makeGh(prView())
    let opened = null
    const gh = (args) => {
      if (args[1] === 'view' && opened === null) opened = openGate(runtimeDb(directory), { planKey: 'PT', taskId: 'T1', question: 'Open during view?', options: ['yes', 'no'], session: 'W1', generation: 1, clock: clock.clock })
      return base.gh(args)
    }
    const rejected = assertRejected(await cli(directory, mergeArgs('T1', 12), clock, gh), 'gate_open')
    assert.deepEqual([opened.gateId, jsonOf(rejected).details.gateIds, base.state.mergeCalls], ['G1', ['G1'], 0])
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([after.gates.length, after.mergeIntents.length], [1, 0])
    assert.deepEqual({ ...after, gates: [] }, before)
  })
  await withMergeReady(async (directory, clock) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const attempts = []
    const attempt = (label, run) => { try { run(); attempts.push([label, 'opened']) } catch (error) { attempts.push([label, error.code]) } }
    const gh = makeGh(prView(), {
      onMerge: () => {
        const dbPath = runtimeDb(directory)
        attempt('taskGate', () => openGate(dbPath, { planKey: 'PT', taskId: 'T1', question: 'Q', options: ['a', 'b'], session: 'W1', generation: 1, clock: clock.clock }))
        attempt('planGate', () => openGate(dbPath, { planKey: 'PT', question: 'Q', options: ['a', 'b'], planSession: 'S1', planGeneration: 1, clock: clock.clock, snapshot, snapshotFailure: null }))
        attempt('reopen', () => reopenTask(dbPath, { planKey: 'PT', taskId: 'T1', reason: 'try', planSession: 'S1', planGeneration: 1, clock: clock.clock, snapshot, snapshotFailure: null }))
      },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0)
    assert.deepEqual(attempts, [['taskGate', 'merge_in_progress'], ['planGate', 'merge_in_progress'], ['reopen', 'merge_in_progress']])
    assert.deepEqual([jsonOf(merged).status, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 0])
  })
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView(), {
      onMerge: (state) => { state.pr = { ...state.pr, reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T09:00:00.000Z' }] } },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0)
    assert.deepEqual([jsonOf(merged).status, gh.state.mergeCalls, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 1, 0])
  })
})
test('a merge intent left after a crash reruns when the PR is open and is removed when checks fail', async () => {
  await withMergeReady(async (directory, clock) => {
    const base = makeGh(prView(), { mergeResult: { status: 1, stdout: '', stderr: 'network failed' } })
    let views = 0
    const flaky = (args) => {
      if (args[1] === 'view' && (views += 1) === 2) return { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } }
      return base.gh(args)
    }
    const before = stateOf(runtimeDb(directory)); const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, flaky), 2)
    assert.deepEqual([jsonOf(failed).code, base.state.mergeCalls], ['gh_failed', 1])
    const failedState = stateOf(runtimeDb(directory))
    assert.deepEqual([withoutIntents(failedState), failedState.mergeIntents.length], [before, 1])
    clock.advance(4)
    const working = makeGh(prView())
    const rerun = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, working.gh), 0)
    assert.deepEqual([jsonOf(rerun).status, working.state.mergeCalls, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 1, 0])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0); const beforeIntent = await leaveIntent(directory, clock)
    assert.equal(beforeIntent.mergeIntents.length, 1)
    clock.advance(4)
    const gh = makeGh(prView({ reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T09:00:00.000Z' }] }))
    assertRejected(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 'pr_review_not_pass')
    assert.deepEqual([gh.state.mergeCalls, stateOf(runtimeDb(directory))], [0, { ...beforeIntent, mergeIntents: [] }])
  })
})
test('manual merge registration uses the latest review submitted no later than mergedAt', async () => {
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView({ state: 'MERGED', mergedAt: '2026-12-26T07:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T06:00:00.000Z' }, { state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T07:30:00.000Z' }] }))
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0)
    assert.deepEqual([jsonOf(merged).status, gh.state.mergeCalls, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 0, 0])
    await indexWarning(directory, clock, undefined, 'finish_not_in_snapshot')
  })
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView({ state: 'MERGED', mergedAt: '2026-12-26T05:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T06:00:00.000Z' }] }))
    await assertMergeRejected(directory, clock, gh, 'pr_review_missing')
  })
})
test('an already registered merge with a new key records idempotency and replays or conflicts like the first key', async () => {
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView())
    const first = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0); assert.equal(gh.state.mergeCalls, 1)
    const firstState = stateOf(runtimeDb(directory))
    const keyed = assertStatus(await cli(directory, mergeArgs('T1', 12, 'S1', 1, ['--key', 'fresh']), clock, gh.gh), 0)
    assert.deepEqual(jsonOf(keyed), jsonOf(first))
    const keyedState = stateOf(runtimeDb(directory))
    assert.deepEqual({ ...keyedState, commandLog: [] }, { ...firstState, commandLog: [] })
    assert.deepEqual([keyedState.commandLog.length, keyedState.commandLog.at(-1).idempotency_key, keyedState.commandLog.at(-1).command], [firstState.commandLog.length + 1, 'fresh', 'merge'])
    const replay = assertStatus(await cli(directory, mergeArgs('T1', 12, 'S1', 1, ['--key', 'fresh']), clock, gh.gh), 0)
    assert.deepEqual([jsonOf(replay), stateOf(runtimeDb(directory))], [jsonOf(keyed), keyedState])
    assertRejected(await cli(directory, mergeArgs('T1', 13, 'S1', 1, ['--key', 'fresh']), clock, gh.gh), 'idempotency_conflict')
    assert.deepEqual(stateOf(runtimeDb(directory)), keyedState)
    assertRejected(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 }, extra: ['--key', 'fresh'] }), clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(runtimeDb(directory)), keyedState)
  })
})
test('a failed merge command that leaves the PR unmerged keeps exit code 2 and reports head changes in details', async () => {
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView(), {
      mergeResult: { status: 1, stdout: '', stderr: 'head moved' },
      onMerge: (state) => { state.pr = { ...state.pr, headRefOid: T2 } },
    })
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 2)
    const payload = jsonOf(failed)
    assert.deepEqual([payload.code, payload.details.expectedHead, payload.details.actualHead, payload.details.headChanged], ['gh_failed', T1, T2, true])
    assert.deepEqual([gh.state.mergeCalls, stateOf(runtimeDb(directory))], [1, before])
  })
})
test('merge, reopen, and gate reject a missing runtime database without creating it', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const gh = makeGh(prView())
    const commands = [mergeArgs('T1', 12), reopenArgs('T1', 'x'), gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), gateOpenArgs({ taskId: 'T1', task: { session: 'W1', generation: 1 } }), gateAnswerArgs('G1', 'yes')]
    for (const args of commands) {
      assertRejected(await cli(directory, args, clock, gh.gh), 'snapshot_not_registered')
      assert.equal(existsSync(runtimeDb(directory)) || existsSync(join(directory, '.dsh-cowork')), false)
    }
    assert.equal(gh.state.mergeCalls, 0)
  })
})
test('index checks review event attribution between submissions and keeps legal review gaps valid', async () => {
  await withMergeReady(async (directory, clock) => {
    const reported = stateOf(runtimeDb(directory)).submissions[0].reported_event_seq
    tamper(runtimeDb(directory), `DROP TRIGGER reviews_no_update; UPDATE reviews SET recorded_event_seq = ${reported} WHERE task_id = 'T1' AND seq = 1;`)
    const codes = new Set(JSON.parse(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1).stdout).issues.map((issue) => issue.code))
    assert.ok(codes.has('review_event_before_submission'), [...codes].join(', '))
  })
  await withMergeReady(async (directory, clock) => {
    assertStatus(await cli(directory, reopenArgs('T1', 'second'), clock), 0)
    assertStatus(await cli(directory, doneArgs('T1', 'W1', 1, T2, BASE), clock), 0)
    await indexOk(directory, clock)
    assertStatus(await cli(directory, reviewArgs('T1', T2, BASE, 'pass', 'R1'), clock), 0)
    const state = stateOf(runtimeDb(directory))
    const next = state.submissions.find((row) => row.seq === 2).reported_event_seq
    const review2Seq = state.reviews.find((row) => row.seq === 2).recorded_event_seq; assert.ok(review2Seq >= next)
    tamper(runtimeDb(directory), `DROP TRIGGER reviews_no_update; UPDATE reviews SET recorded_event_seq = ${review2Seq} WHERE task_id = 'T1' AND seq = 1;`)
    const codes = new Set(JSON.parse(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1).stdout).issues.map((issue) => issue.code))
    assert.ok(codes.has('review_event_after_next_submission'), [...codes].join(', '))
  })
})
test('index validates merge intent rows and warns while a merge intent is pending', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0); assert.equal((await leaveIntent(directory, clock)).mergeIntents.length, 1)
    await indexWarning(directory, clock, undefined, 'merge_in_progress')
  })
  const cases = [
    ['merge_intent_task_status_invalid', "UPDATE task_state SET status = 'running' WHERE task_id = 'T1';"],
    ['merge_intent_pr_invalid', 'PRAGMA ignore_check_constraints = ON; UPDATE merge_intents SET pr = 0 WHERE task_id = \'T1\';'],
    ['merge_intent_head_invalid', "UPDATE merge_intents SET head = 'bad' WHERE task_id = 'T1';"],
    ['merge_intent_head_mismatch', `UPDATE merge_intents SET head = '${T2}' WHERE task_id = 'T1';`],
    ['merge_intent_marker_invalid', "UPDATE merge_intents SET review_marker = 'not-json' WHERE task_id = 'T1';"],
    ['merge_intent_submitted_at_invalid', "UPDATE merge_intents SET review_submitted_at = 'bad' WHERE task_id = 'T1';"],
    ['merge_intent_plan_session_invalid', "UPDATE merge_intents SET plan_session = '' WHERE task_id = 'T1';"],
    ['merge_intent_started_at_invalid', "UPDATE merge_intents SET started_at = 'bad' WHERE task_id = 'T1';"],
    ['merge_intent_task_missing', "UPDATE merge_intents SET task_id = 'NOPE' WHERE task_id = 'T1';"],
  ]
  for (const [code, sql] of cases) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0); await leaveIntent(directory, clock)
      tamper(runtimeDb(directory), sql)
      const codes = new Set(JSON.parse(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1).stdout).issues.map((issue) => issue.code))
      assert.ok(codes.has(code), `${code}: got ${[...codes].join(', ')}`)
    })
  }
})
test('fault injection rolls back intent write and intent delete transactions', async () => {
  await withMergeReady(async (directory, clock) => {
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_intent BEFORE INSERT ON merge_intents BEGIN SELECT RAISE(ABORT, 'injected intent failure'); END")
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView())
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 2)
    assert.match(failed.stderr, /injected intent failure/u)
    assert.deepEqual([stateOf(runtimeDb(directory)), gh.state.mergeCalls], [before, 0])
  })
  await withMergeReady(async (directory, clock) => {
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_intent_delete BEFORE DELETE ON merge_intents BEGIN SELECT RAISE(ABORT, 'injected intent delete'); END")
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView(), { mergeResult: { status: 1, stdout: '', stderr: 'network failed' } })
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 2)
    const payload = jsonOf(failed)
    assert.deepEqual([payload.code, gh.state.mergeCalls, payload.details.cleanupError.message.includes('injected intent delete')], ['gh_failed', 1, true])
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([withoutIntents(after), after.mergeIntents.length], [before, 1])
  })
})
test('a concurrent merge caller cannot delete an active intent or open gates', async () => {
  const { openGate } = await import('../../tools/plan/gate.mjs')
  const { mergeTask } = await import('../../tools/plan/merge.mjs')
  const snapshot = snapshotWith([snapshotTask('T1')])
  const runScenario = async (mode) => {
    await withMergeReady(async (directory, clock) => {
      const captures = {}
      const capture = (name, run) => { try { run() } catch (error) { captures[name] = error } }
      let fake
      fake = makeGh(prView(), {
        onMerge: (state) => {
          if (mode === 'repeat-unknown') state.pr = { ...state.pr, state: 'UNKNOWN' }
          const overrides = mode === 'no-lease' ? { planSession: 'S9' }
            : mode === 'pr-mismatch' ? { pr: 13 } : { gh: fake.gh }
          capture('second', () => mergeTask(runtimeDb(directory), {
            planKey: 'PT', taskId: 'T1', pr: 12, planSession: 'S1', planGeneration: 1,
            clock: clock.clock, snapshot, snapshotFailure: null, idempotencyKey: null,
            gh: () => { throw new Error('unexpected gh call') }, ...overrides,
          }))
          capture('gate', () => openGate(runtimeDb(directory), {
            planKey: 'PT', question: 'Q', options: ['a', 'b'], planSession: 'S1', planGeneration: 1,
            clock: clock.clock, snapshot, snapshotFailure: null,
          }))
        },
      })
      const first = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, fake.gh), 0)
      assert.deepEqual([jsonOf(first).status, fake.state.mergeCalls, captures.gate?.code, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 1, 'merge_in_progress', 0])
      assert.equal(captures.second.code, mode === 'no-lease' ? 'plan_lease_not_held' : 'merge_in_progress')
      if (mode === 'pr-mismatch') assert.deepEqual([captures.second.details.pr, captures.second.details.head], [12, T1])
      if (mode === 'repeat-unknown') assert.equal(captures.second.details.retryAt, '2026-12-26T06:03:00.000Z')
    })
  }
  for (const mode of ['no-lease', 'pr-mismatch', 'repeat-unknown']) await runScenario(mode)
})
test('an active merge intent rejects reruns until the three-minute takeover window passes', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await leaveIntent(directory, clock)
    clock.advance(3)
    const active = await assertMergeRejected(directory, clock, makeGh(prView()), 'merge_in_progress')
    assert.match(jsonOf(active).message, /后重跑 merge/u)
    assert.equal(jsonOf(active).details.retryAt, '2026-12-26T06:03:00.000Z')
    clock.advance(0.001)
    const working = makeGh(prView())
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, working.gh), 0)
    assert.deepEqual([jsonOf(merged).status, working.state.mergeCalls, stateOf(runtimeDb(directory)).mergeIntents.length], ['done', 1, 0])
  })
})
test('intent deletion revalidates the Plan lease and exact intent identity', async () => {
  await withMergeReady(async (directory, clock) => {
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView(), { mergeResult: { status: 1, stdout: '', stderr: 'failed' }, onMerge: () => clock.advance(61) })
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 2)
    const after = stateOf(runtimeDb(directory))
    assert.equal(jsonOf(failed).code, 'gh_failed')
    assert.deepEqual([gh.state.mergeCalls, after.mergeIntents.length, withoutIntents(after)], [1, 1, before])
  })
  await withMergeReady(async (directory, clock) => {
    const before = stateOf(runtimeDb(directory))
    const gh = makeGh(prView(), {
      mergeResult: { status: 1, stdout: '', stderr: 'failed' },
      onMerge: () => { tamper(runtimeDb(directory), "UPDATE merge_intents SET intent_id = 'other-intent' WHERE task_id = 'T1'") },
    })
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 2)
    const after = stateOf(runtimeDb(directory))
    assert.equal(jsonOf(failed).code, 'gh_failed')
    assert.deepEqual([gh.state.mergeCalls, after.mergeIntents.length, after.mergeIntents[0].intent_id, withoutIntents(after)], [1, 1, 'other-intent', before])
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const before = await leaveIntent(directory, clock)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1', { title: 'Changed' })]))
    const gh = makeGh(prView())
    assertRejected(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 'snapshot_conflict')
    assert.deepEqual([gh.state.mergeCalls, stateOf(runtimeDb(directory))], [0, before])
  })
})
test('registration falls back to the merged-PR rule when the intent is missing or replaced', async () => {
  const { openGate } = await import('../../tools/plan/gate.mjs')
  await withMergeReady(async (directory, clock) => {
    const gh = makeGh(prView(), {
      onMerge: (state) => {
        state.pr = {
          ...state.pr,
          reviews: [
            { state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T05:00:00.000Z' },
            { state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('needs_revision', T1), submittedAt: '2026-12-26T06:30:00.000Z' },
          ],
        }
        tamper(runtimeDb(directory), "UPDATE merge_intents SET intent_id = 'replaced-intent' WHERE task_id = 'T1'")
      },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0)
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([jsonOf(merged).status, after.mergeIntents.length], ['done', 0])
  })
  await withMergeReady(async (directory, clock) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    let gateError = null
    const gh = makeGh(prView(), {
      onMerge: () => {
        tamper(runtimeDb(directory), "DELETE FROM merge_intents WHERE task_id = 'T1'")
        try {
          openGate(runtimeDb(directory), {
            planKey: 'PT', question: 'Gate?', options: ['yes', 'no'],
            planSession: 'S1', planGeneration: 1, clock: clock.clock, snapshot, snapshotFailure: null,
          })
        } catch (error) {
          gateError = error.code
        }
      },
    })
    assertRejected(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 'gate_open')
    const after = stateOf(runtimeDb(directory))
    assert.deepEqual([gateError, gh.state.mergeCalls, after.tasks[0].status, after.gates.length, after.merges.length, after.mergeIntents.length], [null, 1, 'merge_ready', 1, 0, 0])
  })
})
test('an interleaved stale merge rerun finishes with the same result and cleans the intent', async () => {
  const { mergeTask } = await import('../../tools/plan/merge.mjs')
  await withMergeReady(async (directory, clock) => {
    const dbPath = runtimeDb(directory)
    const snapshot = snapshotWith([snapshotTask('T1')])
    let pr = prView()
    let mergeCalls = 0
    let secondResult = null
    let updatedIntent = null
    const fakeSecond = (args) => {
      if (args[1] === 'view') return { status: 0, stdout: JSON.stringify(pr), stderr: '' }
      mergeCalls += 1
      updatedIntent = stateOf(dbPath).mergeIntents[0]
      pr = { ...pr, state: 'MERGED', mergedAt: '2026-12-26T06:04:00.000Z', mergeCommit: { oid: MERGE_COMMIT } }
      return { status: 0, stdout: '', stderr: '' }
    }
    const fakeFirst = (args) => {
      if (args[1] === 'view') return { status: 0, stdout: JSON.stringify(pr), stderr: '' }
      mergeCalls += 1
      clock.advance(4)
      secondResult = mergeTask(dbPath, {
        planKey: 'PT', taskId: 'T1', pr: 12, planSession: 'S1', planGeneration: 1,
        clock: clock.clock, snapshot, snapshotFailure: null, idempotencyKey: null, gh: fakeSecond,
      })
      return { status: 0, stdout: '', stderr: '' }
    }
    const firstResult = mergeTask(dbPath, {
      planKey: 'PT', taskId: 'T1', pr: 12, planSession: 'S1', planGeneration: 1,
      clock: clock.clock, snapshot, snapshotFailure: null, idempotencyKey: null, gh: fakeFirst,
    })
    const after = stateOf(dbPath)
    assert.deepEqual(secondResult, firstResult)
    assert.equal(updatedIntent?.started_at, '2026-12-26T06:04:00.000Z')
    assert.deepEqual([firstResult.status, mergeCalls, after.mergeIntents.length, after.tasks[0].status], ['done', 2, 0, 'done'])
    finishTask(directory, [snapshotTask('T1')], 'T1', T1, clock.now())
    await refreshSnapshot(directory, clock)
    await indexOk(directory, clock)
    assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), clock), 0)
  })
})
test('a done Task with a merge intent fails index and the done registration branch removes it', async () => {
  const marker = canonicalJson({ markerVersion: 'v2', headSha: T1, baseSha: BASE, diffSha: DIFF, verdict: 'pass', reviewer: 'R1', model: 'gpt-test' })
  const insertIntent = (dbPath) => tamper(dbPath, `INSERT INTO merge_intents (task_id, intent_id, pr, head, review_marker, review_submitted_at, plan_session, started_at) VALUES ('T1', 'intent-test', 12, '${T1}', '${marker}', '2026-12-26T06:00:00.000Z', 'S1', '2026-12-26T06:01:00.000Z')`)
  await withMergeReady(async (directory, clock) => {
    const dbPath = runtimeDb(directory)
    assertStatus(await cli(directory, mergeArgs('T1', 12), clock, makeGh(prView()).gh), 0)
    insertIntent(dbPath)
    const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
    assert.ok(JSON.parse(failed.stdout).issues.some((issue) => issue.code === 'merge_intent_task_status_invalid'))
  })
  await withMergeReady(async (directory, clock) => {
    const dbPath = runtimeDb(directory)
    const first = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, makeGh(prView()).gh), 0)
    tamper(dbPath, "UPDATE task_state SET status = 'merge_ready' WHERE task_id = 'T1'")
    insertIntent(dbPath)
    const gh = makeGh(prView({ state: 'MERGED', mergedAt: '2026-12-26T07:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT }, reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T06:00:00.000Z' }] }))
    let switched = false
    const ghWithDone = (args) => {
      if (args[1] === 'view' && !switched) {
        switched = true
        tamper(dbPath, "UPDATE task_state SET status = 'done' WHERE task_id = 'T1'")
      }
      return gh.gh(args)
    }
    const replay = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, ghWithDone), 0)
    const after = stateOf(dbPath)
    assert.deepEqual([jsonOf(replay), after.mergeIntents.length, after.tasks[0].status], [jsonOf(first), 0, 'done'])
  })
})
