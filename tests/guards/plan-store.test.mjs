import '../support/ts-hook.mjs'

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { isOutsideRepo, repoRelativeSegments } from '../../tools/plan/paths.mjs'
import {
  STORE_SCHEMA_VERSION,
  appendEvents,
  backupStore,
  openReadOnlyStore,
  openStore,
  readPersistedEvents,
  readStateRows,
  readTaskStatuses,
  verifyStore,
} from '../../tools/plan/store.mjs'

const { plan, feature, task, assignment } = await import('../fixtures/plan-builders.mjs')

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const CLI = join(ROOT, 'tools', 'plan', 'cli.mjs')
const STORE_URL = pathToFileURL(join(ROOT, 'tools', 'plan', 'store.mjs')).href

const T0 = Date.parse('2026-12-06T06:00:00.000Z')
const HEAD_SHA = 'a'.repeat(40)

function at(seq) {
  return new Date(T0 + seq * 60_000).toISOString()
}

function ev(seq, type, payload, actor = 'plugin') {
  return { seq, at: at(seq), projectId: 'proj', type, actor, payload }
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

function setMeta(db, snapshot) {
  const upsert = db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `)
  upsert.run('plan_key', snapshot.key)
  upsert.run('snapshot_checksum', snapshot.checksum)
}

function createdEvent(seq = 1, overrides = {}) {
  return ev(seq, 'plan.created', {
    plan: plan({ planId: 'P1', projectId: 'proj', status: 'active' }),
    features: [feature('A')],
    tasks: [task('T1', 'A', { status: 'pending', readySince: null, ...overrides })],
  })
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
    ev(2, 'task.status_changed', { taskId: 'T1', from: 'pending', to: 'ready', cause: 'deps_met', note: null }),
    ev(3, 'task.status_changed', { taskId: 'T1', from: 'ready', to: 'reserved', cause: 'scheduled', note: null }),
    ev(4, 'assignment.reserved', { assignment: reservedAssignment() }),
    ev(5, 'task.status_changed', { taskId: 'T1', from: 'reserved', to: 'dispatched', cause: 'scheduled', note: null }),
    ev(6, 'assignment.dispatched', {
      assignmentId: 'A1',
      topicId: 'topic-a',
      sessionId: 'S1',
      route: 'create',
      sessionTokens: 100,
    }),
    ev(7, 'task.status_changed', { taskId: 'T1', from: 'dispatched', to: 'running', cause: 'first_turn', note: null }),
    ev(8, 'assignment.progress', { assignmentId: 'A1', at: at(8), sessionTokens: 250 }),
  ]
}

function fullSequenceEvents() {
  return [
    ...assignmentEvents(),
    ev(9, 'task.status_changed', { taskId: 'T1', from: 'running', to: 'reported', cause: 'reported_done', note: null }),
    ev(10, 'task.status_changed', { taskId: 'T1', from: 'reported', to: 'in_review', cause: 'review_requested', note: null }),
    ev(11, 'task.status_changed', { taskId: 'T1', from: 'in_review', to: 'merge_ready', cause: 'review_pass', note: null }),
    ev(12, 'assignment.released', { assignmentId: 'A1', reason: 'done' }),
    ev(13, 'task.status_changed', { taskId: 'T1', from: 'merge_ready', to: 'done', cause: 'merged', note: null }),
  ]
}

function finish() {
  return { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: HEAD_SHA }
}

function createStore(directory, options = {}) {
  const snapshot = options.snapshot ?? snapshotWith([snapshotTask('T1')])
  writeSnapshot(directory, snapshot)
  const dbPath = options.dbPath ?? join(directory, 'runtime.db')
  const db = openStore(dbPath)
  const events = options.events ?? [createdEvent(1)]
  if (events.length > 0) appendEvents(db, events)
  if (options.meta !== false) setMeta(db, snapshot)
  return { db, dbPath, snapshot }
}

function createClosedStore(directory, options = {}) {
  const created = createStore(directory, options)
  created.db.close()
  return created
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

function runCli(cwd, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
  })
}

function indexPath(directory, dbPath, extra = []) {
  return runCli(directory, ['index', 'PT', '--db', dbPath, ...extra])
}

function indexJson(directory, dbPath) {
  const result = indexPath(directory, dbPath, ['--json'])
  return { status: result.status, stderr: result.stderr, payload: result.status === 0 ? JSON.parse(result.stdout) : null, stdout: result.stdout }
}

function rewriteSnapshotWithMeta(directory, db, snapshot) {
  writeSnapshot(directory, snapshot)
  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run(snapshot.checksum, 'snapshot_checksum')
  return snapshot
}

function withTriggersDropped(db) {
  db.exec('DROP TRIGGER events_no_update; DROP TRIGGER events_no_delete;')
}

// --- schema, migrations, pragmas --------------------------------------------

test('openStore sets WAL, busy_timeout, foreign_keys and migrates user_version to 1', () => {
  withTempDir((directory) => {
    const dbPath = join(directory, 'schema.db')
    const db = openStore(dbPath)
    assert.equal(db.pragma('journal_mode', { simple: true }), 'wal')
    assert.equal(db.pragma('busy_timeout', { simple: true }), 5000)
    assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
    assert.equal(db.pragma('user_version', { simple: true }), STORE_SCHEMA_VERSION)
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name)
    assert.deepEqual(tables, ['assignment_state', 'events', 'meta', 'plan_state', 'task_state'])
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
    db.close()
  })
})

test('openStore refuses a database whose user_version is newer than supported', () => {
  withTempDir((directory) => {
    const { db, dbPath } = createStore(directory)
    db.pragma('user_version = 2')
    db.close()
    assert.throws(() => openStore(dbPath), /unsupported database schema version: 2/u)
  })
})

test('events are append-only: UPDATE and DELETE triggers reject both operations', () => {
  withTempDir((directory) => {
    const { db } = createStore(directory)
    assert.throws(() => db.prepare('UPDATE events SET actor = ? WHERE seq = 1').run('user'), /append-only/u)
    assert.throws(() => db.prepare('DELETE FROM events WHERE seq = 1').run(), /append-only/u)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 1)
    db.close()
  })
})

// --- positive event sequence and CLI index ----------------------------------

test('index matches after every event of a complete task lifecycle', async () => {
  await withTempDir((directory) => {
    const noFinish = snapshotWith([snapshotTask('T1')])
    const { db, dbPath } = createStore(directory, { snapshot: noFinish, events: [] })
    const events = fullSequenceEvents()
    for (const event of events.slice(0, 11)) {
      appendEvents(db, [event])
      const result = indexJson(directory, dbPath)
      assert.equal(result.status, 0, result.stderr || result.stdout)
      assert.equal(result.payload.ok, true)
      assert.deepEqual(result.payload.issues, [])
    }

    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    rewriteSnapshotWithMeta(directory, db, finished)
    appendEvents(db, [events[11]])
    const warning = indexJson(directory, dbPath)
    assert.equal(warning.status, 0, warning.stderr || warning.stdout)
    assert.equal(warning.payload.ok, true)
    assert.ok(warning.payload.issues.some((issue) => issue.severity === 'warning' && issue.code === 'finish_before_done'))

    appendEvents(db, [events[12]])
    const done = indexJson(directory, dbPath)
    assert.equal(done.status, 0, done.stderr || done.stdout)
    assert.deepEqual(done.payload.issues, [])
    db.close()
  })
})

test('index CLI output is stable and supports --json', () => {
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory)
    const first = indexPath(directory, dbPath)
    const second = indexPath(directory, dbPath)
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /^通过 PT$/mu)
    assert.equal(first.stdout, second.stdout)
    assert.equal(first.stderr, second.stderr)
    const json = runCli(directory, ['index', 'PT', '--db', dbPath, '--json'])
    assert.equal(json.status, 0, json.stderr)
    assert.deepEqual(JSON.parse(json.stdout), { ok: true, key: 'PT', issues: [] })
  })
})

// --- negative controls: state tables ----------------------------------------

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
      const { db, dbPath } = createStore(directory, { events })
      db.exec(entry.sql)
      db.close()
      const result = indexPath(directory, dbPath)
      assert.equal(result.status, 1, `${entry.name}: ${result.stdout}${result.stderr}`)
      assert.match(result.stdout, /state_(?:field_mismatch|missing_row|extra_row)/u, entry.name)
    })
  }
})

test('index rejects tampered, deleted, skipped and unknown-type events', () => {
  withTempDir((directory) => {
    const events = assignmentEvents().slice(0, 3)
    const { db, dbPath } = createStore(directory, { events })
    withTriggersDropped(db)
    const payload = JSON.parse(db.prepare('SELECT payload FROM events WHERE seq = 2').get().payload)
    payload.to = 'blocked'
    db.prepare('UPDATE events SET payload = ? WHERE seq = 2').run(JSON.stringify(payload))
    db.close()
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 1, result.stdout)
  })
  withTempDir((directory) => {
    const events = assignmentEvents().slice(0, 3)
    const { db, dbPath } = createStore(directory, { events })
    withTriggersDropped(db)
    db.prepare('DELETE FROM events WHERE seq = ?').run(3)
    db.close()
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 1, result.stdout)
  })
  withTempDir((directory) => {
    const events = [createdEvent(1), ev(2, 'plan.validated', { planId: 'P1', rev: 1, issues: [] })]
    const { db, dbPath } = createStore(directory, { events })
    withTriggersDropped(db)
    db.prepare('UPDATE events SET seq = ? WHERE seq = ?').run(3, 2)
    db.close()
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /event_seq_gap/u)
  })
  withTempDir((directory) => {
    const events = [createdEvent(1), ev(2, 'plan.validated', { planId: 'P1', rev: 1, issues: [] })]
    const { db, dbPath } = createStore(directory, { events })
    withTriggersDropped(db)
    db.prepare("UPDATE events SET type = 'unknown.event' WHERE seq = 2").run()
    db.close()
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /unknown_event_type/u)
  })
})

test('appendEvents rejects a backwards event and leaves the database unchanged', () => {
  withTempDir((directory) => {
    const { db } = createStore(directory)
    const before = readPersistedEvents(db)
    assert.throws(
      () => appendEvents(db, [ev(1, 'plan.validated', { planId: 'P1', rev: 1, issues: [] })]),
      /contiguous/u,
    )
    assert.deepEqual(readPersistedEvents(db), before)
    db.close()
  })
})

test('appendEvents rejects an illegal transition and rolls back the whole batch', () => {
  withTempDir((directory) => {
    const { db } = createStore(directory)
    const beforeEvents = readPersistedEvents(db)
    const beforeRows = readStateRows(db)
    const validNext = ev(2, 'plan.validated', { planId: 'P1', rev: 1, issues: [] })
    const illegal = ev(3, 'task.status_changed', {
      taskId: 'T1',
      from: 'pending',
      to: 'done',
      cause: 'merged',
      note: null,
    })
    assert.throws(() => appendEvents(db, [validNext, illegal]))
    assert.deepEqual(readPersistedEvents(db), beforeEvents)
    assert.deepEqual(readStateRows(db), beforeRows)
    db.close()
  })
})

// --- negative controls: snapshot and completion checks ----------------------

test('index rejects a stale snapshot checksum and a different task set', () => {
  withTempDir((directory) => {
    const { db, dbPath } = createStore(directory)
    const changed = snapshotWith([snapshotTask('T1')], { title: 'Changed title' })
    writeSnapshot(directory, changed)
    db.close()
    const stale = indexPath(directory, dbPath)
    assert.equal(stale.status, 1, stale.stdout)
    assert.match(stale.stdout, /snapshot_checksum_mismatch/u)
  })
  withTempDir((directory) => {
    const { db, dbPath, snapshot } = createStore(directory)
    const wider = snapshotWith([snapshotTask('T1'), snapshotTask('T2')])
    rewriteSnapshotWithMeta(directory, db, wider)
    assert.notEqual(wider.checksum, snapshot.checksum)
    db.close()
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /task_set_mismatch/u)
  })
})

test('index treats done-without-finish and cancelled-with-finish as errors', () => {
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory, { events: fullSequenceEvents() })
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /done_without_finish/u)
  })
  withTempDir((directory) => {
    const cancelled = [
      createdEvent(1),
      ev(2, 'task.status_changed', { taskId: 'T1', from: 'pending', to: 'cancelled', cause: 'cancelled', note: null }),
    ]
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    const { dbPath } = createClosedStore(directory, { snapshot: finished, events: cancelled })
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 1, result.stdout)
    assert.match(result.stdout, /cancelled_with_finish/u)
  })
})

test('index warns when snapshot has finish before the table reaches done', () => {
  withTempDir((directory) => {
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    const { dbPath } = createClosedStore(directory, { snapshot: finished, events: assignmentEvents() })
    const result = indexPath(directory, dbPath)
    assert.equal(result.status, 0, result.stderr || result.stdout)
    assert.match(result.stdout, /finish_before_done/u)
  })
})

test('index exits 2 for unsupported version, corrupt file and missing database', () => {
  withTempDir((directory) => {
    const { db, dbPath } = createStore(directory)
    db.pragma('user_version = 2')
    db.close()
    const version = indexPath(directory, dbPath)
    assert.equal(version.status, 2, version.stdout)
    assert.match(version.stderr, /unsupported schema version/u)
  })
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory)
    writeFileSync(dbPath, Buffer.from('not a sqlite database at all'))
    const corrupt = indexPath(directory, dbPath)
    assert.equal(corrupt.status, 2, corrupt.stdout)
  })
  withTempDir((directory) => {
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const missing = indexPath(directory, join(directory, 'missing.db'))
    assert.equal(missing.status, 2, missing.stdout)
    assert.match(missing.stderr, /数据库不存在/u)
  })
})

// --- backup, concurrency, read-only behavior --------------------------------

test('backupStore uses the backup API and the copy keeps events and state', async () => {
  await withTempDirAsync(async (directory) => {
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    const { db, dbPath, snapshot } = createStore(directory, { snapshot: finished, events: fullSequenceEvents() })
    const backupPath = join(directory, 'backup', 'copy.db')
    const returned = await backupStore(db, backupPath)
    assert.equal(returned, backupPath)
    assert.equal(existsSync(backupPath), true)
    assert.deepEqual(readPersistedEvents(openReadOnlyStore(backupPath)), readPersistedEvents(db))
    const copy = openReadOnlyStore(backupPath)
    assert.deepEqual(readStateRows(copy), readStateRows(db))
    copy.close()
    const verified = verifyStore(snapshot, backupPath)
    assert.equal(verified.status, 'ok', JSON.stringify(verified.issues))
    db.close()
    assert.equal(existsSync(dbPath), true)
  })
})

test('two connections: the second writer waits for the first lock and then succeeds', async () => {
  await withTempDirAsync(async (directory) => {
    const { dbPath } = createClosedStore(directory, { events: [], meta: false })
    const holderScript = `
      import { openStore } from ${JSON.stringify(STORE_URL)}
      const db = openStore(process.env.DB_PATH)
      db.exec('BEGIN IMMEDIATE')
      db.prepare("INSERT INTO meta (key, value) VALUES ('lock_probe', 'held') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()
      process.stdout.write('held\\n')
      process.stdin.once('data', () => {
        db.exec('COMMIT')
        db.close()
        process.exit(0)
      })
    `
    const contenderScript = `
      import { openStore, appendEvents } from ${JSON.stringify(STORE_URL)}
      const db = openStore(process.env.DB_PATH)
      process.stdout.write('contending\\n')
      try {
        appendEvents(db, ${JSON.stringify([createdEvent(1)])})
        process.stdout.write('done\\n')
        db.close()
        process.exit(0)
      } catch (error) {
        process.stderr.write(String(error?.stack ?? error))
        db.close()
        process.exit(1)
      }
    `
    const spawnChild = (script) => spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      env: { ...process.env, DB_PATH: dbPath },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const waitLine = (child, expected) => new Promise((resolveLine, rejectLine) => {
      let buffer = ''
      let errorText = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => { errorText += chunk })
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        buffer += chunk
        if (buffer.includes(`${expected}\n`)) resolveLine()
      })
      child.on('error', rejectLine)
      child.on('exit', (code) => {
        if (!buffer.includes(`${expected}\n`)) rejectLine(new Error(`child exited ${code} before ${expected}: ${errorText}`))
      })
    })
    const waitExit = (child) => new Promise((resolveExit) => {
      child.on('exit', (code, signal) => resolveExit({ code, signal }))
    })

    const holder = spawnChild(holderScript)
    await waitLine(holder, 'held')
    const contender = spawnChild(contenderScript)
    await waitLine(contender, 'contending')
    holder.stdin.end('release\n')
    const holderExit = await waitExit(holder)
    const contenderExit = await waitExit(contender)
    assert.equal(holderExit.code, 0, `holder exit: ${JSON.stringify(holderExit)}`)
    assert.equal(contenderExit.code, 0, `contender exit: ${JSON.stringify(contenderExit)}`)
    const db = openReadOnlyStore(dbPath)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 1)
    assert.equal(db.prepare("SELECT value FROM meta WHERE key = 'lock_probe'").get().value, 'held')
    db.close()
  })
})

test('index and show leave the database main file byte-for-byte unchanged', () => {
  withTempDir((directory) => {
    const finished = snapshotWith([snapshotTask('T1', { finish: finish() })])
    const dbPath = join(directory, '.dsh-cowork', 'plan', 'PT.db')
    const { db } = createStore(directory, { snapshot: finished, events: fullSequenceEvents(), dbPath })
    db.close()
    const before = readFileSync(dbPath)
    const index = runCli(directory, ['index', 'PT'])
    assert.equal(index.status, 0, index.stderr || index.stdout)
    const afterIndex = readFileSync(dbPath)
    assert.equal(afterIndex.equals(before), true)

    const show = runCli(directory, ['show', 'PT'])
    assert.equal(show.status, 0, show.stderr || show.stdout)
    assert.match(show.stdout, /^运行数据库: 存在$/mu)
    assert.match(show.stdout, /^  运行状态: done$/mu)
    assert.match(show.stdout, /^  看板: Finish$/mu)
    const afterShow = readFileSync(dbPath)
    assert.equal(afterShow.equals(afterIndex), true)

    const json = runCli(directory, ['show', 'PT', '--json'])
    const parsed = JSON.parse(json.stdout)
    assert.equal(parsed.runtimeDatabase, 'present')
    assert.equal(parsed.tasks[0].status, 'done')
    assert.equal(parsed.tasks[0].boardColumn, 'Finish')
  })
})

test('show notes 没有运行数据库 when the store file is absent and still exits 0', () => {
  withTempDir((directory) => {
    writeSnapshot(directory, snapshotWith([snapshotTask('T1')]))
    const show = runCli(directory, ['show', 'PT'])
    assert.equal(show.status, 0, show.stderr)
    assert.match(show.stdout, /^运行数据库: 没有运行数据库$/mu)
    const json = runCli(directory, ['show', 'PT', '--json'])
    assert.equal(json.status, 0, json.stderr)
    assert.equal(JSON.parse(json.stdout).runtimeDatabase, 'missing')
  })
})

test('readTaskStatuses reads task states read-only without migrating', () => {
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory)
    assert.deepEqual([...readTaskStatuses(dbPath)], [['T1', 'pending']])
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
