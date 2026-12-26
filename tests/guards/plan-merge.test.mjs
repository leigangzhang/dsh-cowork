import '../support/ts-hook.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { snapshotChecksum } from '../../tools/plan/snapshot.mjs'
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
  const updated = tasks.map((task) => (task.key === taskId ? { ...task, finish: { at, by: 'hook', headSha: head } } : task))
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
    }
  })
}
function tamper(dbPath, sql) {
  const raw = new Database(dbPath)
  try { raw.exec(sql) } finally { raw.close() }
}
async function indexOk(directory, clock, gh) {
  const result = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock, gh), 0)
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, key: 'PT', issues: [] })
}
async function acquirePlan(directory, clock, session = 'S1', generation = null) {
  const args = ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', session, '--json']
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
    finishTask(directory, tasks, 'T1', T1, clock.now())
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
    finishTask(directory, tasks, 'T1', T3, clock.now())
    const { gh } = makeGh(prView({
      headRefOid: T3,
      reviews: [{ state: 'COMMENTED', commit: { oid: T3 }, body: markerBody('pass', T3), submittedAt: '2026-12-26T06:00:00.000Z' }],
    }))
    assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 0)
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
    tamper(dbPath, "DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates; DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges; DELETE FROM meta WHERE key = 'merge_rows_after_seq'; PRAGMA user_version = 3;")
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
    finishTask(directory, tasks, 'T1', T1, clock.now())
    const { gh, state } = makeGh(prView())
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_merge BEFORE INSERT ON merges BEGIN SELECT RAISE(ABORT, 'injected merge failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 2)
    assert.match(failed.stderr, /injected merge failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    assert.equal(state.mergeCalls, 1)
    tamper(runtimeDb(directory), 'DROP TRIGGER fail_merge')
    const first = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 0)
    assert.equal(state.mergeCalls, 1)
    const after = stateOf(runtimeDb(directory))
    assert.equal(after.tasks[0].status, 'done')
    await indexOk(directory, clock)
    const replay = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh), 0)
    assert.deepEqual(jsonOf(replay), jsonOf(first))
    assert.deepEqual(stateOf(runtimeDb(directory)), after)
    assert.equal(state.mergeCalls, 1)
    const mismatch = assertRejected(await cli(directory, mergeArgs('T1', 13), clock, gh), 'merge_state_mismatch')
    assert.ok(mismatch)
    assert.deepEqual(stateOf(runtimeDb(directory)), after)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    finishTask(directory, tasks, 'T1', T1, clock.now())
    const gh = makeGh(prView(), {
      mergeResult: { status: 1, stdout: '', stderr: 'network failed' },
      onMerge: (state) => { state.pr = { ...state.pr, state: 'MERGED', mergedAt: '2026-12-26T06:00:00.000Z', mergeCommit: { oid: MERGE_COMMIT } } },
    })
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 0)
    assert.equal(jsonOf(merged).status, 'done')
    assert.equal(gh.state.mergeCalls, 1)
    await indexOk(directory, clock)
  })
  for (const mergeResult of [{ status: 1, stdout: '', stderr: 'network failed' }, { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } }]) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      const { tasks } = await prepareMergeReady(directory, clock)
      finishTask(directory, tasks, 'T1', T1, clock.now())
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
    finishTask(directory, tasks, 'T1', T1, clock.now())
    const gh = makeGh(prView(), { onMerge: () => clock.advance(61) })
    const before = stateOf(runtimeDb(directory))
    const rejected = assertRejected(await cli(directory, mergeArgs('T1', 12), clock, gh.gh), 'plan_lease_not_held')
    assert.ok(rejected)
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    assert.equal(gh.state.mergeCalls, 1)
    const reacquired = assertStatus(await cli(directory, ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--json'], clock), 0)
    assert.equal(jsonOf(reacquired).lease.generation, 2)
    const merged = assertStatus(await cli(directory, mergeArgs('T1', 12, 'S2', 2), clock, gh.gh), 0)
    assert.equal(jsonOf(merged).status, 'done')
    assert.equal(gh.state.mergeCalls, 1)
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
      const { tasks } = await prepareMergeReady(directory, clock)
      finishTask(directory, tasks, 'T1', T1, clock.now())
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
test('a v3 database upgrades to v4 with unchanged data and historical done events stay valid', async () => {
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
      DELETE FROM meta WHERE key = 'merge_rows_after_seq';
      PRAGMA user_version = 3;
    `)
    const before = stateOf(dbPath)
    assert.equal(before.version, 3)
    const upgraded = openStore(dbPath)
    try {
      assert.equal(upgraded.pragma('user_version', { simple: true }), 4)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM gates').get().count, 0)
      assert.equal(upgraded.prepare('SELECT COUNT(*) AS count FROM merges').get().count, 0)
    } finally { upgraded.close() }
    const after = stateOf(dbPath)
    assert.equal(after.version, 4)
    assert.deepEqual({ ...after, version: 3, meta: after.meta.filter((row) => row.key !== 'merge_rows_after_seq') }, before)
    await indexOk(directory, clock)
  })
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const { tasks } = await prepareMergeReady(directory, clock)
    finishTask(directory, tasks, 'T1', T1, clock.now())
    const dbPath = runtimeDb(directory)
    assertStatus(await cli(directory, mergeArgs('T1', 12), clock, makeGh(prView()).gh), 0)
    const doneSeq = stateOf(dbPath).events.at(-1).seq
    tamper(dbPath, `
      DROP TRIGGER gates_answer_once; DROP TRIGGER gates_no_delete; DROP TABLE gates;
      DROP TRIGGER merges_no_update; DROP TRIGGER merges_no_delete; DROP TABLE merges;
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
    const { tasks } = await prepareMergeReady(directory, clock)
    finishTask(directory, tasks, 'T1', T1, clock.now())
    tamper(runtimeDb(directory), "CREATE TRIGGER fail_log BEFORE INSERT ON command_log BEGIN SELECT RAISE(ABORT, 'injected log failure'); END")
    const before = stateOf(runtimeDb(directory))
    const failed = assertStatus(await cli(directory, mergeArgs('T1', 12, 'S1', 1, ['--key', 'km']), clock, makeGh(prView()).gh), 2)
    assert.match(failed.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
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
