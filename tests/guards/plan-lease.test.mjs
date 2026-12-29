import '../support/ts-hook.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import Database from 'better-sqlite3'
import { canonicalJson, finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import { parseLeaseScope } from '../../tools/plan/lease.mjs'
import { acquireLease, PlanWriteError, releaseLease, runWriteCommand } from '../../tools/plan/write.mjs'
import { STORE_SCHEMA_VERSION, openReadOnlyStore, openStore, readTaskStatuses } from '../../tools/plan/store.mjs'
const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  for (const key of ['GITHUB_EVENT_NAME', 'PLAN_CHECK_HEAD_REF', 'PLAN_CHECK_BASE_REF']) delete env[key]
  return env
})()
const T0 = Date.parse('2026-12-26T06:00:00.000Z')
const SHA = 'a'.repeat(40)
function fixedClock(startMs) {
  let current = startMs
  return {
    clock: () => new Date(current),
    advance(minutes) { current += minutes * 60_000 },
    now() { return new Date(current).toISOString() },
  }
}
function snapshotTask(key, overrides = {}) {
  return {
    key, title: `Task ${key}`, brief: 'Do the thing', dependsOn: [], scope: [], outOfScope: [],
    dimension: 'structure', acceptance: ['done'], sensitivity: 'low', resources: [],
    approval: null, finish: null, ...overrides,
  }
}
function snapshotWith(tasks, overrides = {}) {
  const body = {
    schemaVersion: 1, key: 'PT', title: 'Plan tooling', goal: 'Lease writes',
    source: { kind: 'itsaplan', project: 'proj', initiativeId: 2, documentId: 9, documentVersion: 3, exportedAt: '2026-12-25T10:00:00.000Z' },
    approval: null, tasks, ...overrides,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}
const finish = (taskKey = 'T1') => {
  const fields = { at: '2026-12-26T05:00:00.000Z', by: 'session', headSha: SHA }
  return { ...fields, checksum: finishChecksum('PT', taskKey, fields) }
}
function writeSnapshot(directory, snapshot) {
  mkdirSync(join(directory, '.plan'), { recursive: true })
  writeFileSync(join(directory, '.plan', `${snapshot.key}.lock.json`), `${JSON.stringify(snapshot, null, 2)}\n`)
}
function invalidateSnapshot(directory, kind) {
  const file = join(directory, '.plan', 'PT.lock.json')
  if (kind === 'missing') rmSync(file)
  else writeFileSync(file, '{broken')
}
function lockAwareClock(dbPath, early, late) {
  const probe = new Database(dbPath)
  probe.pragma('busy_timeout = 0')
  return {
    clock: () => {
      try {
        probe.exec('BEGIN IMMEDIATE')
        probe.exec('ROLLBACK')
        return new Date(early)
      } catch {
        return new Date(late)
      }
    },
    close: () => probe.close(),
  }
}
function downgradeToV1(dbPath) {
  const raw = new Database(dbPath)
  try {
    raw.exec(`
      DROP TRIGGER command_log_no_update;
      DROP TRIGGER command_log_no_delete;
      DROP TABLE command_log;
      DROP TRIGGER leases_no_delete;
      DROP TRIGGER leases_generation_monotonic;
      DROP TRIGGER leases_holder_needs_generation;
      DROP TABLE leases;
      DROP TRIGGER gates_answer_once;
      DROP TRIGGER gates_no_delete;
      DROP TABLE gates;
      DROP TRIGGER merges_no_update;
      DROP TRIGGER merges_no_delete;
      DROP TABLE merges;
      DROP TABLE merge_intents; DROP TABLE sync_run; DROP TABLE sync_state; DROP TABLE inbox_state;
      DROP TRIGGER submissions_no_update;
      DROP TRIGGER submissions_no_delete;
      DROP TABLE submissions;
      DROP TRIGGER reviews_no_update;
      DROP TRIGGER reviews_no_delete;
      DROP TABLE reviews;
      DELETE FROM meta WHERE key = 'snapshot_content_digest';
      DELETE FROM meta WHERE key IN ('workflow_rows_after_seq', 'merge_rows_after_seq');
      PRAGMA user_version = 1;
    `)
  } finally {
    raw.close()
  }
}
const runtimeDb = (directory) => join(directory, '.dsh-cowork', 'plan', 'PT.db')
async function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-lease-'))
  try {
    return await run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}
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
const lease = (directory, args, clock) => runCli(directory, ['lease', ...args], clock)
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
function legacySnapshotChecksum(snapshot) {
  const { checksum: _checksum, ...body } = snapshot
  return `sha256:${createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex')}`
}
function coreState(db) {
  return {
    version: db.pragma('user_version', { simple: true }),
    meta: db.prepare('SELECT key, value FROM meta ORDER BY key').all(),
    events: db.prepare('SELECT seq, at, project_id, type, actor, payload, hash FROM events ORDER BY seq').all(),
    plans: db.prepare('SELECT * FROM plan_state ORDER BY plan_id').all(),
    tasks: db.prepare('SELECT * FROM task_state ORDER BY task_id').all(),
    assignments: db.prepare('SELECT * FROM assignment_state ORDER BY assignment_id').all(),
  }
}
function readOnlyState(dbPath, collect) {
  const db = openReadOnlyStore(dbPath)
  try {
    return collect(db)
  } finally {
    db.close()
  }
}
function stateOf(dbPath) {
  return readOnlyState(dbPath, (db) => ({
    ...coreState(db),
    leases: db.prepare('SELECT * FROM leases ORDER BY lease_key').all(),
    commandLog: db.prepare('SELECT * FROM command_log ORDER BY idempotency_key').all(),
  }))
}
function v1StateOf(dbPath) {
  return readOnlyState(dbPath, coreState)
}
function spawnNode(script, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT, env: { ...CLEAN_ENV, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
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
function waitForText(handle, text, timeoutMs = 15_000) {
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
function waitForExit(handle, timeoutMs = 15_000) {
  if (handle.exited) return handle.exitPromise
  return new Promise((resolveExit, rejectExit) => {
    const timer = setTimeout(() => rejectExit(new Error(`timed out waiting for child exit: ${handle.stderr}`)), timeoutMs)
    handle.exitPromise.then((result) => { clearTimeout(timer); resolveExit(result) })
  })
}
async function cleanupChildren(handles) {
  for (const handle of handles) if (!handle.exited) handle.child.kill('SIGKILL')
  await Promise.all(handles.map((h) => (h.exited ? Promise.resolve() : waitForExit(h, 2000).catch(() => {}))))
}
test('plan lease lifecycle initializes plan.created, renews, releases idempotently, and fences generations', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2', { finish: finish('T2') })]))
    const first = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const firstJson = jsonOf(first)
    assert.equal(firstJson.command, 'lease.acquire')
    assert.equal(firstJson.acquired, true)
    assert.equal(firstJson.lease.generation, 1)
    const initialized = stateOf(runtimeDb(directory))
    assert.equal(initialized.events.length, 2)
    assert.equal(initialized.events[0].type, 'plan.created')
    assert.equal(initialized.events[0].actor, 'master')
    const payload = JSON.parse(initialized.events[0].payload)
    assert.equal(payload.tasks.find((task) => task.taskId === 'T2').status, 'done')
    assert.equal(payload.tasks.find((task) => task.taskId === 'T1').status, 'pending')
    assert.equal(initialized.events[1].type, 'task.status_changed')
    assert.equal(JSON.parse(initialized.events[1].payload).taskId, 'T1')
    assert.equal(JSON.parse(initialized.events[1].payload).to, 'ready')
    assert.equal(JSON.parse(initialized.events[1].payload).cause, 'deps_met')
    assert.equal(initialized.tasks.find((task) => task.task_id === 'T1').status, 'ready')
    const index = assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 0)
    assert.deepEqual(JSON.parse(index.stdout), { ok: true, key: 'PT', issues: [] })
    clock.advance(10)
    const renewed = assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--ttl-minutes', '30', '--json'], clock.clock), 0)
    const renewedJson = jsonOf(renewed)
    assert.equal(renewedJson.lease.generation, 1)
    assert.equal(renewedJson.lease.acquiredAt, firstJson.lease.acquiredAt)
    assert.equal(renewedJson.lease.expiresAt, new Date(Date.parse('2026-12-26T06:10:00.000Z') + 1_800_000).toISOString())
    clock.advance(1)
    const again = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(again).acquired, false)
    assert.equal(jsonOf(again).lease.generation, 1)
    const released = assertStatus(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--key', 'rel-1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(released).released, true)
    const afterRelease = stateOf(runtimeDb(directory))
    assert.equal(afterRelease.leases[0].released_at, clock.now())
    const replay = assertStatus(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--key', 'rel-1', '--json'], clock.clock), 0)
    assert.deepEqual(jsonOf(replay), jsonOf(released))
    assert.deepEqual(stateOf(runtimeDb(directory)), afterRelease)
    clock.advance(1)
    const releaseAgain = assertStatus(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(releaseAgain).released, false)
    assert.deepEqual(stateOf(runtimeDb(directory)), afterRelease)
    const takeover = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--json'], clock.clock), 0)
    assert.equal(jsonOf(takeover).lease.generation, 2)
    assert.equal(jsonOf(takeover).lease.holderSession, 'S2')
    const afterTakeover = stateOf(runtimeDb(directory))
    assertRejected(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 'lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterTakeover)
    clock.advance(61)
    const expiredTakeover = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S3', '--json'], clock.clock), 0)
    assert.equal(jsonOf(expiredTakeover).lease.generation, 3)
    const afterExpiredTakeover = stateOf(runtimeDb(directory))
    assertRejected(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S2', '--generation', '2', '--json'], clock.clock), 'lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterExpiredTakeover)
  })
})
test('task leases require plan authority for first grant and holder changes, allow own reacquire, and revoke', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const afterPlan = stateOf(runtimeDb(directory))
    assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--json'], clock.clock), 'plan_lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterPlan)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '2', '--json'], clock.clock), 1)
    assert.deepEqual(stateOf(runtimeDb(directory)), afterPlan)
    const task = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '1', '--ttl-minutes', '5', '--json'], clock.clock), 0)
    assert.equal(jsonOf(task).lease.generation, 1)
    clock.advance(1)
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'task:T1', '--session', 'W1', '--generation', '1', '--ttl-minutes', '5', '--json'], clock.clock), 0)
    const activeTask = stateOf(runtimeDb(directory))
    assertRejected(await lease(directory, ['renew', 'PT', '--scope', 'task:T1', '--session', 'W1', '--generation', '2', '--json'], clock.clock), 'lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), activeTask)
    assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W2', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock.clock), 'lease_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), activeTask)
    clock.advance(6)
    const sameHolderReacquire = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--ttl-minutes', '5', '--json'], clock.clock), 0)
    assert.equal(jsonOf(sameHolderReacquire).lease.generation, 2)
    clock.advance(6)
    const changeHolder = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W2', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(changeHolder).lease.generation, 3)
    const afterChange = stateOf(runtimeDb(directory))
    assertRejected(await lease(directory, ['release', 'PT', '--scope', 'task:T1', '--session', 'W1', '--generation', '2', '--json'], clock.clock), 'lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterChange)
    assertRejected(await lease(directory, ['revoke', 'PT', '--scope', 'task:T1', '--plan-session', 'S1', '--plan-generation', '9', '--key', 'rev-x', '--json'], clock.clock), 'plan_lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterChange)
    const revoked = assertStatus(await lease(directory, ['revoke', 'PT', '--scope', 'task:T1', '--plan-session', 'S1', '--plan-generation', '1', '--key', 'rev-1', '--json'], clock.clock), 0)
    const afterRevoke = stateOf(runtimeDb(directory))
    assert.notEqual(afterRevoke.leases.find((row) => row.lease_key === 'task:T1').released_at, null)
    const revokeReplay = assertStatus(await lease(directory, ['revoke', 'PT', '--scope', 'task:T1', '--plan-session', 'S1', '--plan-generation', '1', '--key', 'rev-1', '--json'], clock.clock), 0)
    assert.deepEqual(jsonOf(revokeReplay), jsonOf(revoked))
    assert.deepEqual(stateOf(runtimeDb(directory)), afterRevoke)
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'task:T1', '--session', 'W2', '--generation', '3', '--json'], clock.clock), 1)
    assert.deepEqual(stateOf(runtimeDb(directory)), afterRevoke)
    assertRejected(await lease(directory, ['revoke', 'PT', '--scope', 'plan', '--json'], clock.clock), 'revoke_not_allowed')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterRevoke)
  })
})
test('plan-scope writes accept finish-only snapshots without re-registering and reject other changes; task scope ignores checksum', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const original = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, original)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    clock.advance(1)
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    writeSnapshot(directory, finished)
    assert.equal(snapshotChecksum(finished), snapshotChecksum(original))
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    const meta = new Map(stateOf(runtimeDb(directory)).meta.map((row) => [row.key, row.value]))
    assert.equal(meta.get('snapshot_checksum'), snapshotChecksum(finished))
    assert.equal(meta.get('snapshot_content_digest'), snapshotChecksum(finished))
    const index = assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 0)
    const indexPayload = JSON.parse(index.stdout)
    assert.equal(indexPayload.ok, true)
    assert.ok(indexPayload.issues.some((issue) => issue.code === 'finish_before_done'))
    writeSnapshot(directory, snapshotWith([snapshotTask('T1', { title: 'Changed title', finish: finish() })]))
    const beforeConflict = stateOf(runtimeDb(directory))
    const rejected = assertRejected(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 'snapshot_conflict')
    assert.match(jsonOf(rejected).message, /snapshot\/sync/u)
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeConflict)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock.clock), 0)
    const beforeMismatch = stateOf(runtimeDb(directory))
    assert.throws(
      () => acquireLease(runtimeDb(directory), {
        planKey: 'OTHER', scopeInfo: parseLeaseScope('task:T1'), session: 'W9',
        planSession: 'S1', planGeneration: 1, clock: clock.clock,
      }),
      (error) => error instanceof PlanWriteError && error.code === 'plan_key_mismatch',
    )
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeMismatch)
    assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'task:NOPE', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock.clock), 'task_not_found')
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeMismatch)
  })
})
test('plan lease rejections preserve data: held, wrong session/generation, expiry, and ttl range', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const first = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--ttl-minutes', '5', '--json'], clock.clock), 0)
    const expiresAt = jsonOf(first).lease.expiresAt
    const initial = stateOf(runtimeDb(directory))
    const held = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S2'], clock.clock), 1)
    assert.match(held.stderr, /S1/u)
    assert.ok(held.stderr.includes(expiresAt))
    assert.deepEqual(stateOf(runtimeDb(directory)), initial)
    for (const ttl of ['4', '721']) {
      const badTtl = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--ttl-minutes', ttl], clock.clock), 2)
      assert.match(badTtl.stderr, /5 到 720/u)
      assert.deepEqual(stateOf(runtimeDb(directory)), initial)
    }
    assertRejected(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '2', '--json'], clock.clock), 'lease_not_held')
    assertStatus(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S3', '--generation', '1', '--json'], clock.clock), 1)
    assert.deepEqual(stateOf(runtimeDb(directory)), initial)
    clock.advance(6)
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 1)
    assertStatus(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 1)
    assert.deepEqual(stateOf(runtimeDb(directory)), initial)
    assertRejected(await lease(directory, ['revoke', 'PT', '--scope', 'plan', '--json'], clock.clock), 'revoke_not_allowed')
    assert.deepEqual(stateOf(runtimeDb(directory)), initial)
  })
})
test('idempotency replays identical results without writes and rejects changed content', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const first = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'acq-1', '--json'], clock.clock), 0)
    const afterFirst = stateOf(runtimeDb(directory))
    clock.advance(5)
    const replay = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'acq-1', '--json'], clock.clock), 0)
    assert.deepEqual(jsonOf(replay), jsonOf(first))
    assert.deepEqual(stateOf(runtimeDb(directory)), afterFirst)
    assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--key', 'acq-1', '--json'], clock.clock), 'idempotency_conflict')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterFirst)
  })
})
test('lease and command_log triggers block table tampering', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'k-1', '--json'], clock.clock), 0)
    const dbPath = runtimeDb(directory)
    const before = stateOf(dbPath)
    const db = openStore(dbPath)
    try {
      assert.throws(() => db.prepare('DELETE FROM leases').run(), /leases cannot be deleted/u)
      assert.throws(() => db.prepare('UPDATE leases SET generation = 0 WHERE lease_key = ?').run('plan'), /generation cannot decrease/u)
      assert.throws(() => db.prepare('UPDATE leases SET holder_session = ? WHERE lease_key = ?').run('X', 'plan'), /holder change requires a new generation/u)
      assert.throws(() => db.prepare("UPDATE command_log SET command = 'x'").run(), /append-only/u)
      assert.throws(() => db.prepare('DELETE FROM command_log').run(), /append-only/u)
    } finally {
      db.close()
    }
    assert.deepEqual(stateOf(dbPath), before)
  })
})
test('index reports expired lease warnings and malformed lease and command_log rows', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    clock.advance(61)
    const warned = assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 0)
    assert.ok(JSON.parse(warned.stdout).issues.some((issue) => issue.code === 'lease_expired' && issue.severity === 'warning'))
    const db = openStore(runtimeDb(directory))
    try {
      const at = clock.now()
      const later = new Date(Date.parse(at) + 60_000).toISOString()
      const insertLease = db.prepare(`
        INSERT INTO leases (lease_key, holder_session, generation, acquired_at, heartbeat_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      insertLease.run('task:MISSING', 'W1', 1, at, at, later)
      insertLease.run('task:T1', 'W1', 1, later, at, later)
      insertLease.run('task:T2', 'W1', 1, 'not-a-time', at, later)
      db.prepare("INSERT INTO command_log (idempotency_key, command, request_hash, result_json, created_at) VALUES ('bad', 'lease.acquire', 'xyz', '{', 'not-a-time')").run()
    } finally {
      db.close()
    }
    const bad = assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 1)
    const codes = new Set(JSON.parse(bad.stdout).issues.map((issue) => issue.code))
    for (const code of [
      'lease_task_missing', 'lease_time_order', 'lease_timestamp_invalid',
      'command_log_request_hash_invalid', 'command_log_result_invalid', 'command_log_timestamp_invalid',
    ]) assert.ok(codes.has(code), `expected ${code}, got ${[...codes].join(', ')}`)
  })
})
test('a failure before commit rolls back lease, event, snapshot and idempotency writes', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const dbPath = runtimeDb(directory)
    mkdirSync(dirname(dbPath), { recursive: true })
    const seed = openStore(dbPath)
    seed.close()
    const before = stateOf(dbPath)
    const trigger = openStore(dbPath)
    try {
      trigger.exec(`CREATE TRIGGER fail_log BEFORE INSERT ON command_log
        BEGIN SELECT RAISE(ABORT, 'injected log failure'); END`)
    } finally {
      trigger.close()
    }
    const failed = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'k1', '--json'], clock.clock), 2)
    assert.match(failed.stderr, /injected log failure/u)
    assert.deepEqual(stateOf(dbPath), before)
    const cleanup = openStore(dbPath)
    try {
      cleanup.exec('DROP TRIGGER fail_log')
    } finally {
      cleanup.close()
    }
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'k1', '--json'], clock.clock), 0)
    const after = stateOf(dbPath)
    assert.equal(after.events.length, 2)
    assert.equal(after.leases.length, 1)
    assert.equal(after.commandLog.length, 1)
    assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 0)
  })
})
test('v1 database is upgraded by openStore and read-only commands report unsupported version without migrating', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const dbPath = runtimeDb(directory)
    downgradeToV1(dbPath)
    const before = v1StateOf(dbPath)
    assert.equal(before.version, 1)
    for (const args of [['lease', 'show', 'PT'], ['index', 'PT'], ['show', 'PT']]) {
      const refused = assertStatus(await runCli(directory, args, clock.clock), 2)
      assert.match(refused.stderr, /版本不支持/u)
      assert.equal(v1StateOf(dbPath).version, 1)
    }
    assert.throws(() => readTaskStatuses(dbPath), /版本不支持/u)
    assert.equal(v1StateOf(dbPath).version, 1)
    const db = openStore(dbPath)
    try {
      assert.equal(db.pragma('user_version', { simple: true }), STORE_SCHEMA_VERSION)
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('leases', 'command_log') ORDER BY name").all()
      assert.deepEqual(tables.map((row) => row.name), ['command_log', 'leases'])
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM leases').get().count, 0)
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM command_log').get().count, 0)
    } finally {
      db.close()
    }
    const after = v1StateOf(dbPath)
    assert.equal(after.version, STORE_SCHEMA_VERSION)
    const afterMeta = after.meta.filter((row) => !['workflow_rows_after_seq', 'merge_rows_after_seq'].includes(row.key))
    assert.deepEqual({ ...after, meta: afterMeta, version: 1 }, before)
    const metaAfter = new Map(after.meta.map((row) => [row.key, row.value]))
    assert.equal(metaAfter.get('workflow_rows_after_seq'), String(before.events.at(-1)?.seq ?? 0))
    assert.equal(metaAfter.get('merge_rows_after_seq'), String(before.events.at(-1)?.seq ?? 0))
    assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 0)
  })
})
test('lease show reports a missing database without creating it', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const missing = assertStatus(await lease(directory, ['show', 'PT'], clock.clock), 0)
    assert.match(missing.stdout, /没有运行数据库/u)
    assert.equal(existsSync(runtimeDb(directory)), false)
    const json = assertStatus(await lease(directory, ['show', 'PT', '--json'], clock.clock), 0)
    assert.deepEqual(JSON.parse(json.stdout), { ok: true, command: 'lease.show', key: 'PT', database: 'missing', leases: [] })
  })
})
test('two processes racing for the plan lease produce exactly one winner', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const dbPath = runtimeDb(directory)
    mkdirSync(dirname(dbPath), { recursive: true })
    const seed = openStore(dbPath)
    seed.close()
    const cliUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'cli.mjs')).href
    const script = `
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
    const handles = [
      spawnNode(script, { DIR: directory, NOW: String(T0), SESSION: 'S1' }),
      spawnNode(script, { DIR: directory, NOW: String(T0), SESSION: 'S2' }),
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
      assert.equal(JSON.parse(losers[0].stdout).code, 'lease_held')
      const state = stateOf(dbPath)
      assert.equal(state.events.length, 2)
      assert.equal(state.leases.length, 1)
      assert.equal(state.leases[0].generation, 1)
    } finally {
      await cleanupChildren(handles)
    }
  })
})
test('SIGKILL before commit leaves data unchanged and the store writable', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const dbPath = runtimeDb(directory)
    const before = stateOf(dbPath)
    const storeUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'store.mjs')).href
    const script = `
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
    const child = spawnNode(script, { DB_PATH: dbPath, NOW: clock.now() })
    try {
      await waitForText(child, 'ready')
      child.child.kill('SIGKILL')
      assert.equal((await waitForExit(child)).signal, 'SIGKILL')
    } finally {
      await cleanupChildren([child])
    }
    assert.deepEqual(stateOf(dbPath), before)
    clock.advance(1)
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    assert.equal(stateOf(dbPath).leases.length, 1)
  })
})
test('revoked or released task leases require plan authority to re-acquire', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock.clock), 0)
    assertStatus(await lease(directory, ['revoke', 'PT', '--scope', 'task:T1', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock.clock), 0)
    const afterRevoke = stateOf(runtimeDb(directory))
    assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--json'], clock.clock), 'plan_lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterRevoke)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '1', '--json'], clock.clock), 0)
    assertStatus(await lease(directory, ['release', 'PT', '--scope', 'task:T1', '--session', 'W1', '--generation', '2', '--json'], clock.clock), 0)
    const afterRelease = stateOf(runtimeDb(directory))
    assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--json'], clock.clock), 'plan_lease_not_held')
    assert.deepEqual(stateOf(runtimeDb(directory)), afterRelease)
  })
})
test('writes reject a clock earlier than the lease heartbeat without changing data', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    clock.advance(10)
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    const before = stateOf(runtimeDb(directory))
    clock.advance(-5)
    assertRejected(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 'clock_regressed')
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
    assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 'clock_regressed')
    assert.deepEqual(stateOf(runtimeDb(directory)), before)
  })
})
test('pre-commit write checks reject a corrupted lease row and roll back the transaction', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const dbPath = runtimeDb(directory)
    mkdirSync(dirname(dbPath), { recursive: true })
    const seed = openStore(dbPath)
    seed.close()
    const before = stateOf(dbPath)
    const db = openStore(dbPath)
    db.exec(`CREATE TRIGGER corrupt_lease AFTER INSERT ON leases
      BEGIN UPDATE leases SET acquired_at = 'not-a-time' WHERE lease_key = NEW.lease_key; END`)
    db.close()
    const failed = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'k1', '--json'], clock.clock), 2)
    assert.match(failed.stderr, /lease_timestamp_invalid/u)
    assert.deepEqual(stateOf(dbPath), before)
  })
})
test('write commands reject invalid session and idempotency strings before writing', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const initial = stateOf(runtimeDb(directory))
    const cases = [
      ['session lone surrogate', ['acquire', 'PT', '--scope', 'plan', '--session', 'S\uD800']],
      ['session NUL', ['acquire', 'PT', '--scope', 'plan', '--session', 'S\u0000']],
      ['session control', ['acquire', 'PT', '--scope', 'plan', '--session', 'S\n']],
      ['session too long', ['acquire', 'PT', '--scope', 'plan', '--session', 'S'.repeat(201)]],
      ['plan session control', ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S\n', '--plan-generation', '1']],
      ['idempotency key surrogate', ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'K\uD800']],
    ]
    for (const [name, args] of cases) {
      assertRejected(await lease(directory, [...args, '--json'], clock.clock), 'invalid_request')
      assert.deepEqual(stateOf(runtimeDb(directory)), initial, name)
    }
    const invalidRequest = (error) => error instanceof PlanWriteError && error.code === 'invalid_request'
    assert.throws(() => acquireLease(runtimeDb(directory), { planKey: 'PT', scopeInfo: parseLeaseScope('plan'), session: '', clock: clock.clock }), invalidRequest)
    assert.throws(() => acquireLease(runtimeDb(directory), { planKey: 'PT', scopeInfo: parseLeaseScope('plan'), session: 'S1', idempotencyKey: 'K\u0000', clock: clock.clock }), invalidRequest)
    assert.deepEqual(stateOf(runtimeDb(directory)), initial)
  })
})
test('omitted ttl never shortens expiry while explicit ttl does', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const first = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--ttl-minutes', '720', '--json'], clock.clock), 0)
    const initialExpiry = jsonOf(first).lease.expiresAt
    clock.advance(1)
    const renewed = assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(renewed).lease.expiresAt, initialExpiry)
    assert.equal(jsonOf(renewed).lease.heartbeatAt, clock.now())
    const repeated = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(repeated).acquired, false)
    assert.equal(jsonOf(repeated).lease.expiresAt, initialExpiry)
    clock.advance(1)
    const shortened = assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--ttl-minutes', '30', '--json'], clock.clock), 0)
    assert.equal(jsonOf(shortened).lease.expiresAt, new Date(Date.parse(clock.now()) + 1_800_000).toISOString())
    const long = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--ttl-minutes', '720', '--json'], clock.clock), 0)
    const longExpiry = jsonOf(long).lease.expiresAt
    const db = openStore(runtimeDb(directory))
    try {
      clock.advance(1)
      runWriteCommand(db, {
        command: 'test.auto', request: { command: 'test.auto' }, clock: clock.clock,
        lease: { leaseKey: 'plan', session: 'S1', generation: 1, ttlMinutes: 60 },
      }, () => ({ ok: true }))
    } finally {
      db.close()
    }
    const row = stateOf(runtimeDb(directory)).leases.find((entry) => entry.lease_key === 'plan')
    assert.equal(row.expires_at, longExpiry)
    assert.equal(row.heartbeat_at, clock.now())
  })
})
test('plan release skips snapshot checks but still verifies plan key', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const original = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, original)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const beforeMeta = stateOf(runtimeDb(directory)).meta
    writeSnapshot(directory, snapshotWith([snapshotTask('T1', { title: 'Changed title' })]))
    const released = assertStatus(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(released).released, true)
    const afterConflict = stateOf(runtimeDb(directory))
    assert.deepEqual(afterConflict.meta, beforeMeta)
    assert.notEqual(afterConflict.leases.find((row) => row.lease_key === 'plan').released_at, null)
    writeSnapshot(directory, original)
    const second = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    assert.equal(jsonOf(second).lease.generation, 2)
    rmSync(join(directory, '.plan', 'PT.lock.json'))
    const missing = assertStatus(await lease(directory, ['release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '2', '--json'], clock.clock), 0)
    assert.equal(jsonOf(missing).released, true)
    const beforeMismatch = stateOf(runtimeDb(directory))
    const keyMismatch = (error) => error instanceof PlanWriteError && error.code === 'plan_key_mismatch'
    assert.throws(() => releaseLease(runtimeDb(directory), { planKey: 'OTHER', scopeInfo: parseLeaseScope('plan'), session: 'S1', generation: 2, clock: clock.clock }), keyMismatch)
    assert.deepEqual(stateOf(runtimeDb(directory)), beforeMismatch)
  })
})
test('write commands read the clock after the write lock and reject expired fences', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1'), snapshotTask('T2')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--ttl-minutes', '5', '--json'], clock.clock), 0)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'task:T1', '--session', 'W1', '--plan-session', 'S1', '--plan-generation', '1', '--ttl-minutes', '5', '--json'], clock.clock), 0)
    const dbPath = runtimeDb(directory)
    const initial = stateOf(dbPath)
    const lockClock = lockAwareClock(dbPath, T0 + 60_000, T0 + 6 * 60_000)
    try {
      const rejected = async (args, code) => {
        assertRejected(await lease(directory, [...args, '--json'], lockClock.clock), code)
        assert.deepEqual(stateOf(dbPath), initial)
      }
      await rejected(['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1'], 'lease_not_held')
      await rejected(['release', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1'], 'lease_not_held')
      await rejected(['revoke', 'PT', '--scope', 'task:T1', '--plan-session', 'S1', '--plan-generation', '1'], 'plan_lease_not_held')
      await rejected(['acquire', 'PT', '--scope', 'task:T2', '--session', 'W2', '--plan-session', 'S1', '--plan-generation', '1'], 'plan_lease_not_held')
    } finally {
      lockClock.close()
    }
  })
})
test('a lease renewal waiting behind another writer sees expiry that passed while locked', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--ttl-minutes', '5', '--json'], clock.clock), 0)
    const dbPath = runtimeDb(directory)
    const beforeLease = stateOf(dbPath).leases
    const storeUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'store.mjs')).href
    const writerScript = `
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
    const writeUrl = pathToFileURL(join(ROOT, 'tools', 'plan', 'write.mjs')).href
    const snapshotPath = join(directory, 'snapshot.json')
    writeFileSync(snapshotPath, JSON.stringify(snapshotWith([snapshotTask('T1')])))
    const renewScript = `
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
    const handles = []
    try {
      const writer = spawnNode(writerScript, { DB_PATH: dbPath })
      handles.push(writer)
      await waitForText(writer, 'locked')
      const renewer = spawnNode(renewScript, {
        DB_PATH: dbPath, SNAPSHOT_PATH: snapshotPath, EARLY: String(T0 + 60_000), LATE: String(T0 + 6 * 60_000),
      })
      handles.push(renewer)
      await waitForText(renewer, 'ready')
      writer.child.stdin.write('commit\n')
      assert.equal((await waitForExit(writer)).code, 0, writer.stderr)
      assert.equal((await waitForExit(renewer)).code, 0, renewer.stderr)
      const result = JSON.parse(renewer.stdout.split('\n').find((entry) => entry.startsWith('{')))
      assert.equal(result.status, 1, result.stderr)
      assert.equal(JSON.parse(result.stdout).code, 'lease_not_held')
      assert.deepEqual(stateOf(dbPath).leases, beforeLease)
    } finally {
      await cleanupChildren(handles)
    }
  })
})
test('snapshot failures still replay and conflict idempotently, and a missing database stays absent', async () => {
  for (const kind of ['missing', 'invalid']) {
    await withTempDir(async (directory) => {
      const clock = fixedClock(T0)
      writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
      const first = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'acq-r', '--json'], clock.clock), 0)
      const dbPath = runtimeDb(directory)
      const before = stateOf(dbPath)
      invalidateSnapshot(directory, kind)
      clock.advance(5)
      const replay = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'acq-r', '--json'], clock.clock), 0)
      assert.deepEqual(jsonOf(replay), jsonOf(first))
      assert.deepEqual(stateOf(dbPath), before)
      assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S2', '--key', 'acq-r', '--json'], clock.clock), 'idempotency_conflict')
      assert.deepEqual(stateOf(dbPath), before)
      const failed = await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S3', '--json'], clock.clock)
      if (kind === 'missing') {
        assertStatus(failed, 2)
        assert.equal(jsonOf(failed).code, 'snapshot_missing')
      } else {
        assertRejected(failed, 'snapshot_invalid')
        assert.ok(jsonOf(failed).issues.length > 0)
      }
      assert.deepEqual(stateOf(dbPath), before)
      const fresh = join(directory, 'fresh')
      writeSnapshot(fresh, snapshotWith([snapshotTask('T1')]))
      invalidateSnapshot(fresh, kind)
      const noDb = await lease(fresh, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'k', '--json'], clock.clock)
      assertStatus(noDb, kind === 'missing' ? 2 : 1)
      assert.equal(jsonOf(noDb).code, kind === 'missing' ? 'snapshot_missing' : 'snapshot_invalid')
      assert.equal(existsSync(join(fresh, '.dsh-cowork')), false)
    })
  }
})
test('plan writes reject a snapshot whose key differs from planKey before initializing', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const dbPath = runtimeDb(directory)
    openStore(dbPath).close()
    const before = stateOf(dbPath)
    const mismatch = (error) => error instanceof PlanWriteError && error.code === 'plan_key_mismatch'
    assert.throws(() => acquireLease(dbPath, {
      planKey: 'PT', snapshot: snapshotWith([snapshotTask('T1')], { key: 'OTHER' }), scopeInfo: parseLeaseScope('plan'), session: 'S1', clock: clock.clock,
    }), mismatch)
    assert.deepEqual(stateOf(dbPath), before)
  })
})
test('v1 database without a content digest rejects content refresh until a matching snapshot write', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const original = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, original)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const dbPath = runtimeDb(directory)
    downgradeToV1(dbPath)
    openStore(dbPath).close()
    const before = stateOf(dbPath)
    const contentChanged = snapshotWith([snapshotTask('T1')], { title: 'Changed title' })
    writeSnapshot(directory, contentChanged)
    const rejected = assertRejected(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 'snapshot_digest_missing')
    assert.match(jsonOf(rejected).message, /Plan 租约命令/u)
    assert.deepEqual(stateOf(dbPath), before)
    writeSnapshot(directory, original)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const filled = new Map(stateOf(dbPath).meta.map((row) => [row.key, row.value]))
    assert.equal(filled.get('snapshot_content_digest'), snapshotChecksum(original))
    writeSnapshot(directory, contentChanged)
    assertRejected(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 'snapshot_conflict')
    const changed = snapshotWith([snapshotTask('T1', { finish: finish() })])
    writeSnapshot(directory, changed)
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    const refreshed = new Map(stateOf(dbPath).meta.map((row) => [row.key, row.value]))
    assert.equal(refreshed.get('snapshot_content_digest'), snapshotChecksum(changed))
    assert.equal(refreshed.get('snapshot_checksum'), snapshotChecksum(changed))
  })
})
test('legacy checksum registration is refreshed by a Plan lease renew while real content changes stay rejected', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const snapshot = snapshotWith([snapshotTask('T1'), snapshotTask('T2', { finish: finish('T2') })])
    writeSnapshot(directory, snapshot)
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--json'], clock.clock), 0)
    const dbPath = runtimeDb(directory)
    const legacy = legacySnapshotChecksum(snapshot)
    assert.notEqual(legacy, snapshotChecksum(snapshot))
    const db = openStore(dbPath)
    try {
      db.prepare("UPDATE meta SET value = ? WHERE key = 'snapshot_checksum'").run(legacy)
    } finally { db.close() }
    const before = stateOf(dbPath)
    const stale = assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 1)
    const stalePayload = JSON.parse(stale.stdout)
    assert.equal(stalePayload.ok, false)
    const issue = stalePayload.issues.find((entry) => entry.code === 'snapshot_checksum_mismatch')
    assert.ok(issue, 'index reports the legacy checksum as stale')
    assert.match(issue.message, /Plan 租约命令/u)
    assert.deepEqual(stateOf(dbPath), before)
    clock.advance(1)
    assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 0)
    const refreshed = new Map(stateOf(dbPath).meta.map((row) => [row.key, row.value]))
    assert.equal(refreshed.get('snapshot_checksum'), snapshotChecksum(snapshot))
    assert.equal(refreshed.get('snapshot_content_digest'), snapshotChecksum(snapshot))
    const healthy = assertStatus(await runCli(directory, ['index', 'PT', '--json'], clock.clock), 0)
    assert.deepEqual(JSON.parse(healthy.stdout), { ok: true, key: 'PT', issues: [] })
    const changed = snapshotWith([
      snapshotTask('T1', { title: 'Changed title' }),
      snapshotTask('T2', { finish: finish('T2') }),
    ])
    writeSnapshot(directory, changed)
    const beforeConflict = stateOf(dbPath)
    assertRejected(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 'snapshot_conflict')
    assert.deepEqual(stateOf(dbPath), beforeConflict)
  })
})
test('lease --json reports recognized exit-2 errors on stdout with stable codes', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    const ttl = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--ttl-minutes', '4', '--json'], clock.clock), 2)
    const ttlJson = jsonOf(ttl)
    assert.deepEqual([ttlJson.ok, ttlJson.command, ttlJson.code], [false, 'lease.acquire', 'ttl_out_of_range'])
    assert.match(ttlJson.message, /5 到 720/u)
    const missing = assertStatus(await lease(directory, ['renew', 'PT', '--scope', 'plan', '--session', 'S1', '--generation', '1', '--json'], clock.clock), 2)
    assert.deepEqual([jsonOf(missing).command, jsonOf(missing).code], ['lease.renew', 'snapshot_missing'])
    const dbPath = runtimeDb(directory)
    const seed = openStore(dbPath); seed.pragma('user_version = 1'); seed.close()
    const version = assertStatus(await lease(directory, ['show', 'PT', '--json'], clock.clock), 2)
    assert.deepEqual([jsonOf(version).command, jsonOf(version).code], ['lease.show', 'store_schema_unsupported'])
  })
})
test('snapshot registration verifies the content digest read-back and rolls back everything', async () => {
  await withTempDir(async (directory) => {
    const clock = fixedClock(T0)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const dbPath = runtimeDb(directory)
    mkdirSync(dirname(dbPath), { recursive: true })
    openStore(dbPath).close()
    const before = stateOf(dbPath)
    const db = openStore(dbPath)
    try {
      db.exec(`CREATE TRIGGER skip_digest BEFORE INSERT ON meta WHEN NEW.key = 'snapshot_content_digest' BEGIN SELECT RAISE(IGNORE); END`)
    } finally { db.close() }
    const failed = assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'k1', '--json'], clock.clock), 2)
    assert.match(failed.stderr, /snapshot_content_digest/u)
    assert.deepEqual(stateOf(dbPath), before)
    const cleanup = openStore(dbPath)
    try { cleanup.exec('DROP TRIGGER skip_digest') } finally { cleanup.close() }
    assertStatus(await lease(directory, ['acquire', 'PT', '--scope', 'plan', '--session', 'S1', '--key', 'k1', '--json'], clock.clock), 0)
  })
})
