import '../support/ts-hook.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { canonicalJson, finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { openReadOnlyStore, openStore } from '../../tools/plan/store.mjs'
export const T0 = Date.parse('2026-12-26T06:00:00.000Z')
export const T1 = 'a'.repeat(40), T2 = 'c'.repeat(40), T3 = 'e'.repeat(40)
export const BASE = 'b'.repeat(40), MERGE_COMMIT = 'f'.repeat(40), DIFF = 'd'.repeat(64)
export function fixedClock(startMs) {
  let current = startMs
  return { clock: () => new Date(current), advance(minutes) { current += minutes * 60_000 }, now() { return new Date(current).toISOString() } }
}
export function snapshotTask(key, overrides = {}) {
  return {
    key, title: `Task ${key}`, brief: 'Do the thing', dependsOn: [], scope: [], outOfScope: [],
    dimension: 'structure', acceptance: ['done'], sensitivity: 'low', resources: [], approval: null, finish: null, ...overrides,
  }
}
export function snapshotWith(tasks) {
  const body = {
    schemaVersion: 1, key: 'PT', title: 'Plan gate merge', goal: 'Gate and merge writes',
    source: { kind: 'itsaplan', project: 'proj', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z' },
    approval: null, tasks,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}
export function writeSnapshot(directory, snapshot) {
  mkdirSync(join(directory, '.plan'), { recursive: true })
  writeFileSync(join(directory, '.plan', `${snapshot.key}.lock.json`), `${JSON.stringify(snapshot, null, 2)}\n`)
}
export function finishTask(directory, tasks, taskId, head, at) {
  const updated = tasks.map((task) => {
    if (task.key !== taskId) return task
    const fields = { at, by: 'hook', headSha: head }
    return { ...task, finish: { ...fields, checksum: finishChecksum('PT', taskId, fields) } }
  })
  writeSnapshot(directory, snapshotWith(updated))
}
export const runtimeDb = (directory) => join(directory, '.dsh-cowork', 'plan', 'PT.db')
export async function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-merge-'))
  try { return await run(directory) } finally { rmSync(directory, { recursive: true, force: true }) }
}
export async function runCli(directory, args, clock, gh) {
  let stdout = '', stderr = ''
  const status = await runPlanCli(args, {
    cwd: directory, stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } },
    resolveCheckoutRoot: (root) => root, clock, gh, git: gh?.git ?? fakeGit,
  })
  return { status, stdout, stderr }
}
export const cli = (directory, args, clock, gh) => runCli(directory, args, clock.clock, gh)
export const jsonOf = (result) => JSON.parse(result.stdout)
export function assertStatus(result, status) {
  assert.equal(result.status, status, result.stderr || result.stdout)
  return result
}
export function assertRejected(result, code) {
  assertStatus(result, 1)
  assert.equal(jsonOf(result).code, code)
  return result
}
export function readOnlyState(dbPath, collect) {
  const db = openReadOnlyStore(dbPath)
  try { return collect(db) } finally { db.close() }
}
export function stateOf(dbPath) {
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
export function withoutIntents(state) { return { ...state, mergeIntents: [] } }
export function tamper(dbPath, sql) {
  const raw = new Database(dbPath)
  try { raw.exec(sql) } finally { raw.close() }
}
export async function indexOk(directory, clock, gh) {
  const result = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock, gh), 0)
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, key: 'PT', issues: [] })
}
export async function indexWarning(directory, clock, gh, code) {
  const payload = jsonOf(assertStatus(await cli(directory, ['index', 'PT', '--json'], clock, gh), 0))
  assert.equal(payload.ok, true)
  assert.deepEqual(payload.issues.map((issue) => [issue.severity, issue.code]), [['warning', code]])
  return payload
}
export async function acquirePlan(directory, clock, session = 'S1', generation = null) {
  const args = ['lease', 'acquire', 'PT', '--scope', 'plan', '--session', session, '--json']
  return assertStatus(await cli(directory, args, clock), 0)
}
export async function refreshSnapshot(directory, clock, session = 'S1', generation = 1) {
  const args = ['lease', 'renew', 'PT', '--scope', 'plan', '--session', session, '--generation', String(generation), '--json']
  return assertStatus(await cli(directory, args, clock), 0)
}
export const dispatchArgs = (taskId, session, extra = []) => ['dispatch', 'PT', '--task', taskId, '--session', session, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
export const doneArgs = (taskId, session, generation, head, base, extra = []) => ['done', 'PT', '--task', taskId, '--session', session, '--generation', String(generation), '--head', head, '--base', base, ...extra, '--json']
export const reviewArgs = (taskId, head, base, verdict, reviewer, extra = []) => ['review', 'PT', '--task', taskId, '--head', head, '--base', base, '--verdict', verdict, '--model', 'gpt-test', '--reviewer-session', reviewer, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
export const mergeArgs = (taskId, pr, session = 'S1', generation = 1, extra = []) => ['merge', 'PT', '--task', taskId, '--pr', String(pr), '--plan-session', session, '--plan-generation', String(generation), ...extra, '--json']
export const reopenArgs = (taskId, reason, extra = []) => ['reopen', 'PT', '--task', taskId, '--reason', reason, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
export const gateOpenArgs = ({ taskId = null, question = 'Ship?', options = ['yes', 'no'], plan = null, task = null, extra = [] }) => {
  const args = ['gate', 'open', 'PT']
  if (taskId !== null) args.push('--task', taskId)
  args.push('--question', question)
  for (const option of options) args.push('--option', option)
  if (plan !== null) args.push('--plan-session', plan.session, '--plan-generation', String(plan.generation))
  if (task !== null) args.push('--session', task.session, '--generation', String(task.generation))
  args.push(...extra, '--json')
  return args
}
export const gateAnswerArgs = (gateId, answer, by = 'user', extra = []) => ['gate', 'answer', 'PT', '--gate', gateId, '--answer', answer, '--by', by, '--plan-session', 'S1', '--plan-generation', '1', ...extra, '--json']
export function markerBody(verdict, head, base = BASE) {
  return `<!-- review-verdict:v2 head=${head} base=${base} diffSha=${DIFF} verdict=${verdict} reviewer=agentteam model=gpt-test -->`
}
export function prView(overrides = {}) {
  return {
    number: 12, headRefName: 'task/PT-1-example', isCrossRepository: false,
    headRepository: { name: 'project' }, headRepositoryOwner: { login: 'test' },
    state: 'OPEN', isDraft: false, mergeStateStatus: 'CLEAN', baseRefName: 'plan/PT-tooling',
    headRefOid: T1, mergedAt: null, mergeCommit: null,
    reviews: [{ state: 'COMMENTED', commit: { oid: T1 }, body: markerBody('pass', T1), submittedAt: '2026-12-26T06:00:00.000Z' }],
    ...overrides,
  }
}
export function makeGh(initial, { mergeResult = { status: 0, stdout: '', stderr: '' }, mergeCommit = MERGE_COMMIT, onMerge = null } = {}) {
  const state = { pr: JSON.parse(JSON.stringify(initial)), mergeCalls: 0, viewCalls: 0 }
  const calls = []
  const gh = (args) => {
    calls.push(args)
    if (args[0] === 'api') return fakeApi(args, state)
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
  gh.git = args => fakeGit(args, state.pr.headRefOid)
  return { gh, calls, state }
}
export async function prepareMergeReady(directory, clock, {
  tasks = [snapshotTask('PT-1')], taskId = 'PT-1', session = 'W1', head = T1, base = BASE,
} = {}) {
  writeSnapshot(directory, snapshotWith(tasks))
  await acquirePlan(directory, clock)
  assertStatus(await cli(directory, dispatchArgs(taskId, session), clock), 0)
  assertStatus(await cli(directory, doneArgs(taskId, session, 1, head, base), clock), 0)
  assertStatus(await cli(directory, reviewArgs(taskId, head, base, 'pass', 'R1'), clock), 0)
  return { tasks, head, base }
}
export async function assertMergeRejected(directory, clock, gh, code, args = mergeArgs('PT-1', 12)) {
  const before = stateOf(runtimeDb(directory))
  const rejected = assertRejected(await cli(directory, args, clock, gh.gh), code)
  assert.deepEqual(stateOf(runtimeDb(directory)), before)
  assert.equal(gh.state.mergeCalls, 0)
  return rejected
}
export async function withMergeReady(run) {
  return await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    await prepareMergeReady(directory, clock)
    return await run(directory, clock)
  })
}
export async function leaveIntent(directory, clock) {
  await prepareMergeReady(directory, clock)
  const base = makeGh(prView(), { mergeResult: { status: 1, stdout: '', stderr: 'network failed' } })
  let views = 0
  const gh = (args) => {
    if (args[1] === 'view' && (views += 1) === 2) return { status: null, stdout: '', stderr: '', error: { code: 'ETIMEDOUT' } }
    return base.gh(args)
  }
  const failed = assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh), 2)
  assert.equal(jsonOf(failed).code, 'gh_failed')
  return stateOf(runtimeDb(directory))
}

// Build the old schema on a temporary database, including its original triggers.
export function legacyStore(db, version) {
  const current = db.pragma('user_version', { simple: true })
  if (current >= 7 && version < 7) db.exec('DROP TABLE inbox_state')
  if (current >= 6 && version < 6) {
    for (const table of ['merge_intents', 'merges']) {
      db.exec(`DROP TRIGGER ${table}_require_binding; ALTER TABLE ${table} DROP COLUMN binding`)
    }
  }
  if (version === 4) db.exec('DROP TABLE sync_state; DROP TABLE sync_run')
  db.pragma(`user_version = ${version}`)
}

export function fakeGit(args, head = T1) {
  const command = args[2]
  const values = {
    remote: 'https://github.com/test/project.git',
    'for-each-ref': 'refs/remotes/origin/plan/PT-tooling',
    'rev-list': args.includes('--parents') ? [MERGE_COMMIT, BASE, head].join(' ') : ['9'.repeat(40), MERGE_COMMIT, BASE].join('\n'),
  }
  return { status: 0, stdout: values[command] }
}

function fakePull(pr, repo, sha) {
  return {
    number: pr.number, state: pr.state === 'OPEN' ? 'open' : 'closed',
    merged: pr.state === 'MERGED', merged_at: pr.mergedAt,
    base: { repo, ref: pr.baseRefName }, head: { repo, ref: pr.headRefName, sha: pr.headRefOid },
    merge_commit_sha: sha,
  }
}

export function fakeApi(args, state) {
  const path = args.at(-1)
  const repo = { id: 42, full_name: 'test/project' }
  const pr = state.pr
  const sha = state.restSha ?? pr.mergeCommit?.oid ?? null
  let data
  if (path === 'repos/test/project') data = repo
  else if (path.includes('/pulls/')) data = fakePull(pr, repo, sha)
  else if (path.includes('/check-runs')) data = {
    total_count: 1, check_runs: [{ name: 'pr-gate', head_sha: pr.headRefOid, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }],
  }
  else if (path.includes('/git/ref/')) data = { ref: 'refs/heads/' + pr.baseRefName, object: { sha: '9'.repeat(40), type: 'commit' } }
  else if (path.includes('/commits/')) data = { sha, parents: [{ sha: BASE }, { sha: pr.headRefOid }] }
  else throw new Error('unexpected API path')
  return { status: 0, stdout: JSON.stringify(data) }
}

async function assertIndexFailure(directory, clock, code, sql) {
  tamper(runtimeDb(directory), sql)
  const failed = assertStatus(await cli(directory, ['index', 'PT', '--json'], clock), 1)
  const codes = new Set(jsonOf(failed).issues.map(issue => issue.code))
  assert.ok(codes.has(code), `${code}: got ${[...codes].join(', ')}`)
}

export function indexCases(test) {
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
      writeSnapshot(directory, snapshotWith([snapshotTask('PT-1')]))
      await acquirePlan(directory, clock)
      assertStatus(await cli(directory, gateOpenArgs({ plan: { session: 'S1', generation: 1 } }), clock), 0)
      await assertIndexFailure(directory, clock, code, sql)
    })
  }
})
test('index rejects malformed merge rows and merge boundary metadata for every merge check', async () => {
  const cases = [
    ['merge_missing', 'DROP TRIGGER merges_no_delete; DELETE FROM merges;'],
    ['merge_task_invalid', "DROP TRIGGER merges_no_update; UPDATE merges SET task_id = '' WHERE task_id = 'PT-1';"],
    ['merge_submission_seq_invalid', 'PRAGMA ignore_check_constraints = ON; DROP TRIGGER merges_no_update; UPDATE merges SET submission_seq = 0;'],
    ['merge_submission_missing', 'DROP TRIGGER merges_no_update; UPDATE merges SET submission_seq = 2;'],
    ['merge_head_mismatch', `DROP TRIGGER merges_no_update; UPDATE merges SET head = '${T2}';`],
    ['merge_pr_invalid', 'PRAGMA ignore_check_constraints = ON; DROP TRIGGER merges_no_update; UPDATE merges SET pr = 0;'],
    ['merge_commit_invalid', "DROP TRIGGER merges_no_update; UPDATE merges SET merge_commit = 'bad';"],
    ['merge_commit_event_mismatch', `DROP TRIGGER merges_no_update; UPDATE merges SET merge_commit = '${T2}' WHERE task_id = 'PT-1';`],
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
      assertStatus(await cli(directory, mergeArgs('PT-1', 12), clock, gh.gh), 0)
      let actualSql = sql
      if (code === 'merge_event_historical') {
        const seq = stateOf(runtimeDb(directory)).merges[0].merged_event_seq
        actualSql = `UPDATE meta SET value = '${seq}' WHERE key = 'merge_rows_after_seq';`
      }
      await assertIndexFailure(directory, clock, code, actualSql)
    })
  }
})
}
