import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { PathLeaseError } from '../../tools/path-lease/paths.mjs'
import {
  SUPPORTED_USER_VERSION,
  closeStore,
  insertLeaseRow,
  openReadStore,
  openStore,
  readEvents,
  readHeader,
  readLeasePaths,
  readLeasePathsMap,
  readLeaseRow,
  readLeaseRows,
  replaceLeasePaths,
  runReadTransaction,
  runWriteTransaction,
  setMaxSeenAt,
  updateLeaseRow,
  writeEvent,
} from '../../tools/path-lease/store.mjs'

const TMP_REAL = realpathSync(tmpdir())
const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-01-01T00:10:00.000Z'
const T2 = '2026-01-02T00:00:00.000Z'

/** Create a temporary directory under the real tmpdir and register cleanup. */
function tmpDir(t, prefix) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  assert.ok(path.startsWith(TMP_REAL))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

/** Assert that an operation throws a PathLeaseError with code and exit code. */
function assertCode(operation, code, exitCode = 2) {
  assert.throws(operation, (error) => {
    assert.ok(error instanceof PathLeaseError)
    assert.equal(error.code, code)
    assert.equal(error.exitCode, exitCode)
    return true
  })
}

/** Create a database whose schema is ready for lease row tests. */
function storeDb(t, prefix = 'pl-store-') {
  const root = tmpDir(t, prefix)
  const dbPath = join(root, '.dsh-cowork', 'plan-shared', 'path-leases.db')
  return { root, dbPath, db: openStore(dbPath) }
}

/** Return a lease row fixture with conservative timestamps. */
function leaseRow(overrides = {}) {
  return {
    leaseId: 'P1:T1',
    planKey: 'P1',
    taskKey: 'T1',
    issueIdentifier: null,
    holderSession: 'session-1',
    generation: 1,
    acquiredAt: T0,
    heartbeatAt: T0,
    expiresAt: T1,
    releasedAt: null,
    releaseReason: null,
    ...overrides,
  }
}

/** Return the snake_case lease row shape read from SQLite. */
function leaseDatabaseRow(overrides = {}) {
  return {
    lease_id: 'P1:T1',
    plan_key: 'P1',
    task_key: 'T1',
    issue_identifier: null,
    holder_session: 'session-1',
    generation: 1,
    acquired_at: T0,
    heartbeat_at: T0,
    expires_at: T1,
    released_at: null,
    release_reason: null,
    ...overrides,
  }
}

test('store schema, header, paths, events, meta, and read transactions', (t) => {
  const root = tmpDir(t, 'pl-store-roundtrip-')
  const dbPath = join(root, '.dsh-cowork', 'plan-shared', 'path-leases.db')
  assert.equal(openReadStore(dbPath), null)
  closeStore(null)

  const db = openStore(dbPath)
  t.after(() => closeStore(db))
  assert.equal(SUPPORTED_USER_VERSION, 1)
  const header = readHeader(db)
  assert.deepEqual(header, {
    userVersion: 1,
    foldVersion: 1,
    conflictVersion: 1,
    maxSeenAt: null,
    versionMismatch: false,
    rulesMismatch: false,
  })
  assert.deepEqual(readEvents(db), [])
  assert.deepEqual(readLeaseRows(db), [])
  assert.equal(readLeasePathsMap(db).size, 0)

  insertLeaseRow(db, leaseRow())
  assert.deepEqual(readLeaseRow(db, 'P1:T1'), leaseDatabaseRow())
  assert.equal(readLeaseRow(db, 'P1:missing'), null)
  const paths = [
    { pathKey: 'src/a.ts', display: 'src/a.ts', kind: 'file' },
    { pathKey: 'src', display: 'src/', kind: 'dir' },
  ]
  replaceLeasePaths(db, 'P1:T1', paths)
  assert.deepEqual(readLeasePaths(db, 'P1:T1'), [
    { path_key: 'src', display: 'src/', kind: 'dir' },
    { path_key: 'src/a.ts', display: 'src/a.ts', kind: 'file' },
  ])
  assert.deepEqual(readLeasePathsMap(db, ['P1:T1']).get('P1:T1'), [
    { pathKey: 'src', display: 'src/', kind: 'dir' },
    { pathKey: 'src/a.ts', display: 'src/a.ts', kind: 'file' },
  ])
  assert.equal(readLeasePathsMap(db, ['other']).size, 0)

  writeEvent(db, {
    at: T0,
    kind: 'acquired',
    leaseId: 'P1:T1',
    planKey: 'P1',
    taskKey: 'T1',
    holderSession: 'session-1',
    generation: 1,
    paths: [{ display: 'src/', kind: 'dir' }],
    reason: null,
  })
  const events = readEvents(db)
  assert.equal(events.length, 1)
  assert.equal(events[0].kind, 'acquired')
  assert.deepEqual(events[0].paths, [{ path: 'src/', kind: 'dir' }])
  assert.equal(events[0].reason, null)

  updateLeaseRow(db, leaseRow({
    holderSession: 'session-2',
    generation: 2,
    heartbeatAt: T0,
    expiresAt: T1,
  }))
  assert.equal(readLeaseRow(db, 'P1:T1').generation, 2)
  setMaxSeenAt(db, T0)
  assert.equal(readHeader(db).maxSeenAt, T0)
  assert.equal(readLeaseRows(db, { planKey: 'P1', unreleasedOnly: true }).length, 1)
  updateLeaseRow(db, leaseRow({
    holderSession: 'session-2',
    generation: 2,
    releasedAt: T1,
    releaseReason: 'released',
  }))
  assert.equal(readLeaseRows(db, { unreleasedOnly: true }).length, 0)
  assert.equal(readLeaseRows(db, { planKey: 'other' }).length, 0)

  assert.equal(runReadTransaction(db, () => 42), 42)
  assertCode(
    () => runReadTransaction(db, () => {
      throw new PathLeaseError('boom', 'boom')
    }),
    'boom',
    1,
  )
  assert.equal(readHeader(db).userVersion, 1)

  const readonly = openReadStore(dbPath)
  t.after(() => closeStore(readonly))
  assert.equal(readHeader(readonly).userVersion, 1)
  assert.equal(readEvents(readonly).length, 1)
})

test('store migration options, version errors, and clock guard behavior', (t) => {
  const root = tmpDir(t, 'pl-store-migrate-')
  const freshPath = join(root, 'fresh.db')
  let lockCalls = 0
  const fresh = openStore(freshPath, {
    beforeMigrateLock: () => {
      lockCalls += 1
    },
  })
  assert.equal(lockCalls, 1)
  closeStore(fresh)
  const reopened = openStore(freshPath, {
    beforeMigrateLock: () => {
      lockCalls += 1
    },
  })
  assert.equal(lockCalls, 1)
  closeStore(reopened)

  const emptyPath = join(root, 'empty.db')
  const empty = new DatabaseSync(emptyPath)
  empty.close()
  const migrated = openStore(emptyPath)
  assert.equal(readHeader(migrated).userVersion, 1)
  closeStore(migrated)

  const versionPath = join(root, 'version.db')
  const versioned = new DatabaseSync(versionPath)
  versioned.exec('PRAGMA user_version = 2')
  versioned.close()
  assertCode(() => openStore(versionPath), 'store_version_unsupported')

  const mismatchPath = join(root, 'mismatch.db')
  const mismatch = openStore(mismatchPath)
  closeStore(mismatch)
  const rawMismatch = new DatabaseSync(mismatchPath)
  rawMismatch.prepare('UPDATE meta SET value = ? WHERE key = ?').run('999', 'fold_rule_version')
  rawMismatch.close()
  assertCode(() => openStore(mismatchPath), 'rules_version_mismatch')
  const readMismatch = openReadStore(mismatchPath)
  assert.notEqual(readMismatch, null)
  assert.equal(readHeader(readMismatch).rulesMismatch, true)
  closeStore(readMismatch)

  const { db } = storeDb(t, 'pl-store-clock-')
  t.after(() => closeStore(db))
  let effective = null
  const first = runWriteTransaction(db, { clock: () => new Date(T0) }, ({ effectiveNow }) => {
    effective = effectiveNow
    return 1
  })
  assert.equal(first, 1)
  assert.equal(effective, T0)
  assert.equal(readHeader(db).maxSeenAt, T0)

  const withinTolerance = runWriteTransaction(
    db,
    { clock: () => new Date(Date.parse(T0) - 30_000) },
    ({ effectiveNow }) => effectiveNow,
  )
  assert.equal(withinTolerance, T0)
  assert.equal(readHeader(db).maxSeenAt, T0)

  const skipped = runWriteTransaction(
    db,
    { clock: () => new Date(T0), skipClockGuard: true },
    ({ effectiveNow }) => effectiveNow,
  )
  assert.equal(skipped, T0)

  assert.equal(runWriteTransaction(db, { clock: () => new Date(T2) }, () => 'ok'), 'ok')
  assert.equal(readHeader(db).maxSeenAt, T2)
  assertCode(
    () => runWriteTransaction(
      db,
      { clock: () => new Date(T0) },
      () => 'never',
    ),
    'clock_regressed',
  )
  assert.equal(readHeader(db).maxSeenAt, T2)
})

test('write transactions recheck versions and roll back every write', (t) => {
  const { db, dbPath } = storeDb(t, 'pl-store-tx-')
  t.after(() => closeStore(db))
  runWriteTransaction(db, { clock: () => new Date(T0) }, ({ db: txDb }) => {
    insertLeaseRow(txDb, leaseRow())
    replaceLeasePaths(txDb, 'P1:T1', [
      { pathKey: 'a', display: 'a', kind: 'file' },
    ])
  })
  assert.notEqual(readLeaseRow(db, 'P1:T1'), null)
  assert.equal(readEvents(db).length, 0)
  assert.equal(readHeader(db).maxSeenAt, T0)

  assert.throws(
    () => runWriteTransaction(db, { clock: () => new Date(T1) }, () => {
      throw new Error('rollback probe')
    }),
    /rollback probe/u,
  )
  assert.equal(readHeader(db).maxSeenAt, T0)

  assert.throws(
    () => runWriteTransaction(db, { clock: () => new Date(T1) }, ({ db: txDb }) => {
      insertLeaseRow(txDb, leaseRow({
        leaseId: 'P2:T2',
        planKey: 'P2',
        taskKey: 'T2',
      }))
      writeEvent(txDb, {
        at: T1,
        kind: 'acquired',
        leaseId: 'P2:T2',
        planKey: 'P2',
        taskKey: 'T2',
        holderSession: 'session-1',
        generation: 1,
        paths: [{ display: 'b', kind: 'file' }],
        reason: null,
      })
      throw new Error('rollback all')
    }),
    /rollback all/u,
  )
  assert.equal(readLeaseRow(db, 'P2:T2'), null)
  assert.equal(readEvents(db).length, 0)
  assert.equal(readHeader(db).maxSeenAt, T0)

  const raw = new DatabaseSync(dbPath)
  raw.prepare('UPDATE meta SET value = ? WHERE key = ?').run('999', 'fold_rule_version')
  raw.close()
  assertCode(
    () => runWriteTransaction(db, { clock: () => new Date(T1) }, () => 'never'),
    'rules_version_mismatch',
  )
  assert.equal(readLeaseRow(db, 'P1:T1').generation, 1)
  assert.equal(readHeader(db).maxSeenAt, T0)

  const repair = new DatabaseSync(dbPath)
  repair.prepare('UPDATE meta SET value = ? WHERE key = ?').run('1', 'fold_rule_version')
  repair.exec('PRAGMA user_version = 2')
  repair.close()
  assertCode(
    () => runWriteTransaction(db, { clock: () => new Date(T1) }, () => 'never'),
    'store_version_unsupported',
  )
  assert.equal(readLeaseRow(db, 'P1:T1').generation, 1)

  const restore = new DatabaseSync(dbPath)
  restore.exec('PRAGMA user_version = 1')
  restore.close()
  assert.equal(
    runWriteTransaction(db, { clock: () => new Date(T1) }, () => 'recovered'),
    'recovered',
  )
})

test('two first writers see one v1 schema across a concurrent commit', { timeout: 20000 }, async (t) => {
  const root = tmpDir(t, 'pl-store-two-writers-')
  const storeUrl = new URL('../../tools/path-lease/store.mjs', import.meta.url).href
  const scriptPath = join(root, 'writer.mjs')
  writeFileSync(scriptPath, `
import { readSync, writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { closeStore, openStore, readHeader } from ${JSON.stringify(storeUrl)}

const [path, pause] = process.argv.slice(2)
function barrier() {
  writeSync(1, 'ready')
  if (readSync(0, Buffer.alloc(1)) !== 1) throw new Error('missing release')
}

// Pause after SQLite returns the real version, before the next query can see a commit.
if (pause === 'version') {
  const prepare = DatabaseSync.prototype.prepare
  DatabaseSync.prototype.prepare = function (sql) {
    const statement = prepare.call(this, sql)
    if (sql === 'PRAGMA user_version') {
      DatabaseSync.prototype.prepare = prepare
      const get = statement.get.bind(statement)
      statement.get = () => {
        const row = get()
        barrier()
        return row
      }
    }
    return statement
  }
}
const db = openStore(path, { beforeMigrateLock: pause === 'lock' ? barrier : undefined })
try {
  if (readHeader(db).userVersion !== 1) throw new Error('expected v1')
} finally {
  closeStore(db)
}
`)
  for (const pause of ['version', 'lock']) {
    const dbPath = join(root, `${pause}.db`)
    const empty = new DatabaseSync(dbPath)
    empty.exec('PRAGMA journal_mode = WAL')
    empty.close()
    const child = spawn(process.execPath, [scriptPath, dbPath, pause], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const exited = once(child, 'close')
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    let db
    try {
      const ready = await Promise.race([
        once(child.stdout, 'data').then(([data]) => data.toString()),
        exited.then(() => stderr),
      ])
      assert.equal(ready, 'ready')
      db = openStore(dbPath)
      child.stdin.end('x')
      assert.deepEqual(await exited, [0, null], stderr)
      assert.equal(readHeader(db).userVersion, 1)
      const tables = db.prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name",
      ).all()
      assert.deepEqual(tables.map(({ name }) => name), [
        'lease_events', 'lease_paths', 'meta', 'path_leases',
      ])
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
      closeStore(db)
    }
  }
})

test('store schema triggers reject invalid mutations', (t) => {
  const { db, dbPath } = storeDb(t, 'pl-store-triggers-')
  t.after(() => closeStore(db))
  insertLeaseRow(db, leaseRow())
  assert.throws(
    () => db.prepare('DELETE FROM path_leases WHERE lease_id = ?').run('P1:T1'),
    /delete/u,
  )
  assert.throws(
    () => db.prepare('UPDATE path_leases SET generation = 0 WHERE lease_id = ?').run('P1:T1'),
    /generation/u,
  )
  db.prepare('UPDATE path_leases SET generation = 2 WHERE lease_id = ?').run('P1:T1')
  assert.throws(
    () => db.prepare('UPDATE path_leases SET generation = 1 WHERE lease_id = ?').run('P1:T1'),
    /cannot decrease/u,
  )
  assert.throws(
    () => db.prepare('UPDATE path_leases SET holder_session = ? WHERE lease_id = ?')
      .run('other-session', 'P1:T1'),
    /generation/u,
  )
  assert.throws(
    () => insertLeaseRow(db, leaseRow({ planKey: 'P2', taskKey: 'T2' })),
    /UNIQUE/u,
  )
  assert.throws(
    () => insertLeaseRow(db, leaseRow({ leaseId: 'P1:other', taskKey: 'T1' })),
    /UNIQUE/u,
  )
  assert.throws(
    () => insertLeaseRow(db, leaseRow({
      leaseId: 'P2:T1',
      planKey: 'P2',
      acquiredAt: T1,
      heartbeatAt: T0,
    })),
    /CHECK/u,
  )
  assert.throws(
    () => insertLeaseRow(db, leaseRow({
      leaseId: 'P2:T1',
      planKey: 'P2',
      releasedAt: T1,
      releaseReason: null,
    })),
    /CHECK/u,
  )
  const event = {
    at: T0,
    kind: 'acquired',
    leaseId: 'P1:T1',
    planKey: 'P1',
    taskKey: 'T1',
    holderSession: 'session-1',
    generation: 1,
    paths: [],
    reason: null,
  }
  writeEvent(db, event)
  assert.throws(
    () => db.prepare('UPDATE lease_events SET reason = ?').run('changed'),
    /append-only/u,
  )
  assert.throws(
    () => db.prepare('DELETE FROM lease_events').run(),
    /append-only/u,
  )
  const original = readEvents(db)
  const replace = `INSERT OR REPLACE INTO lease_events
    SELECT seq, at, 'released', lease_id, plan_key, task_key, holder_session,
      generation, paths_json, reason FROM lease_events`
  const raw = new DatabaseSync(dbPath)
  t.after(() => raw.close())
  raw.exec('PRAGMA recursive_triggers = OFF')
  for (const connection of [db, raw]) {
    assert.throws(() => connection.exec(replace), /append-only/u)
    assert.deepEqual(readEvents(connection), original)
  }
  writeEvent(db, { ...event, kind: 'released', at: T1 })
  assert.deepEqual(readEvents(db).map(({ seq, kind }) => [seq, kind]), [
    [1, 'acquired'], [2, 'released'],
  ])
  assert.throws(
    () => insertLeaseRow(db, leaseRow({
      leaseId: 'P2:T1',
      planKey: 'P2',
      generation: 0,
    })),
    /CHECK/u,
  )
})


test('non-busy write errors propagate unchanged', (t) => {
  const root = tmpDir(t, 'pl-store-raw-')
  const closedPath = join(root, 'closed.db')
  const closed = openStore(closedPath)
  closeStore(closed)
  assert.throws(
    () => runWriteTransaction(closed, { clock: () => new Date(T0) }, () => {}),
    (error) => {
      assert.equal(error instanceof PathLeaseError, false)
      assert.equal(error.code, 'ERR_INVALID_STATE')
      assert.match(error.message, /database is not open/iu)
      return true
    },
  )
  const nested = openStore(join(root, 'nested.db'))
  t.after(() => closeStore(nested))
  nested.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(
      () => runWriteTransaction(nested, { clock: () => new Date(T0) }, () => {}),
      (error) => {
        assert.equal(error instanceof PathLeaseError, false)
        assert.match(error.message, /transaction/iu)
        return true
      },
    )
  } finally {
    nested.exec('ROLLBACK')
  }
})

test('empty stores read as absent while foreign schemas reject without mutation', async (t) => {
  const root = tmpDir(t, 'pl-store-empty-')
  const zeroPath = join(root, 'zero.db')
  writeFileSync(zeroPath, '')
  assert.equal(openReadStore(zeroPath), null)
  assert.equal(statSync(zeroPath).size, 0)
  const zeroDb = openStore(zeroPath)
  assert.equal(readHeader(zeroDb).userVersion, 1)
  closeStore(zeroDb)

  const walPath = join(root, 'wal.db')
  const walInit = new DatabaseSync(walPath)
  walInit.exec('PRAGMA journal_mode = WAL')
  walInit.close()
  assert.equal(openReadStore(walPath), null)
  const walDb = openStore(walPath)
  assert.equal(readHeader(walDb).userVersion, 1)
  closeStore(walDb)

  const foreignPath = join(root, 'foreign.db')
  const foreignInit = new DatabaseSync(foreignPath)
  foreignInit.exec('CREATE TABLE other (x INTEGER)')
  foreignInit.close()
  assert.throws(
    () => openReadStore(foreignPath),
    (error) => {
      assert.ok(error instanceof PathLeaseError)
      assert.equal(error.code, 'store_version_unsupported')
      assert.match(error.message, /user_version|已有表|表/u)
      return true
    },
  )
  assert.throws(
    () => openStore(foreignPath),
    (error) => {
      assert.ok(error instanceof PathLeaseError)
      assert.equal(error.code, 'store_version_unsupported')
      assert.match(error.message, /user_version|已有表|表/u)
      return true
    },
  )
  const foreignCheck = new DatabaseSync(foreignPath, { readOnly: true })
  const tables = foreignCheck
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name)
  const version = foreignCheck.prepare('PRAGMA user_version').get().user_version
  foreignCheck.close()
  assert.deepEqual(tables, ['other'])
  assert.equal(version, 0)

  const raceRoot = join(root, 'race')
  mkdirSync(raceRoot)
  const scriptPath = join(root, 'writer.mjs')
  const storeUrl = new URL('../../tools/path-lease/store.mjs', import.meta.url).href
  writeFileSync(scriptPath, `
import { writeSync } from 'node:fs'
import { closeStore, openStore } from ${JSON.stringify(storeUrl)}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
for (const path of JSON.parse(process.argv[2])) {
  const db = openStore(path, { beforeMigrateLock: () => sleep(25) })
  closeStore(db)
}
writeSync(1, 'done\\n')
`)
  const racePaths = Array.from({ length: 8 }, (_, index) => join(raceRoot, `race-${index}.db`))
  const child = spawn(process.execPath, [scriptPath, JSON.stringify(racePaths)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let childErr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    childErr += chunk
  })
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`race writer failed (${code}/${signal}): ${childErr}`))
    })
  })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const seen = new Set()
  const deadline = Date.now() + 15000
  while (seen.size < racePaths.length && Date.now() < deadline) {
    for (const path of racePaths) {
      if (seen.has(path)) continue
      const db = openReadStore(path)
      if (db === null) continue
      try {
        const header = readHeader(db)
        assert.equal(header.userVersion, 1)
        seen.add(path)
      } finally {
        closeStore(db)
      }
    }
    await new Promise((resolve) => setImmediate(resolve))
  }
  await exited
  assert.equal(seen.size, racePaths.length)
})

test('store file permissions, unsupported versions, and corruption', (t) => {
  const root = tmpDir(t, 'pl-store-edges-')
  const dbPath = join(root, '.dsh-cowork', 'plan-shared', 'path-leases.db')
  const db = openStore(dbPath)
  closeStore(db)
  assert.equal(statSync(dbPath).isFile(), true)
  assert.equal(statSync(dbPath).mode & 0o600, 0o600)
  assert.equal(statSync(join(root, '.dsh-cowork', 'plan-shared')).isDirectory(), true)

  const v2Path = join(root, 'v2.db')
  const seeded = openStore(v2Path)
  closeStore(seeded)
  const v2 = new DatabaseSync(v2Path)
  v2.exec('PRAGMA journal_mode = DELETE')
  v2.exec('PRAGMA user_version = 2')
  v2.close()
  const before = readFileSync(v2Path)
  assertCode(() => openStore(v2Path), 'store_version_unsupported')
  assert.deepEqual(readFileSync(v2Path), before)
  const journal = new DatabaseSync(v2Path, { readOnly: true })
  assert.equal(journal.prepare('PRAGMA journal_mode').get().journal_mode, 'delete')
  journal.close()

  const readOnly = openReadStore(v2Path)
  assert.notEqual(readOnly, null)
  const header = readHeader(readOnly)
  assert.equal(header.userVersion, 2)
  assert.equal(header.versionMismatch, true)
  assert.equal(header.rulesMismatch, false)
  closeStore(readOnly)

  const corruptPath = join(root, 'corrupt.db')
  writeFileSync(corruptPath, 'not a sqlite database at all')
  assert.throws(() => openStore(corruptPath), (error) => {
    assert.equal(error instanceof PathLeaseError && error.code === 'store_busy', false)
    assert.match(String(error.message), /not a database/iu)
    return true
  })
  assert.throws(() => {
    const corrupt = openReadStore(corruptPath)
    assert.notEqual(corrupt, null)
    try {
      readHeader(corrupt)
    } finally {
      closeStore(corrupt)
    }
  }, /file is not a database/iu)
})

test('store symlink, directory, and inaccessible path failures stay loud', (t) => {
  const root = tmpDir(t, 'pl-store-paths-')
  const targetDb = join(root, 'target', 'real.db')
  const real = openStore(targetDb)
  closeStore(real)
  const dbLink = join(root, 'link.db')
  symlinkSync(targetDb, dbLink)
  const viaLink = openReadStore(dbLink)
  assert.notEqual(viaLink, null)
  assert.equal(readHeader(viaLink).userVersion, 1)
  closeStore(viaLink)
  const writableViaLink = openStore(dbLink)
  assert.equal(readHeader(writableViaLink).userVersion, 1)
  closeStore(writableViaLink)

  const missingTarget = join(root, 'missing-target.db')
  const brokenLink = join(root, 'broken.db')
  symlinkSync(missingTarget, brokenLink)
  assert.throws(() => openStore(brokenLink), /ENOENT|no such file|unable to open/iu)
  assert.equal(existsSync(missingTarget), false)
  assert.throws(() => openReadStore(brokenLink), /ENOENT|no such file|unable to open/iu)

  const realParent = join(root, 'real-parent')
  const parentDb = join(realParent, 'p.db')
  mkdirSync(realParent)
  const parentLink = join(root, 'parent-link')
  symlinkSync(realParent, parentLink)
  const viaParent = openStore(join(parentLink, 'p.db'))
  closeStore(viaParent)
  assert.equal(statSync(parentDb).isFile(), true)
  const viaParentRead = openReadStore(join(parentLink, 'p.db'))
  assert.notEqual(viaParentRead, null)
  assert.equal(readHeader(viaParentRead).userVersion, 1)
  closeStore(viaParentRead)
  const brokenParentLink = join(root, 'broken-parent')
  symlinkSync(join(root, 'no-parent'), brokenParentLink)
  assert.throws(() => openStore(join(brokenParentLink, 'p.db')), /ENOENT|no such file|unable to open/iu)
  assert.throws(() => openReadStore(join(brokenParentLink, 'p.db')), /ENOENT|no such file|unable to open/iu)

  const dirDb = join(root, 'dir.db')
  mkdirSync(dirDb)
  assert.throws(() => openStore(dirDb), /unable to open database file|disk I\/O/iu)
  assert.throws(() => openReadStore(dirDb), /unable to open database file|disk I\/O/iu)

  const fileParent = join(root, 'file-parent')
  writeFileSync(fileParent, 'x')
  assert.throws(() => openStore(join(fileParent, 'x.db')), /EEXIST|ENOTDIR|not a directory/iu)
  assert.throws(() => openReadStore(join(fileParent, 'x.db')), /ENOTDIR|not a directory/iu)

  const lockedDir = join(root, 'locked')
  mkdirSync(lockedDir)
  const lockedDb = join(lockedDir, 'x.db')
  const locked = openStore(lockedDb)
  closeStore(locked)
  chmodSync(lockedDir, 0o000)
  try {
    assert.throws(() => openReadStore(lockedDb), /EACCES|permission denied/iu)
    assert.throws(() => openStore(lockedDb), /EACCES|permission denied|unable to open/iu)
  } finally {
    chmodSync(lockedDir, 0o700)
  }

  const readonlyDir = join(root, 'readonly-dir')
  mkdirSync(readonlyDir)
  chmodSync(readonlyDir, 0o500)
  try {
    assert.throws(() => openStore(join(readonlyDir, 'new.db')), /readonly|unable to open|permission denied/iu)
    assert.equal(existsSync(join(readonlyDir, 'new.db')), false)
  } finally {
    chmodSync(readonlyDir, 0o700)
  }

  const readonlyExistingDir = join(root, 'readonly-existing-dir')
  mkdirSync(readonlyExistingDir)
  const readonlyExistingPath = join(readonlyExistingDir, 'x.db')
  const readonlyExisting = openStore(readonlyExistingPath)
  closeStore(readonlyExisting)
  chmodSync(readonlyExistingDir, 0o500)
  try {
    assert.throws(() => openStore(readonlyExistingPath), (error) => {
      assert.equal(error instanceof PathLeaseError && error.code === 'store_busy', false)
      assert.match(String(error.message), /readonly|unable to open|permission denied/iu)
      return true
    })
  } finally {
    chmodSync(readonlyExistingDir, 0o700)
  }

  const readonlyFileDir = join(root, 'readonly-file')
  mkdirSync(readonlyFileDir)
  const readonlyFilePath = join(readonlyFileDir, 'x.db')
  const ro = openStore(readonlyFilePath)
  closeStore(ro)
  chmodSync(readonlyFilePath, 0o400)
  try {
    assert.throws(() => {
      const handle = openStore(readonlyFilePath)
      try {
        runWriteTransaction(handle, { clock: () => new Date(T0) }, ({ db: tx }) => {
          insertLeaseRow(tx, leaseRow())
        })
      } finally {
        closeStore(handle)
      }
    }, /readonly|unable to open/iu)
  } finally {
    chmodSync(readonlyFilePath, 0o600)
  }
})

test('write transactions stop with store_busy when a lock outlasts the deadline', { timeout: 20000 }, (t) => {
  const { db, dbPath } = storeDb(t, 'pl-store-busy-')
  t.after(() => closeStore(db))
  const lock = new DatabaseSync(dbPath)
  try {
    lock.exec('BEGIN IMMEDIATE')
    const started = Date.now()
    assert.throws(
      () => runWriteTransaction(db, { clock: () => new Date(T0) }, ({ db: tx }) => {
        insertLeaseRow(tx, leaseRow())
      }),
      (error) => {
        assert.ok(error instanceof PathLeaseError)
        assert.equal(error.code, 'store_busy')
        assert.equal(
          (error.message.match(/共享租约库繁忙/gu) ?? []).length,
          1,
          error.message,
        )
        return true
      },
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 3000, `busy wait too short: ${elapsed}ms`)
    assert.ok(elapsed < 15000, `busy wait too long: ${elapsed}ms`)
  } finally {
    try {
      lock.exec('ROLLBACK')
    } catch {
      // The lock may already be released after the failed write.
    }
    lock.close()
  }
  assert.equal(readLeaseRow(db, 'P1:T1'), null)
  assert.equal(readHeader(db).maxSeenAt, null)
  assert.equal(runWriteTransaction(db, { clock: () => new Date(T0) }, ({ db: tx }) => {
    insertLeaseRow(tx, leaseRow())
    return 'ok'
  }), 'ok')
  assert.notEqual(readLeaseRow(db, 'P1:T1'), null)
})

test('SIGKILL inside a write transaction rolls back and leaves a reopenable store', { timeout: 30000 }, async (t) => {
  const root = tmpDir(t, 'pl-store-kill-')
  const dbPath = join(root, 'kill.db')
  const scriptPath = join(root, 'writer.mjs')
  const storeUrl = new URL('../../tools/path-lease/store.mjs', import.meta.url).href
  writeFileSync(scriptPath, `
import { writeSync } from 'node:fs'
import { insertLeaseRow, openStore, replaceLeasePaths, runWriteTransaction, writeEvent } from ${JSON.stringify(storeUrl)}

const db = openStore(process.argv[2])
runWriteTransaction(db, { clock: () => new Date(${JSON.stringify(T0)}) }, ({ db: tx }) => {
  insertLeaseRow(tx, ${JSON.stringify(leaseRow())})
  replaceLeasePaths(tx, 'P1:T1', [{ pathKey: 'a', display: 'a', kind: 'file' }])
  writeEvent(tx, {
    at: ${JSON.stringify(T0)},
    kind: 'acquired',
    leaseId: 'P1:T1',
    planKey: 'P1',
    taskKey: 'T1',
    holderSession: 'session-1',
    generation: 1,
    paths: [{ display: 'a', kind: 'file' }],
    reason: null,
  })
  writeSync(1, 'ready\\n')
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000)
})
`)
  const child = spawn(process.execPath, [scriptPath, dbPath], { stdio: ['ignore', 'pipe', 'pipe'] })
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  try {
    await new Promise((resolve, reject) => {
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
        if (stdout.includes('ready')) resolve()
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk
      })
      child.once('exit', (code, signal) => {
        reject(new Error(`writer exited before ready (${code}/${signal}): ${stderr}`))
      })
    })
    child.kill('SIGKILL')
    const result = await exited
    assert.equal(result.signal, 'SIGKILL')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }

  assert.equal(existsSync(`${dbPath}-journal`), false)
  const reopened = openStore(dbPath)
  t.after(() => closeStore(reopened))
  assert.equal(readHeader(reopened).maxSeenAt, null)
  assert.deepEqual(readLeaseRows(reopened), [])
  assert.deepEqual(readEvents(reopened), [])
  assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(runWriteTransaction(reopened, { clock: () => new Date(T1) }, ({ db: tx }) => {
    insertLeaseRow(tx, leaseRow())
    writeEvent(tx, {
      at: T1,
      kind: 'acquired',
      leaseId: 'P1:T1',
      planKey: 'P1',
      taskKey: 'T1',
      holderSession: 'session-1',
      generation: 1,
      paths: [{ display: 'a', kind: 'file' }],
      reason: null,
    })
    return 'committed'
  }), 'committed')
  assert.notEqual(readLeaseRow(reopened, 'P1:T1'), null)
  assert.equal(readEvents(reopened).length, 1)
})
