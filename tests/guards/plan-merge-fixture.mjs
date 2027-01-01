import '../support/ts-hook.mjs'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SCHEMA_V5 } from '../../tools/plan/store-schema.mjs'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import Database from 'better-sqlite3'
import { canonicalJson, finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { openReadOnlyStore, openStore } from '../../tools/plan/store.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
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
export function snapshotWith(tasks, overrides = {}) {
  const body = {
    schemaVersion: 1, key: 'PT', title: 'Plan gate merge', goal: 'Gate and merge writes',
    source: { kind: 'itsaplan', project: 'proj', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z' },
    approval: null, tasks, ...overrides,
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
export function coreState(db) {
  return {
    version: db.pragma('user_version', { simple: true }),
    meta: db.prepare('SELECT key, value FROM meta ORDER BY key').all(),
    events: db.prepare('SELECT seq, at, project_id, type, actor, payload, hash FROM events ORDER BY seq').all(),
    plans: db.prepare('SELECT * FROM plan_state ORDER BY plan_id').all(),
    tasks: db.prepare('SELECT * FROM task_state ORDER BY task_id').all(),
    assignments: db.prepare('SELECT * FROM assignment_state ORDER BY assignment_id').all(),
  }
}
export function leaseStateOf(dbPath) {
  return readOnlyState(dbPath, (db) => ({
    ...coreState(db),
    leases: db.prepare('SELECT * FROM leases ORDER BY lease_key').all(),
    commandLog: db.prepare('SELECT * FROM command_log ORDER BY idempotency_key').all(),
  }))
}
export function leaseRaceScript() {
  const cliUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'cli.mjs')).href
  return `
    import { readSync, writeSync } from 'node:fs'
    import { runCli } from ${JSON.stringify(cliUrl)}
    writeSync(1, 'ready\\n')
    const buffer = Buffer.alloc(16)
    readSync(0, buffer, 0, buffer.length, null)
    let stdout = '', stderr = ''
    const status = await runCli(['lease', 'acquire', 'PT', '--scope', 'plan', '--session', process.env.SESSION, '--json'], {
      cwd: process.env.DIR, resolveCheckoutRoot: (root) => root,
      clock: () => new Date(Number(process.env.NOW)),
      stdout: { write: (text) => { stdout += text } }, stderr: { write: (text) => { stderr += text } },
    })
    writeSync(1, JSON.stringify({ status, stdout, stderr }) + '\\n')
  `
}
export function interruptedLeaseScript() {
  const storeUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'store.mjs')).href
  return `
    import { readSync, writeSync } from 'node:fs'
    import { openStore, runWriteTransaction } from ${JSON.stringify(storeUrl)}
    const db = openStore(process.env.DB_PATH)
    try {
      runWriteTransaction(db, () => {
        const now = process.env.NOW
        const later = new Date(Date.parse(now) + 60000).toISOString()
        db.prepare('INSERT INTO leases (lease_key, holder_session, generation, acquired_at, heartbeat_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run('task:T1', 'KILL', 1, now, now, later)
        db.prepare('INSERT INTO command_log (idempotency_key, command, request_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?)').run('kill-key', 'lease.acquire', '${'0'.repeat(64)}', '{}', now)
        writeSync(1, 'ready\\n')
        readSync(0, Buffer.alloc(16), 0, 16, null)
        return { ok: true }
      })
    } finally { db.close() }
  `
}
export function lockWriterScript() {
  const storeUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'store.mjs')).href
  return `
    import { readSync, writeSync } from 'node:fs'
    import { openStore, runWriteTransaction } from ${JSON.stringify(storeUrl)}
    const db = openStore(process.env.DB_PATH)
    try {
      runWriteTransaction(db, () => {
        writeSync(1, 'locked\\n')
        readSync(0, Buffer.alloc(16), 0, 16, null)
        db.prepare('UPDATE meta SET value = value WHERE key = ?').run('events_head')
      })
    } finally { db.close() }
  `
}
export function blockedRenewalScript() {
  const writeUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'write.mjs')).href
  return `
    import { readFileSync, writeSync } from 'node:fs'
    import Database from 'better-sqlite3'
    const originalTransaction = Database.prototype.transaction
    let atLockBoundary = false
    Database.prototype.transaction = function patchedTransaction(...args) {
      const transaction = originalTransaction.apply(this, args)
      const wrapped = (...callArgs) => transaction(...callArgs)
      wrapped.deferred = (...callArgs) => transaction.deferred(...callArgs)
      wrapped.exclusive = (...callArgs) => transaction.exclusive(...callArgs)
      wrapped.immediate = (...callArgs) => {
        atLockBoundary = true
        writeSync(1, 'ready\\n')
        return transaction.immediate(...callArgs)
      }
      return wrapped
    }
    const { renewLease, PlanWriteError } = await import(${JSON.stringify(writeUrl)})
    const snapshot = JSON.parse(readFileSync(process.env.SNAPSHOT_PATH, 'utf8'))
    let status = 0, stdout = '', stderr = ''
    try {
      const clock = () => new Date(atLockBoundary ? Number(process.env.LATE) : Number(process.env.EARLY))
      const result = renewLease(process.env.DB_PATH, {
        planKey: 'PT', scopeInfo: { scope: 'plan', leaseKey: 'plan', taskId: null },
        session: 'S1', generation: 1, clock, snapshot,
      })
      stdout = JSON.stringify(result)
    } catch (error) {
      status = error instanceof PlanWriteError ? 1 : 2
      stderr = error.message
      if (status === 1) stdout = JSON.stringify({ ok: false, command: 'lease.renew', code: error.code, message: error.message })
    }
    writeSync(1, JSON.stringify({ status, stdout, stderr }) + '\\n')
  `
}
export function spawnNode(script, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const handle = { child, stdout: '', stderr: '', exited: false }
  child.stdin.on('error', () => {})
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { handle.stdout += chunk })
  child.stderr.on('data', (chunk) => { handle.stderr += chunk })
  handle.exitPromise = new Promise((resolveExit) => {
    let settled = false
    const settle = (result) => { if (!settled) { settled = true; handle.exited = true; resolveExit(result) } }
    child.on('exit', (code, signal) => settle({ code, signal }))
    child.on('error', (error) => settle({ code: null, signal: null, error }))
  })
  return handle
}
export function waitForText(handle, text, timeoutMs = 15_000) {
  const needle = `${text}\n`
  return new Promise((resolveWait, rejectWait) => {
    let timer
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      handle.child.stdout.off('data', onData)
      handle.child.off('exit', onExit)
    }
    const finish = (error) => {
      if (settled) return
      settled = true
      cleanup()
      if (error === undefined) resolveWait()
      else rejectWait(error)
    }
    const onData = () => { if (handle.stdout.includes(needle)) finish() }
    const onExit = () => finish(handle.stdout.includes(needle) ? undefined : new Error(`child exited: ${handle.stderr}`))
    timer = setTimeout(() => finish(new Error(`timed out waiting for "${text}": ${handle.stderr}`)), timeoutMs)
    handle.child.stdout.on('data', onData)
    handle.child.on('exit', onExit)
    onData()
  })
}
export function waitForExit(handle, timeoutMs = 15_000) {
  if (handle.exited) return handle.exitPromise
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => rejectExit(new Error(`timed out waiting for child exit: ${handle.stderr}`)), timeoutMs)
    handle.exitPromise.then((result) => { clearTimeout(timer); resolveExit(result) })
  })
}
export async function cleanupChildren(handles) {
  for (const handle of handles) if (!handle.exited) handle.child.kill('SIGKILL')
  await Promise.all(handles.map((h) => (h.exited ? Promise.resolve() : waitForExit(h, 2000).catch(() => {}))))
}
export function stateOf(dbPath) {
  return readOnlyState(dbPath, (db) => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    const q = (sql) => db.prepare(sql).all()
    return {
      ...coreState(db),
      leases: q('SELECT * FROM leases ORDER BY lease_key'),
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

// Restore the exact pre-branch schema without discarding assignment or sync data.
function restoreV7(db) {
  assert.equal(db.prepare('SELECT count(*) AS n FROM assignment_state WHERE branch IS NOT NULL').get().n, 0)
  assert.equal(db.prepare("SELECT count(*) AS n FROM sync_state WHERE field = 'branch'").get().n, 0)
  db.exec('ALTER TABLE assignment_state DROP COLUMN branch')
  db.exec('ALTER TABLE sync_state RENAME TO sync_state_v8')
  db.exec(SCHEMA_V5.split('CREATE TABLE sync_run')[0])
  const columns = `task_id, field, issue_id, confirmed_value, pending_value, sent_at,
    superseded_value, superseded_sent_at, last_error, updated_at`
  db.exec(`INSERT INTO sync_state (${columns}) SELECT ${columns} FROM sync_state_v8; DROP TABLE sync_state_v8`)
}

// Only synthetic stores may be downgraded. Keep all schema changes in one transaction.
export function downgradeStore(dbPath, version) {
  const db = new Database(dbPath)
  try { legacyStore(db, version) } finally { db.close() }
}

export function legacyAssignments(rows) {
  return rows.map(({ branch, ...row }) => {
    assert.equal(branch, null)
    return row
  })
}

function restoreBeforeMerge(db, current, version) {
  if (current >= 4 && version < 4) {
    db.exec(`DROP TABLE gates; DROP TABLE merges; DROP TABLE merge_intents;
      DELETE FROM meta WHERE key = 'merge_rows_after_seq'`)
  }
  if (current >= 3 && version < 3) {
    db.exec(`DROP TABLE submissions; DROP TABLE reviews;
      DELETE FROM meta WHERE key = 'workflow_rows_after_seq'`)
  }
  if (current >= 2 && version < 2) {
    db.exec("DROP TABLE command_log; DROP TABLE leases; DELETE FROM meta WHERE key = 'snapshot_content_digest'")
  }
}

export function legacyStore(db, version) {
  const current = db.pragma('user_version', { simple: true })
  assert.ok(Number.isInteger(version) && version >= 1 && version <= 7 && version <= current)
  db.transaction(() => {
    if (current >= 8) restoreV7(db)
    if (current >= 7 && version < 7) db.exec('DROP TABLE inbox_state')
    if (current >= 6 && version < 6) {
      for (const table of ['merge_intents', 'merges']) {
        db.exec(`DROP TRIGGER ${table}_require_binding; ALTER TABLE ${table} DROP COLUMN binding`)
      }
    }
    if (current >= 5 && version < 5) db.exec('DROP TABLE sync_state; DROP TABLE sync_run')
    restoreBeforeMerge(db, current, version)
    db.pragma(`user_version = ${version}`)
  })()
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
