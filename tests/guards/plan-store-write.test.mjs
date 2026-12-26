import '../support/ts-hook.mjs'

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, snapshotChecksum } from '../../tools/plan/snapshot.mjs'
import { runCli as runPlanCli } from '../../tools/plan/cli.mjs'
import {
  appendEvents,
  openStore,
  readPersistedEvents,
  readStateRows,
  readTaskStatuses,
  recordSnapshot,
  verifyStore,
} from '../../tools/plan/store.mjs'

const { plan, feature, task } = await import('../fixtures/plan-builders.mjs')

const T0 = Date.parse('2026-12-06T06:00:00.000Z')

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

function createdEvent(seqHint = 1, taskOverrides = {}) {
  return event('plan.created', {
    plan: plan({ planId: 'P1', projectId: 'proj', status: 'active' }),
    features: [feature('A')],
    tasks: [task('T1', 'A', { status: 'pending', readySince: null, ...taskOverrides })],
  }, seqHint)
}

function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-store-write-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

async function withTempDirAsync(run) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-plan-store-write-'))
  try {
    return await run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function writeSnapshot(directory, snapshot) {
  mkdirSync(join(directory, '.plan'), { recursive: true })
  writeFileSync(join(directory, '.plan', `${snapshot.key}.lock.json`), `${JSON.stringify(snapshot, null, 2)}\n`)
}

function createClosedStore(directory, options = {}) {
  const snapshot = options.snapshot ?? snapshotWith([snapshotTask('T1')])
  writeSnapshot(directory, snapshot)
  const dbPath = options.dbPath ?? join(directory, 'runtime.db')
  const db = openStore(dbPath)
  try {
    if (options.events !== undefined) appendEvents(db, options.events)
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

async function runCliInProcess(cwd, args) {
  let stdout = ''
  let stderr = ''
  const status = await runPlanCli(args, {
    cwd,
    stdout: { write: (text) => { stdout += text } },
    stderr: { write: (text) => { stderr += text } },
    resolveCheckoutRoot: (root) => root,
  })
  return { status, stdout, stderr }
}

function rehashEvents(rows) {
  let previous = '0'.repeat(64)
  return rows.map((row) => {
    const event = {
      seq: row.seq,
      at: row.at,
      projectId: row.project_id,
      type: row.type,
      actor: row.actor,
      payload: JSON.parse(row.payload),
    }
    const hash = createHash('sha256').update(`${previous}${canonicalJson(event)}`, 'utf8').digest('hex')
    previous = hash
    return { ...row, hash }
  })
}

function persistedStore(db) {
  return {
    events: readPersistedEvents(db),
    rows: readStateRows(db),
    meta: db.prepare('SELECT key, value FROM meta ORDER BY key').all(),
  }
}

function assertOk(result) {
  assert.equal(result.status, 'ok', JSON.stringify(result.issues))
}

test('writes reject invalid Unicode, NUL and non-column types with full rollback', () => {
  const badProject = { ...createdEvent(1), projectId: 'proj\uD800' }
  const badKey = createdEvent(1)
  badKey.payload = { ...badKey.payload, ['bad\uD800']: 1 }
  const badRev = event('plan.created', {
    plan: plan({ planId: 'P1', projectId: 'proj', status: 'active', rev: Number.MAX_SAFE_INTEGER + 1 }),
    features: [feature('A')],
    tasks: [task('T1', 'A', { status: 'pending', readySince: null })],
  }, 1)
  const cases = [
    ['task title lone surrogate', createdEvent(1, { title: 'Task \uD800T1' }), /payload\.tasks\[0\]\.title.*well-formed Unicode/u],
    ['projectId lone surrogate', badProject, /projectId.*well-formed Unicode/u],
    ['object key lone surrogate', badKey, /object key.*well-formed Unicode/u],
    ['payload string NUL', createdEvent(1, { title: 'Task \u0000T1' }), /contains NUL/u],
    ['task planRev string', createdEvent(1, { planRev: '1' }), /task_state\.plan_rev: expected a safe integer/u],
    ['task attempts fraction', createdEvent(1, { attempts: 1.5 }), /task_state\.attempts: expected a safe integer/u],
    ['plan rev beyond safe integer', badRev, /plan_state\.rev: expected a safe integer/u],
  ]
  for (const [name, badEvent, pattern] of cases) {
    withTempDir((directory) => {
      const snapshot = snapshotWith([snapshotTask('T1')])
      const db = openStore(join(directory, 'runtime.db'))
      try {
        recordSnapshot(db, snapshot)
        const before = persistedStore(db)
        assert.throws(() => appendEvents(db, [badEvent]), pattern, name)
        assert.deepEqual(persistedStore(db), before, name)
      } finally {
        db.close()
      }
    })
  }
  withTempDir((directory) => {
    const db = openStore(join(directory, 'runtime.db'))
    try {
      const before = persistedStore(db)
      const badSnapshot = snapshotWith([snapshotTask('T1')], { key: 'PT\uD800' })
      assert.throws(() => recordSnapshot(db, badSnapshot), /snapshot\.key: string is not well-formed Unicode/u)
      assert.deepEqual(persistedStore(db), before)
    } finally {
      db.close()
    }
  })
})

test('appendEvents and recordSnapshot roll back when read-back verification differs', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events: [createdEvent(1)] })
    withWritable(dbPath, (db) => {
      db.exec(`CREATE TRIGGER inject_state_mismatch AFTER INSERT ON task_state
        BEGIN UPDATE task_state SET title = title || 'x' WHERE task_id = NEW.task_id; END`)
      const before = persistedStore(db)
      assert.throws(
        () => appendEvents(db, [event('plan.validated', { planId: 'P1', rev: 1, issues: [] }, 2)]),
        /write verification failed: state_field_mismatch task_state:T1\.title/u,
      )
      assert.deepEqual(persistedStore(db), before)
    })
    assertOk(verifyStore(snapshot, dbPath))
  })
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const db = openStore(join(directory, 'runtime.db'))
    try {
      db.exec(`CREATE TRIGGER inject_meta_mismatch AFTER INSERT ON meta WHEN NEW.key = 'plan_key'
        BEGIN UPDATE meta SET value = NEW.value || '-x' WHERE key = 'plan_key'; END`)
      const before = persistedStore(db)
      assert.throws(() => recordSnapshot(db, snapshot), /write verification failed: meta_plan_key_mismatch/u)
      assert.deepEqual(persistedStore(db), before)
    } finally {
      db.close()
    }
  })
})

test('appendEvents validates projected state rows before executing any insert', () => {
  withTempDir((directory) => {
    const db = openStore(join(directory, 'runtime.db'))
    try {
      for (const table of ['events', 'meta', 'plan_state', 'task_state', 'assignment_state']) {
        db.exec(`CREATE TRIGGER no_insert_${table} BEFORE INSERT ON ${table}
          BEGIN SELECT RAISE(ABORT, 'unexpected insert into ${table}'); END`)
      }
      const before = persistedStore(db)
      const invalid = createdEvent(1)
      invalid.payload = { ...invalid.payload, plan: { ...invalid.payload.plan, goal: null } }
      assert.throws(() => appendEvents(db, [invalid]), (error) => {
        assert.match(error.message, /plan_state\.goal/u)
        assert.doesNotMatch(error.message, /unexpected insert/u)
        return true
      })
      assert.deepEqual(persistedStore(db), before)
    } finally {
      db.close()
    }
  })
})

test('a state table insert failure rolls back events, state and events_head', () => {
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events: [createdEvent(1)] })
    withWritable(dbPath, (db) => {
      db.exec(`CREATE TRIGGER inject_state_failure BEFORE INSERT ON task_state
        BEGIN SELECT RAISE(ABORT, 'injected state insert failure'); END`)
      const before = persistedStore(db)
      assert.throws(
        () => appendEvents(db, [event('plan.validated', { planId: 'P1', rev: 1, issues: [] }, 2)]),
        /injected state insert failure/u,
      )
      assert.deepEqual(persistedStore(db), before)
    })
    assertOk(verifyStore(snapshot, dbPath))
  })
})

test('CLI index text and JSON output are stable; version and non-SQLite failures exit 2', async () => {
  await withTempDirAsync(async (directory) => {
    const { dbPath } = createClosedStore(directory, { events: [createdEvent(1)] })
    const first = await runCliInProcess(directory, ['index', 'PT', '--db', dbPath])
    const second = await runCliInProcess(directory, ['index', 'PT', '--db', dbPath])
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /^通过 PT$/mu)
    assert.equal(first.stdout, second.stdout)
    assert.equal(first.stderr, second.stderr)
    const json = await runCliInProcess(directory, ['index', 'PT', '--db', dbPath, '--json'])
    assert.equal(json.status, 0, json.stderr)
    assert.deepEqual(JSON.parse(json.stdout), { ok: true, key: 'PT', issues: [] })

    withWritable(dbPath, (db) => { db.pragma('user_version = 4') })
    const version = await runCliInProcess(directory, ['index', 'PT', '--db', dbPath])
    assert.equal(version.status, 2, version.stdout)
    assert.match(version.stderr, /版本不支持.*unsupported schema version/u)

    const otherDir = join(directory, 'non-sqlite')
    const other = createClosedStore(otherDir, { events: [createdEvent(1)] })
    writeFileSync(other.dbPath, Buffer.from('not a sqlite database at all'))
    const notSqlite = await runCliInProcess(otherDir, ['index', 'PT', '--db', other.dbPath])
    assert.equal(notSqlite.status, 2, notSqlite.stdout)
    assert.match(notSqlite.stderr, /database_(?:open_failed|read_failed)/u)

    const missingDir = join(directory, 'show-json-missing')
    writeSnapshot(missingDir, snapshotWith([snapshotTask('T1')]))
    const showJson = await runCliInProcess(missingDir, ['show', 'PT', '--json'])
    assert.equal(showJson.status, 0, showJson.stderr)
    assert.equal(JSON.parse(showJson.stdout).runtimeDatabase, 'missing')
  })
})

test('stored event sequence gaps and unknown event types are rejected by verifyStore', () => {
  const events = [createdEvent(1), event('plan.validated', { planId: 'P1', rev: 1, issues: [] }, 2)]
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events })
    withWritable(dbPath, (db) => {
      db.exec('DROP TRIGGER events_no_update')
      db.prepare('UPDATE events SET seq = 3 WHERE seq = 2').run()
    })
    assert.equal(verifyStore(snapshot, dbPath).status, 'invalid')
    assert.ok(verifyStore(snapshot, dbPath).issues.some((issue) => issue.code === 'event_seq_gap'))
  })
  withTempDir((directory) => {
    const snapshot = snapshotWith([snapshotTask('T1')])
    const { dbPath } = createClosedStore(directory, { snapshot, events })
    withWritable(dbPath, (db) => {
      db.exec('DROP TRIGGER events_no_update')
      db.prepare("UPDATE events SET type = 'unknown.event' WHERE seq = 2").run()
      const rows = db.prepare('SELECT seq, at, project_id, type, actor, payload, hash FROM events ORDER BY seq').all()
      const rehashed = rehashEvents(rows)
      const update = db.prepare('UPDATE events SET hash = ? WHERE seq = ?')
      for (const row of rehashed) update.run(row.hash, row.seq)
      db.prepare("UPDATE meta SET value = ? WHERE key = 'events_head'").run(canonicalJson({ seq: 2, hash: rehashed[1].hash }))
    })
    const result = verifyStore(snapshot, dbPath)
    assert.equal(result.status, 'invalid')
    assert.ok(result.issues.some((issue) => issue.code === 'unknown_event_type' && issue.path === 'events[1].type'))
  })
})

test('readTaskStatuses reads task states read-only without migrating', () => {
  withTempDir((directory) => {
    const { dbPath } = createClosedStore(directory, { events: [createdEvent(1)] })
    const beforeVersion = withWritable(dbPath, (db) => db.pragma('user_version', { simple: true }))
    assert.deepEqual([...readTaskStatuses(dbPath)], [['T1', 'pending']])
    assert.equal(withWritable(dbPath, (db) => db.pragma('user_version', { simple: true })), beforeVersion)
  })
})
