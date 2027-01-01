import { legacyStore } from './plan-merge-fixture.mjs'
import '../support/ts-hook.mjs'

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonicalJson, finishChecksum, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { readLocalTargets } from '../../tools/itsaplan/sync-targets.mjs'
import { loadMapping } from '../../tools/itsaplan/mapping.mjs'
import { isOutsideRepo, repoRelativeSegments } from '../../tools/plan/paths.mjs'
import {
  STORE_SCHEMA_VERSION,
  appendEvents,
  backupStore,
  openCurrentReadOnlyStore,
  openReadOnlyStore,
  openStore,
  readPersistedEvents,
  readStateRows,
  readTaskStatuses,
  readTaskShowStates,
  recordSnapshot,
  verifyStore,
} from '../../tools/plan/store.mjs'

const { plan, feature, task, assignment } = await import('../fixtures/plan-builders.mjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CLI = join(ROOT, 'tools', 'plan', 'cli.mjs')
const CLEAN_ENV = (() => {
  const env = { ...process.env }
  for (const key of ['GITHUB_EVENT_NAME', 'PLAN_CHECK_HEAD_REF', 'PLAN_CHECK_BASE_REF']) delete env[key]
  return env
})()
const STORE_URL = pathToFileURL(join(ROOT, 'tools', 'plan', 'store.mjs')).href

const T0 = Date.parse('2026-12-06T06:00:00.000Z')
const HEAD_SHA = 'a'.repeat(40)
const MERGE_SHA = 'c'.repeat(40)

function at(seq) {
  return new Date(T0 + seq * 60_000).toISOString()
}

function event(type, payload, seqHint = 1, overrides = {}) {
  return { at: at(seqHint), projectId: 'proj', type, actor: 'plugin', payload, ...overrides }
}

function snapshotTask(key, overrides = {}) {
  return {
    key,
    title: `Task ${key}`,
    brief: 'Do the thing',
    dependsOn: [],
    scope: [],
    outOfScope: [],
    dimension: 'structure',
    acceptance: ['done'],
    sensitivity: 'low',
    resources: [],
    approval: null,
    finish: null,
    ...overrides,
  }
}

function snapshotWith(tasks, overrides = {}) {
  const body = {
    schemaVersion: 1,
    key: 'PT',
    title: 'Plan tooling',
    goal: 'Store consistency',
    source: {
      kind: 'itsaplan',
      project: 'dsh-cowork',
      initiativeId: 2,
      documentId: 9,
      documentVersion: 3,
      exportedAt: '2026-12-25T10:00:00.000Z',
    },
    approval: null,
    tasks,
    ...overrides,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}

function writeSnapshot(directory, snapshot) {
  const planDir = join(directory, '.plan')
  mkdirSync(planDir, { recursive: true })
  const path = join(planDir, `${snapshot.key}.lock.json`)
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`)
  return path
}

function createdEvent(seqHint = 1, taskOverrides = {}) {
  return event('plan.created', {
    plan: plan({ planId: 'P1', projectId: 'proj', status: 'active' }),
    features: [feature('A')],
    tasks: [task('T1', 'A', { status: 'pending', readySince: null, ...taskOverrides })],
  }, seqHint)
}

function reservedAssignment() {
  return assignment('A1', 'T1', {
    state: 'reserved',
    topicId: null,
    sessionId: null,
    dispatchedAt: null,
    startedAt: null,
    lastProgressAt: null,
    releasedAt: null,
    tokensAtStart: null,
    tokensAtEnd: null,
  })
}

function assignmentEvents() {
  return [
    createdEvent(1),
    event('task.status_changed', { taskId: 'T1', from: 'pending', to: 'ready', cause: 'deps_met', note: null }, 2),
    event('task.status_changed', { taskId: 'T1', from: 'ready', to: 'reserved', cause: 'scheduled', note: null }, 3),
    event('assignment.reserved', { assignment: reservedAssignment() }, 4),
    event('task.status_changed', { taskId: 'T1', from: 'reserved', to: 'dispatched', cause: 'scheduled', note: null }, 5),
    event('assignment.dispatched', {
      assignmentId: 'A1',
      topicId: 'topic-a',
      sessionId: 'S1',
      route: 'create',
      sessionTokens: 100,
    }, 6),
    event('task.status_changed', { taskId: 'T1', from: 'dispatched', to: 'running', cause: 'first_turn', note: null }, 7),
    event('assignment.progress', { assignmentId: 'A1', at: at(8), sessionTokens: 250 }, 8),
  ]
}

function fullSequenceEvents() {
  return [
    ...assignmentEvents(),
    event('task.status_changed', { taskId: 'T1', from: 'running', to: 'reported', cause: 'reported_done', note: null }, 9),
    event('task.status_changed', { taskId: 'T1', from: 'reported', to: 'in_review', cause: 'review_requested', note: null }, 10),
    event('task.status_changed', { taskId: 'T1', from: 'in_review', to: 'merge_ready', cause: 'review_pass', note: null }, 11),
    event('assignment.released', { assignmentId: 'A1', reason: 'done' }, 12),
    event('task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'done', cause: 'merged', note: MERGE_SHA }, 13),
  ]
}

function seedSubmissionRow(db, appended) {
  const reported = appended.find((entry) => entry.type === 'task.status_changed' && entry.payload.to === 'reported')
  if (reported !== undefined) {
    db.prepare(`
      INSERT INTO submissions (task_id, seq, assignment_id, head, base, session_id, submitted_at, reported_event_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('T1', 1, 'A1', HEAD_SHA, 'b'.repeat(40), 'S1', reported.at, reported.seq)
  }
  const done = appended.find((entry) => entry.type === 'task.status_changed'
    && entry.payload.from === 'merge_ready' && entry.payload.to === 'done')
  if (done !== undefined) {
    legacyStore(db, 5)
    db.prepare(`
      INSERT INTO merges (task_id, submission_seq, pr, head, merge_commit, merged_at, merged_event_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('T1', 1, 1, HEAD_SHA, MERGE_SHA, done.at, done.seq)
  }
}

function finish() {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: HEAD_SHA }
  return { ...fields, checksum: finishChecksum('PT', 'T1', fields) }
}

function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-store-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

async function withTempDirAsync(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-store-'))
  try {
    return await run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function createClosedStore(directory, options = {}) {
  const snapshot = options.snapshot ?? snapshotWith([snapshotTask('T1')])
  writeSnapshot(directory, snapshot)
  const dbPath = options.dbPath ?? join(directory, 'runtime.db')
  const db = openStore(dbPath)
  try {
    if (options.events !== undefined) seedSubmissionRow(db, appendEvents(db, options.events).events)
    recordSnapshot(db, snapshot)
  } finally {
    db.close()
  }
  return { dbPath, snapshot }
}

function withWritable(dbPath, run) {
  const db = openStore(dbPath)
  try {
    return run(db)
  } finally {
    db.close()
  }
}

function withReadOnly(dbPath, run) {
  const db = openReadOnlyStore(dbPath)
  try {
    return run(db)
  } finally {
    db.close()
  }
}

function runCli(cwd, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: CLEAN_ENV,
    timeout: 60_000,
  })
}

function issueCodes(result) {
  return result.issues.map((issue) => issue.code)
}

function assertOk(result) {
  assert.equal(result.status, 'ok', JSON.stringify(result.issues))
}

function assertInvalid(result, code) {
  assert.equal(result.status, 'invalid', JSON.stringify(result.issues))
  assert.ok(issueCodes(result).includes(code), `expected ${code}, got ${issueCodes(result).join(', ')}`)
}

function sidecars(dbPath) {
  return { wal: existsSync(`${dbPath}-wal`), shm: existsSync(`${dbPath}-shm`) }
}

function updateSnapshot(directory, db, snapshot) {
  writeSnapshot(directory, snapshot)
  recordSnapshot(db, snapshot)
  return snapshot
}

// --- child process synchronization helpers ---------------------------------

function spawnNode(script, env = {}) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...CLEAN_ENV, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const handle = { child, stdout: '', stderr: '', exited: false, exit: null }
  child.stdin.on('error', () => {})
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => { handle.stdout += chunk })
  child.stderr.on('data', (chunk) => { handle.stderr += chunk })
  handle.exitPromise = new Promise((resolveExit) => {
    let settled = false
    const settle = (result) => {
      if (settled) return
      settled = true
      handle.exited = true
      handle.exit = result
      resolveExit(result)
    }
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
    const onData = () => {
      if (handle.stdout.includes(needle)) finish()
    }
    const onExit = () => {
      if (handle.stdout.includes(needle)) finish()
      else finish(new Error(`child exited before "${text}" (${JSON.stringify(handle.exit)}): ${handle.stderr}`))
    }
    timer = setTimeout(() => finish(new Error(`timed out waiting for "${text}": ${handle.stderr}`)), timeoutMs)
    handle.child.stdout.on('data', onData)
    handle.child.on('exit', onExit)
    onData()
  })
}

function waitForExit(handle, timeoutMs = 15_000) {
  if (handle.exited) return Promise.resolve(handle.exit)
  return new Promise((resolveExit, rejectExit) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      rejectExit(new Error(`timed out waiting for child exit: ${handle.stderr}`))
    }, timeoutMs)
    handle.exitPromise.then((result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveExit(result)
    })
  })
}

async function cleanupChildren(handles) {
  for (const handle of handles) {
    if (!handle.exited) handle.child.kill('SIGKILL')
  }
  await Promise.all(handles.map((handle) => (
    handle.exited ? Promise.resolve() : waitForExit(handle, 2000).catch(() => {})
  )))
}

// --- schema, migrations, pragmas --------------------------------------------

test('openStore sets WAL, busy_timeout, foreign_keys and migrates user_version to 8', () => {
  withTempDir((directory) => {
    const dbPath = join(directory, 'schema.db')
    const db = openStore(dbPath)
    try {
      assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
      assert.equal(db.pragma('busy_timeout', { simple: true }), 5000)
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
      assert.equal(db.pragma('user_version', { simple: true }), STORE_SCHEMA_VERSION)
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
      assert.deepEqual(tables, ['assignment_state', 'command_log', 'events', 'gates', 'inbox_state', 'leases', 'merge_intents', 'merges', 'meta', 'plan_state', 'reviews', 'submissions', 'sync_run', 'sync_state', 'task_state'])
      const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
      assert.equal(tableSql.length, 15)
      assert.ok(tableSql.every((row) => row.sql.trimEnd().endsWith('STRICT')))
      assert.throws(
        () => db.prepare(`
          INSERT INTO assignment_state (assignment_id, task_id, state, reserved_at)
          VALUES ('A1', 'missing-task', 'reserved', '${at(1)}')
        `).run(),
        /FOREIGN KEY/u,
      )
      assert.throws(
        () => db.prepare(`
          INSERT INTO plan_state (plan_id, project_id, rev, status, goal, autonomy, updated_at)
          VALUES ('P9', 'proj', 1, 'unknown', 'goal', 'manual', '${at(1)}')
        `).run(),
        /CHECK/u,
      )
    } finally {
      db.close()
    }
  })
})

test('openStore refuses a database whose user_version is newer than supported', () => {
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory)
    withWritable(dbPath, (db) => {
      db.pragma('user_version = 9')
    })
    assert.throws(() => openStore(dbPath), /版本不支持: unsupported database schema version: 9/u)
  })
})

test('v7 migration preserves pending state and a recoverable backup', () => withTempDirAsync(async (dir) => {
  const { dbPath, snapshot } = createClosedStore(dir, { events: assignmentEvents() })
  const backup = join(dir, 'backup.db')
  const db = openStore(dbPath)
  try {
    legacyStore(db, 7)
    db.exec(`INSERT INTO sync_state VALUES ('T1','pr','1','c','w',2,'old',1,'error',3);
      INSERT INTO sync_run VALUES (1,'S',1,'run',1,2,3)`)
    await backupStore(db, backup)
  } finally { db.close() }
  const rows = db => ['sync_state', 'sync_run', 'events', 'meta'].map(name => db.prepare('SELECT * FROM ' + name).all())
  const before = withReadOnly(backup, rows)
  assertOk(verifyStore(snapshot, dbPath))
  withReadOnly(dbPath, db => assert.equal(db.pragma('user_version', { simple: true }), 7))
  withWritable(dbPath, db => {
    assert.deepEqual(rows(db), before)
    assert.equal(readStateRows(db).assignments[0].branch, null)
    assert.equal(db.pragma('table_list').find(row => row.name === 'sync_state').strict, 1)
    db.exec("INSERT INTO sync_state VALUES ('T1','branch','1',NULL,NULL,NULL,NULL,NULL,NULL,1)")
    assert.throws(() => db.exec("UPDATE sync_state SET field='bad'"), /CHECK/)
    assert.throws(() => db.exec("UPDATE sync_state SET field='pr'"), /UNIQUE/)
  })
  assertOk(verifyStore(snapshot, backup))
  assert.deepEqual(withReadOnly(backup, rows), before)
  withWritable(backup, db => assert.deepEqual(rows(db), before))
}))

test('v4 stores remain readable through read-only entries and openStore migrates them to v8 without data loss', () => {
  withTempDir((directory) => {
    const { dbPath, snapshot } = createClosedStore(directory, { events: [createdEvent(1)] })
    withWritable(dbPath, (db) => {
      legacyStore(db, 4)
    })
    const beforeDb = openReadOnlyStore(dbPath)
    const eventsBefore = readPersistedEvents(beforeDb)
    beforeDb.close()
    const readOnly = openCurrentReadOnlyStore(dbPath)
    try {
      assert.equal(readOnly.pragma('user_version', { simple: true }), 4)
    } finally {
      readOnly.close()
    }
    assert.ok(readTaskStatuses(dbPath) instanceof Map)
    assert.ok(readTaskShowStates(dbPath).tasks instanceof Map)
    assertOk(verifyStore(snapshot, dbPath))
    const migrated = openStore(dbPath)
    try {
      assert.equal(migrated.pragma('user_version', { simple: true }), STORE_SCHEMA_VERSION)
      const tables = migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sync_run', 'sync_state') ORDER BY name").all()
      assert.deepEqual(tables.map((row) => row.name), ['sync_run', 'sync_state'])
      assert.deepEqual(readPersistedEvents(migrated), eventsBefore)
      assertOk(verifyStore(snapshot, dbPath))
    } finally {
      migrated.close()
    }
  })
})

test('sync reads the first Inflight and last done event ahead of assignment and Finish fallbacks', () => {
  withTempDir((root) => {
    const events = fullSequenceEvents()
    events[2].at = '2026-12-06T07:59:00.000Z'
    events.at(-1).at = '2026-12-06T08:00:00.000Z'
    const { dbPath, snapshot } = createClosedStore(root, {
      events, snapshot: snapshotWith([snapshotTask('T1', { finish: finish() })]),
    })
    writeFileSync(join(root, 'package.json'), JSON.stringify({ repository: 'https://github.com/test/project' }))
    withWritable(dbPath, (db) => {
      legacyStore(db, 5)
    db.prepare("INSERT INTO merge_intents VALUES ('T1','i',2,?,'m',?,'s',?,NULL)").run(HEAD_SHA, at(1), at(1))
      db.prepare("UPDATE assignment_state SET started_at = '2026-12-06T09:00:00.000Z'").run()
    })
    const { targetsByTask } = readLocalTargets({ root, dbPath, snapshot, mapping: loadMapping().value })
    const targets = targetsByTask.get('T1')
    assert.equal(targets.get('startDate'), '2026-12-05')
    assert.equal(targets.get('dueDate'), '2026-12-06')
    assert.equal(targets.get('pr'), 'https://github.com/test/project/pull/1')
  })
})

test('events reject UPDATE, DELETE and INSERT OR REPLACE at the table layer', () => {
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory, { events: [createdEvent(1)] })
    withWritable(dbPath, (db) => {
      assert.throws(() => db.prepare('UPDATE events SET actor = ? WHERE seq = 1').run('user'), /append-only/u)
      assert.throws(() => db.prepare('DELETE FROM events WHERE seq = 1').run(), /append-only/u)
      assert.throws(
        () => db.prepare(`
          INSERT OR REPLACE INTO events (seq, at, project_id, type, actor, payload, hash)
          VALUES (1, ?, 'proj', 'plan.created', 'user', '{}', '${'f'.repeat(64)}')
        `).run(at(1)),
        /append-only/u,
      )
      assert.throws(
        () => db.prepare(`
          INSERT INTO events (seq, at, project_id, type, actor, payload, hash)
          VALUES (1, ?, 'proj', 'plan.created', 'user', '{}', '${'f'.repeat(64)}')
        `).run(at(1)),
        /append-only/u,
      )
      const rows = readPersistedEvents(db)
      assert.equal(rows.length, 1)
      assert.equal(rows[0].actor, 'plugin')
      assert.equal(rows[0].type, 'plan.created')
    })
  })
})

// --- positive lifecycle and direct verification -----------------------------

test('index matches after every event of a complete task lifecycle', () => {
  withTempDir((directory) => {
    const noFinish = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, noFinish)
    const dbPath = join(directory, 'runtime.db')
    const db = openStore(dbPath)
    try {
      recordSnapshot(db, noFinish)
      const events = fullSequenceEvents()
      for (const next of events.slice(0, 11)) {
        seedSubmissionRow(db, appendEvents(db, [next]).events)
        const result = verifyStore(noFinish, dbPath)
        assertOk(result)
        assert.deepEqual(result.issues, [])
      }

      const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
      updateSnapshot(directory, db, finished)
      appendEvents(db, [events[11]])
      const warning = verifyStore(finished, dbPath)
      assertOk(warning)
      assert.ok(warning.issues.some((issue) => issue.severity === 'warning' && issue.code === 'finish_before_done'))

      seedSubmissionRow(db, appendEvents(db, [events[12]]).events)
      const done = verifyStore(finished, dbPath)
      assertOk(done)
      assert.deepEqual(done.issues, [])
      assert.deepEqual([...readTaskStatuses(dbPath)], [['T1', 'done']])
    } finally {
      db.close()
    }
  })
})

test('appendEvents assigns contiguous seq, returns canonical events, and enforces expectedLastSeq', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, snapshot)
    const dbPath = join(directory, 'runtime.db')
    const db = openStore(dbPath)
    try {
      recordSnapshot(db, snapshot)
      const first = appendEvents(db, [createdEvent(1)])
      assert.equal(first.events[0].seq, 1)
      assert.equal(first.projection.seq, 1)
      const batch = appendEvents(db, [
        event('plan.validated', { planId: 'P1', rev: 1, issues: [] }, 2),
        event('timer.cleared', { timerId: 'x' }, 3),
      ])
      assert.deepEqual(batch.events.map((entry) => entry.seq), [2, 3])
      assert.deepEqual(readPersistedEvents(db).map((entry) => entry.seq), [1, 2, 3])

      const expected = appendEvents(db, [event('plan.validated', { planId: 'P1', rev: 2, issues: [] }, 4)], { expectedLastSeq: 3 })
      assert.equal(expected.events[0].seq, 4)

      const beforeEvents = readPersistedEvents(db)
      const beforeRows = readStateRows(db)
      assert.throws(
        () => appendEvents(db, [event('plan.validated', { planId: 'P1', rev: 3, issues: [] }, 5)], { expectedLastSeq: 3 }),
        /expected last seq 3, got 4/u,
      )
      assert.deepEqual(readPersistedEvents(db), beforeEvents)
      assert.deepEqual(readStateRows(db), beforeRows)
      assert.throws(
        () => appendEvents(db, [event('plan.validated', { planId: 'P1', rev: 3, issues: [] }, 5, { seq: 5 })]),
        /must not include seq/u,
      )
      assert.deepEqual(readPersistedEvents(db), beforeEvents)
      assert.deepEqual(readStateRows(db), beforeRows)
      assertOk(verifyStore(snapshot, dbPath))
    } finally {
      db.close()
    }
  })
})

test('recordSnapshot writes the key and checksum and rejects a different plan_key', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, snapshot)
    const dbPath = join(directory, 'runtime.db')
    const db = openStore(dbPath)
    try {
      appendEvents(db, [createdEvent(1)])
      assert.equal(recordSnapshot(db, snapshot), snapshot.checksum)
      const other = snapshotWith([snapshotTask('T1')], { key: 'OTHER' })
      assert.throws(() => recordSnapshot(db, other), /plan_key is already recorded as "PT"/u)
    } finally {
      db.close()
    }
    assertOk(verifyStore(snapshot, dbPath))
  })
})

test('appendEvents rejects non-round-trippable payloads before writing events or state', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, snapshot)
    const dbPath = join(directory, 'runtime.db')
    const db = openStore(dbPath)
    try {
      recordSnapshot(db, snapshot)
      appendEvents(db, [createdEvent(1)])
      const beforeEvents = readPersistedEvents(db)
      const beforeRows = readStateRows(db)
      const sparse = []
      sparse[1] = 'x'
      const cyclic = {}
      cyclic.self = cyclic
      const invalidPayloads = [
        { planId: 'P1', rev: 1, issues: [Infinity] },
        { planId: 'P1', rev: 1, issues: [NaN] },
        { planId: 'P1', rev: 1, issues: [undefined] },
        { planId: 'P1', rev: 1, issues: [() => {}] },
        { planId: 'P1', rev: 1, issues: [1n] },
        { planId: 'P1', rev: 1, issues: [Symbol('x')] },
        { planId: 'P1', rev: 1, issues: [-0] },
        { planId: 'P1', rev: 1, issues: sparse },
        { planId: 'P1', rev: 1, issues: [new Date()] },
        { planId: 'P1', rev: 1, issues: [new Map()] },
        { planId: 'P1', rev: 1, issues: [Object.create({})] },
        { planId: 'P1', rev: 1, issues: [cyclic] },
      ]
      for (const payload of invalidPayloads) {
        assert.throws(() => appendEvents(db, [event('plan.validated', payload, 2)]))
        assert.deepEqual(readPersistedEvents(db), beforeEvents)
        assert.deepEqual(readStateRows(db), beforeRows)
      }

      const validPayload = { issues: [{ z: 1, a: 2 }], planId: 'P1', rev: 1 }
      const result = appendEvents(db, [event('plan.validated', validPayload, 2)])
      assert.deepEqual(result.events[0].payload, validPayload)
      assert.deepEqual(readPersistedEvents(db)[1], result.events[0])
      const storedText = db.prepare('SELECT payload FROM events WHERE seq = 2').get().payload
      assert.equal(storedText, canonicalJson(validPayload))
      assertOk(verifyStore(snapshot, dbPath))
    } finally {
      db.close()
    }
  })
})

test('appendEvents rejects unknown event types and illegal transitions with full rollback', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    writeSnapshot(directory, snapshot)
    const dbPath = join(directory, 'runtime.db')
    const db = openStore(dbPath)
    try {
      recordSnapshot(db, snapshot)
      appendEvents(db, [createdEvent(1)])
      const beforeEvents = readPersistedEvents(db)
      const beforeRows = readStateRows(db)
      assert.throws(() => appendEvents(db, [event('unknown.event', {}, 2)]), /unknown_event_type/u)
      assert.deepEqual(readPersistedEvents(db), beforeEvents)
      assert.deepEqual(readStateRows(db), beforeRows)

      const validNext = event('plan.validated', { planId: 'P1', rev: 1, issues: [] }, 2)
      const illegal = event('task.status_changed', {
        taskId: 'T1',
        from: 'pending',
        to: 'done',
        cause: 'merged',
        note: null,
      }, 3)
      assert.throws(() => appendEvents(db, [validNext, illegal]))
      assert.deepEqual(readPersistedEvents(db), beforeEvents)
      assert.deepEqual(readStateRows(db), beforeRows)
    } finally {
      db.close()
    }
  })
})

// --- negative controls: state tables and snapshot checks --------------------

test('index rejects modified, missing and extra state table rows', () => {
  const cases = [
    { name: 'plan field', sql: 'UPDATE plan_state SET rev = rev + 1' },
    { name: 'task field', sql: "UPDATE task_state SET status = 'blocked' WHERE task_id = 'T1'" },
    { name: 'task missing row', sql: "DELETE FROM task_state WHERE task_id = 'T1'" },
    { name: 'plan missing row', sql: 'DELETE FROM plan_state' },
    {
      name: 'task extra row',
      sql: `INSERT INTO task_state (task_id, plan_id, feature_id, title, status, attempts, plan_rev, ready_since, document_id)
            VALUES ('T9', 'P1', 'A', 'Extra', 'pending', 0, 1, NULL, NULL)`,
    },
    {
      name: 'plan extra row',
      sql: `INSERT INTO plan_state (plan_id, project_id, rev, status, goal, autonomy, updated_at)
            VALUES ('P9', 'proj', 1, 'active', 'Extra', 'manual', '${at(1)}')`,
    },
    { name: 'assignment branch', sql: "UPDATE assignment_state SET branch = 'task/PT-1-x'", assignment: true },
    { name: 'assignment field', sql: "UPDATE assignment_state SET state = 'released'", assignment: true },
    { name: 'assignment missing row', sql: 'DELETE FROM assignment_state', assignment: true },
    {
      name: 'assignment extra row',
      sql: `INSERT INTO assignment_state (assignment_id, task_id, state, reserved_at)
            VALUES ('A9', 'T1', 'reserved', '${at(1)}')`,
      assignment: true,
    },
  ]
  for (const entry of cases) {
    withTempDir((directory) => {
      const events = entry.assignment ? assignmentEvents() : [createdEvent(1)]
      const { dbPath, snapshot } = createClosedStore(directory, { events })
      withWritable(dbPath, (db) => {
        db.exec(entry.sql)
      })
      const result = verifyStore(snapshot, dbPath)
      assertInvalid(result, `state_${entry.name.includes('missing') ? 'missing_row' : entry.name.includes('extra') ? 'extra_row' : 'field_mismatch'}`)
    })
  }
})

test('index rejects stale checksum, different task set and completion mismatches', () => {
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory)
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')], { title: 'Changed title' }))
    assertInvalid(verifyStore(snapshotWith([snapshotTask('T1')], { title: 'Changed title' }), dbPath), 'snapshot_checksum_mismatch')
  })
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory)
    const wider = snapshotWith([snapshotTask('T1'), snapshotTask('T2')])
    withWritable(dbPath, (db) => {
      writeSnapshot(directory, wider)
      recordSnapshot(db, wider)
    })
    assertInvalid(verifyStore(wider, dbPath), 'task_set_mismatch')
  })
  withTempDir((directory) => {
    const { dbPath, snapshot } = createClosedStore(directory, { events: fullSequenceEvents() })
    withWritable(dbPath, (db) => {
      db.exec('DROP TRIGGER merges_no_delete; DELETE FROM merges;')
      const doneSeq = db.prepare('SELECT MAX(seq) AS seq FROM events').get().seq
      db.prepare("UPDATE meta SET value = ? WHERE key = 'merge_rows_after_seq'").run(String(doneSeq))
    })
    assertInvalid(verifyStore(snapshot, dbPath), 'done_without_finish')
  })
  withTempDir((directory) => {
    const { dbPath, snapshot } = createClosedStore(directory, { events: fullSequenceEvents() })
    const result = verifyStore(snapshot, dbPath)
    assertOk(result)
    assert.ok(result.issues.some((issue) => issue.severity === 'warning' && issue.code === 'finish_not_in_snapshot'))
  })
  withTempDir((directory) => {
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    const cancelled = [
      createdEvent(1),
      event('task.status_changed', { taskId: 'T1', from: 'pending', to: 'cancelled', cause: 'cancelled', note: null }, 2),
    ]
    const { dbPath } = createClosedStore(directory, { snapshot: finished, events: cancelled })
    assertInvalid(verifyStore(finished, dbPath), 'cancelled_with_finish')
  })
  withTempDir((directory) => {
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    const { dbPath } = createClosedStore(directory, { snapshot: finished, events: assignmentEvents() })
    const result = verifyStore(finished, dbPath)
    assertOk(result)
    assert.ok(result.issues.some((issue) => issue.severity === 'warning' && issue.code === 'finish_before_done'))
  })
})

test('index detects event actor and payload changes, tail deletion and reordering', () => {
  const events = [
    createdEvent(1),
    event('plan.validated', { planId: 'P1', rev: 1, issues: [] }, 2),
    event('timer.cleared', { timerId: 'x' }, 3),
  ]
  withTempDir((directory) => {
    const { dbPath, snapshot } = createClosedStore(directory, { events })
    withWritable(dbPath, (db) => {
      db.exec('DROP TRIGGER events_no_update')
      db.prepare("UPDATE events SET actor = 'user' WHERE seq = 2").run()
    })
    assertInvalid(verifyStore(snapshot, dbPath), 'event_hash_mismatch')
  })
  withTempDir((directory) => {
    const { dbPath, snapshot } = createClosedStore(directory, { events })
    withWritable(dbPath, (db) => {
      db.exec('DROP TRIGGER events_no_update')
      db.prepare('UPDATE events SET payload = ? WHERE seq = 2').run(canonicalJson({ planId: 'P1', rev: 2, issues: [] }))
    })
    assertInvalid(verifyStore(snapshot, dbPath), 'event_hash_mismatch')
  })
  withTempDir((directory) => {
    const { dbPath, snapshot } = createClosedStore(directory, { events })
    withWritable(dbPath, (db) => {
      db.exec('DROP TRIGGER events_no_delete')
      db.prepare('DELETE FROM events WHERE seq = 3').run()
    })
    assertInvalid(verifyStore(snapshot, dbPath), 'events_head_mismatch')
  })
  withTempDir((directory) => {
    const { dbPath, snapshot } = createClosedStore(directory, { events })
    withWritable(dbPath, (db) => {
      db.exec('DROP TRIGGER events_no_update')
      db.prepare('UPDATE events SET seq = 99 WHERE seq = 3').run()
      db.prepare('UPDATE events SET seq = 3 WHERE seq = 2').run()
      db.prepare('UPDATE events SET seq = 2 WHERE seq = 99').run()
    })
    assertInvalid(verifyStore(snapshot, dbPath), 'event_hash_mismatch')
  })
})

// --- cross-process consistency and concurrency ------------------------------

test('index sees one read snapshot when another process commits between events and state reads', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events: [createdEvent(1)] })
    const commitScript = `
      import { openStore, appendEvents } from ${JSON.stringify(STORE_URL)}
      let db
      try {
        db = openStore(process.env.DB_PATH)
        appendEvents(db, ${JSON.stringify([
          event('task.status_changed', { taskId: 'T1', from: 'pending', to: 'ready', cause: 'deps_met', note: null }, 2),
        ])})
      } catch (error) {
        process.stderr.write(String(error?.stack ?? error))
        process.exitCode = 1
      } finally {
        db?.close()
      }
    `
    let childStatus = null
    const result = verifyStore(snapshot, dbPath, {
      afterEventsRead: () => {
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', commitScript], {
          cwd: ROOT,
          env: { ...CLEAN_ENV, DB_PATH: dbPath },
          encoding: 'utf8',
          timeout: 30_000,
        })
        childStatus = child.status
        assert.equal(child.status, 0, child.stderr)
      },
    })
    assert.equal(childStatus, 0)
    assertOk(result)
    assert.equal(readTaskStatuses(dbPath).get('T1'), 'ready')
    assertOk(verifyStore(snapshot, dbPath))
  })
})

test('first open finishes when another process migrates before the lock and under a process barrier', async () => {
  await withTempDirAsync(async (directory) => {
    const dbPath = join(directory, 'first-sync.db')
    const syncScript = `
      import { openStore } from ${JSON.stringify(STORE_URL)}
      import { readSync, writeSync } from 'node:fs'
      let db
      try {
        db = openStore(process.env.DB_PATH, {
          beforeMigrateLock: () => {
            writeSync(1, 'paused\\n')
            const buffer = Buffer.alloc(16)
            readSync(0, buffer, 0, buffer.length, null)
          },
        })
        writeSync(1, 'ok ' + db.pragma('user_version', { simple: true }) + '\\n')
      } catch (error) {
        writeSync(2, String(error?.stack ?? error))
        process.exitCode = 1
      } finally {
        db?.close()
      }
    `
    const handles = []
    try {
      const paused = spawnNode(syncScript, { DB_PATH: dbPath })
      handles.push(paused)
      await waitForText(paused, 'paused')
      const parent = openStore(dbPath)
      try {
        assert.equal(parent.pragma('user_version', { simple: true }), STORE_SCHEMA_VERSION)
      } finally {
        parent.close()
      }
      paused.child.stdin.write('go\n')
      const exit = await waitForExit(paused)
      assert.equal(exit.code, 0, paused.stderr)
      assert.match(paused.stdout, new RegExp(`^ok ${STORE_SCHEMA_VERSION}$`, 'mu'))
    } finally {
      await cleanupChildren(handles)
    }
  })

  await withTempDirAsync(async (directory) => {
    const dbPath = join(directory, 'first-many.db')
    const barrierScript = `
      import { openStore } from ${JSON.stringify(STORE_URL)}
      import { readSync, writeSync } from 'node:fs'
      writeSync(1, 'ready\\n')
      const buffer = Buffer.alloc(16)
      readSync(0, buffer, 0, buffer.length, null)
      let db
      try {
        db = openStore(process.env.DB_PATH)
        writeSync(1, 'ok ' + db.pragma('user_version', { simple: true }) + '\\n')
      } catch (error) {
        writeSync(2, String(error?.stack ?? error))
        process.exitCode = 1
      } finally {
        db?.close()
      }
    `
    const handles = []
    try {
      for (let index = 0; index < 6; index += 1) {
        const handle = spawnNode(barrierScript, { DB_PATH: dbPath })
        handles.push(handle)
        await waitForText(handle, 'ready')
      }
      for (const handle of handles) handle.child.stdin.write('go\n')
      const exits = await Promise.all(handles.map((handle) => waitForExit(handle)))
      for (let index = 0; index < handles.length; index += 1) {
        assert.equal(exits[index].code, 0, handles[index].stderr)
        assert.match(handles[index].stdout, new RegExp(`^ok ${STORE_SCHEMA_VERSION}$`, 'mu'))
      }
      withWritable(dbPath, (db) => {
        assert.equal(db.pragma('user_version', { simple: true }), STORE_SCHEMA_VERSION)
        assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 0)
      })
    } finally {
      await cleanupChildren(handles)
    }
  })
})

test('two processes append concurrently and both get contiguous seq values', async () => {
  await withTempDirAsync(async (directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events: [createdEvent(1)] })
    const handles = []
    try {
      for (let index = 0; index < 2; index += 1) {
        const script = `
          import { openStore, appendEvents } from ${JSON.stringify(STORE_URL)}
          import { readSync, writeSync } from 'node:fs'
          writeSync(1, 'ready\\n')
          const buffer = Buffer.alloc(16)
          readSync(0, buffer, 0, buffer.length, null)
          let db
          try {
            db = openStore(process.env.DB_PATH)
            const result = appendEvents(db, ${JSON.stringify([
              event('plan.validated', { planId: 'P1', rev: 1, issues: [`child ${index}`] }, 2),
            ])})
            writeSync(1, 'ok ' + result.events[0].seq + '\\n')
          } catch (error) {
            writeSync(2, String(error?.stack ?? error))
            process.exitCode = 1
          } finally {
            db?.close()
          }
        `
        const handle = spawnNode(script, { DB_PATH: dbPath })
        handles.push(handle)
        await waitForText(handle, 'ready')
      }
      for (const handle of handles) handle.child.stdin.write('go\n')
      const exits = await Promise.all(handles.map((handle) => waitForExit(handle)))
      const seqs = []
      for (let index = 0; index < handles.length; index += 1) {
        assert.equal(exits[index].code, 0, handles[index].stderr)
        const match = /^ok (\d+)$/mu.exec(handles[index].stdout)
        assert.ok(match, handles[index].stdout)
        seqs.push(Number(match[1]))
      }
      assert.deepEqual(seqs.sort((left, right) => left - right), [2, 3])
      const events = withReadOnly(dbPath, (db) => readPersistedEvents(db))
      assert.deepEqual(events.map((entry) => entry.seq), [1, 2, 3])
      assert.ok(events.some((entry) => entry.payload.issues?.[0] === 'child 0'))
      assert.ok(events.some((entry) => entry.payload.issues?.[0] === 'child 1'))
      assertOk(verifyStore(snapshot, dbPath))
    } finally {
      await cleanupChildren(handles)
    }
  })
})

test('a second writer waits while the first holds the lock instead of failing', async () => {
  await withTempDirAsync(async (directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events: [createdEvent(1)] })
    const contenderScript = `
      import { openStore, appendEvents } from ${JSON.stringify(STORE_URL)}
      import { readSync, writeSync } from 'node:fs'
      let db
      try {
        db = openStore(process.env.DB_PATH)
        // Announce the write-lock attempt from inside appendEvents while the holder
        // still owns the lock; the busy_timeout=0 probe confirms the conflict.
        const originalTransaction = db.transaction.bind(db)
        db.transaction = (fn) => {
          const execute = originalTransaction(fn)
          return {
            immediate: () => {
              writeSync(1, 'locking\\n')
              return execute.immediate()
            },
          }
        }
        writeSync(1, 'ready\\n')
        const buffer = Buffer.alloc(16)
        readSync(0, buffer, 0, buffer.length, null)
        const result = appendEvents(db, ${JSON.stringify([
          event('plan.validated', { planId: 'P1', rev: 1, issues: [] }, 2),
        ])})
        writeSync(1, 'done ' + result.events[0].seq + '\\n')
      } catch (error) {
        writeSync(2, String(error?.stack ?? error))
        process.exitCode = 1
      } finally {
        db?.close()
      }
    `
    const holderScript = `
      import { openStore } from ${JSON.stringify(STORE_URL)}
      import { readSync, writeSync } from 'node:fs'
      let db
      try {
        db = openStore(process.env.DB_PATH)
        db.exec('BEGIN IMMEDIATE')
        db.prepare("INSERT INTO meta (key, value) VALUES ('lock_probe', 'held') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
        writeSync(1, 'held\\n')
        const buffer = Buffer.alloc(16)
        readSync(0, buffer, 0, buffer.length, null)
        db.exec('COMMIT')
        writeSync(1, 'released\\n')
      } catch (error) {
        writeSync(2, String(error?.stack ?? error))
        process.exitCode = 1
      } finally {
        db?.close()
      }
    `
    const handles = []
    const busyProbe = openStore(dbPath)
    busyProbe.pragma('busy_timeout = 0')
    try {
      const contender = spawnNode(contenderScript, { DB_PATH: dbPath })
      handles.push(contender)
      await waitForText(contender, 'ready')
      const holder = spawnNode(holderScript, { DB_PATH: dbPath })
      handles.push(holder)
      await waitForText(holder, 'held')
      let busyError = null
      try { busyProbe.exec('BEGIN IMMEDIATE') } catch (error) { busyError = error }
      assert.equal(busyError?.code, 'SQLITE_BUSY', String(busyError))
      contender.child.stdin.write('go\n')
      await waitForText(contender, 'locking')
      assert.equal(contender.exited, false)
      assert.equal(contender.stdout.includes('done'), false)
      assert.equal(holder.exited, false)
      let busyWhileWaiting = null
      try { busyProbe.exec('BEGIN IMMEDIATE') } catch (error) { busyWhileWaiting = error }
      assert.equal(busyWhileWaiting?.code, 'SQLITE_BUSY', String(busyWhileWaiting))
      holder.child.stdin.write('release\n')
      await waitForText(holder, 'released')
      await waitForText(contender, 'done 2')
      const holderExit = await waitForExit(holder)
      const contenderExit = await waitForExit(contender)
      assert.equal(holderExit.code, 0, holder.stderr)
      assert.equal(contenderExit.code, 0, contender.stderr)
      const events = withReadOnly(dbPath, (db) => readPersistedEvents(db))
      assert.deepEqual(events.map((entry) => entry.seq), [1, 2])
      const probe = withReadOnly(dbPath, (db) => db.prepare("SELECT value FROM meta WHERE key = 'lock_probe'").get().value)
      assert.equal(probe, 'held')
      assertOk(verifyStore(snapshot, dbPath))
    } finally {
      busyProbe.close()
      await cleanupChildren(handles)
    }
  })
})

// --- backup, read-only contract and CLI edge cases --------------------------

test('backupStore uses the backup API and the copy keeps events and state', async () => {
  await withTempDirAsync(async (directory) => {
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    writeSnapshot(directory, finished)
    const dbPath = join(directory, 'runtime.db')
    const backupPath = join(directory, 'backup', 'copy.db')
    const db = openStore(dbPath)
    try {
      recordSnapshot(db, finished)
      seedSubmissionRow(db, appendEvents(db, fullSequenceEvents()).events)
      const returned = await backupStore(db, backupPath)
      assert.equal(returned, backupPath)
      assert.equal(existsSync(backupPath), true)
      assert.equal(existsSync(dbPath), true)
      const originalEvents = readPersistedEvents(db)
      const originalRows = readStateRows(db)
      const copied = withReadOnly(backupPath, (copy) => ({
        events: readPersistedEvents(copy),
        rows: readStateRows(copy),
        integrity: copy.pragma('integrity_check', { simple: true }),
      }))
      assert.equal(copied.integrity, 'ok')
      assert.deepEqual(copied.events, originalEvents)
      assert.deepEqual(copied.rows, originalRows)
      assertOk(verifyStore(finished, backupPath))
    } finally {
      db.close()
    }
  })
})

test('index reports an orphan assignment stored on disk as foreign_key_violation', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events: [createdEvent(1)] })
    withWritable(dbPath, (db) => {
      db.pragma('foreign_keys = OFF')
      db.prepare(`
        INSERT INTO assignment_state (assignment_id, task_id, state, reserved_at)
        VALUES ('A_ORPHAN', 'MISSING', 'reserved', ?)
      `).run(at(1))
    })
    const result = verifyStore(snapshot, dbPath)
    assertInvalid(result, 'foreign_key_violation')
  })
})

test('CLI index returns 2 for a corrupt-but-openable database and a missing database, and show notes absence', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events: [createdEvent(1)] })
    let corruptOffset = 0
    withWritable(dbPath, (db) => {
      const pageSize = db.pragma('page_size', { simple: true })
      db.prepare("INSERT INTO meta (key, value) VALUES ('filler', ?)").run('x'.repeat(pageSize * 4))
      corruptOffset = pageSize * 2
    })
    const bytes = readFileSync(dbPath)
    bytes.fill(0xff, corruptOffset, corruptOffset + 128)
    writeFileSync(dbPath, bytes)
    const corrupt = runCli(directory, ['index', 'PT', '--db', dbPath])
    assert.equal(corrupt.status, 2, corrupt.stdout)
    assert.match(corrupt.stderr, /database_corrupt|integrity_check/u)

    const missing = runCli(directory, ['index', 'PT', '--db', join(directory, 'missing.db')])
    assert.equal(missing.status, 2, missing.stdout)
    assert.match(missing.stderr, /数据库不存在/u)

    const otherDir = join(directory, 'show-missing')
    writeSnapshot(otherDir, snapshot)
    const showMissing = runCli(otherDir, ['show', 'PT'])
    assert.equal(showMissing.status, 0, showMissing.stderr)
    assert.match(showMissing.stdout, /^运行数据库: 没有运行数据库$/mu)
  })
})

test('CLI index/show keep the main database unchanged and create WAL sidecars when reading a cold store', () => {
  withTempDir((directory) => {
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    const dbPath = join(directory, '.dsh-cowork', 'plan', 'PT.db')
    createClosedStore(directory, { snapshot: finished, events: fullSequenceEvents(), dbPath })
    assert.deepEqual(sidecars(dbPath), { wal: false, shm: false })
    const before = readFileSync(dbPath)
    const index = runCli(directory, ['index', 'PT'])
    assert.equal(index.status, 0, index.stderr || index.stdout)
    assert.match(index.stdout, /^通过 PT$/mu)
    assert.equal(readFileSync(dbPath).equals(before), true)
    assert.deepEqual(sidecars(dbPath), { wal: true, shm: true })

    const show = runCli(directory, ['show', 'PT'])
    assert.equal(show.status, 0, show.stderr || show.stdout)
    assert.match(show.stdout, /^运行数据库: 存在$/mu)
    assert.match(show.stdout, /^  运行状态: done$/mu)
    assert.match(show.stdout, /^  看板: Finish$/mu)
    assert.equal(readFileSync(dbPath).equals(before), true)
    assert.deepEqual(sidecars(dbPath), { wal: true, shm: true })

    const json = runCli(directory, ['show', 'PT', '--json'])
    assert.equal(json.status, 0, json.stderr)
    const parsed = JSON.parse(json.stdout)
    assert.equal(parsed.runtimeDatabase, 'present')
    assert.equal(parsed.tasks[0].status, 'done')
    assert.equal(parsed.tasks[0].boardColumn, 'Finish')
  })
})

test('Windows path helpers use node:path.win32 separators', () => {
  const root = 'C:\\repo'
  assert.equal(isOutsideRepo(root, 'C:\\repo2\\file.ts', win32), true)
  assert.equal(isOutsideRepo(root, 'C:\\repo\\src\\file.ts', win32), false)
  assert.deepEqual(repoRelativeSegments(root, 'src/a.ts', win32), ['src', 'a.ts'])
  assert.deepEqual(repoRelativeSegments(root, 'src\\a.ts', win32), ['src', 'a.ts'])
  assert.equal(repoRelativeSegments(root, '../outside.ts', win32), null)
  assert.equal(repoRelativeSegments(root, 'C:/absolute.ts', win32), null)
  assert.equal(repoRelativeSegments(root, '/absolute.ts', win32), null)
})
