import { DatabaseSync } from 'node:sqlite'
import { lstatSync, mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import {
  CLOCK_ROLLBACK_TOLERANCE_MS,
  CONFLICT_RULE_VERSION,
  FOLD_RULE_VERSION,
  PathLeaseError,
  nowIso,
  sanitizeText,
} from './paths.mjs'

/** Schema version this CLI can read and write. */
export const SUPPORTED_USER_VERSION = 1

const BUSY_TIMEOUT_MS = 5000
const BUSY_DEADLINE_MS = 5000
const WAL_RETRY_DEADLINE_MS = 5000
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4))

const SCHEMA_V1 = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE path_leases (
  lease_id TEXT PRIMARY KEY,
  plan_key TEXT NOT NULL CHECK (length(plan_key) > 0),
  task_key TEXT NOT NULL CHECK (length(task_key) > 0),
  issue_identifier TEXT,
  holder_session TEXT NOT NULL CHECK (length(holder_session) > 0),
  generation INTEGER NOT NULL CHECK (generation >= 1),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  release_reason TEXT,
  UNIQUE (plan_key, task_key),
  CHECK (released_at IS NULL OR release_reason IS NOT NULL),
  CHECK (acquired_at <= heartbeat_at AND heartbeat_at <= expires_at)
) STRICT;
CREATE TRIGGER path_leases_no_delete BEFORE DELETE ON path_leases
BEGIN
  SELECT RAISE(ABORT, 'path leases cannot be deleted');
END;
CREATE TRIGGER path_leases_gen_monotonic BEFORE UPDATE ON path_leases
WHEN NEW.generation < OLD.generation
BEGIN
  SELECT RAISE(ABORT, 'path lease generation cannot decrease');
END;
CREATE TRIGGER path_leases_identity_needs_gen BEFORE UPDATE ON path_leases
WHEN NEW.generation = OLD.generation
  AND (
    NEW.holder_session <> OLD.holder_session
    OR NEW.plan_key <> OLD.plan_key
    OR NEW.task_key <> OLD.task_key
  )
BEGIN
  SELECT RAISE(ABORT, 'holder change requires a new generation');
END;
CREATE TABLE lease_paths (
  lease_id TEXT NOT NULL REFERENCES path_leases(lease_id) ON DELETE RESTRICT,
  path_key TEXT NOT NULL,
  display TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('file', 'dir')),
  PRIMARY KEY (lease_id, path_key)
) STRICT;
CREATE INDEX lease_paths_key ON lease_paths(path_key);
CREATE TABLE lease_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (
    kind IN ('acquired', 'renewed', 'updated', 'released', 'reclaimed', 'clock_reset')
  ),
  lease_id TEXT NOT NULL,
  plan_key TEXT NOT NULL,
  task_key TEXT NOT NULL,
  holder_session TEXT NOT NULL,
  generation INTEGER NOT NULL,
  paths_json TEXT NOT NULL,
  reason TEXT
) STRICT;
CREATE TRIGGER lease_events_no_replace BEFORE INSERT ON lease_events
WHEN EXISTS (SELECT 1 FROM lease_events WHERE seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'lease_events is append-only');
END;
CREATE TRIGGER lease_events_no_update BEFORE UPDATE ON lease_events
BEGIN
  SELECT RAISE(ABORT, 'lease_events is append-only');
END;
CREATE TRIGGER lease_events_no_delete BEFORE DELETE ON lease_events
BEGIN
  SELECT RAISE(ABORT, 'lease_events is append-only');
END;
`

function sleep(ms) {
  Atomics.wait(WAIT_BUFFER, 0, 0, ms)
}

function isBusyError(error) {
  if (error instanceof PathLeaseError) return false
  const message = error instanceof Error ? error.message : String(error)
  return (
    error?.errcode === 5 ||
    /SQLITE_BUSY|database is locked|database table is locked/iu.test(message)
  )
}

function busyError(cause) {
  const message = cause instanceof Error ? cause.message : String(cause)
  return new PathLeaseError(
    'store_busy',
    `共享租约库繁忙，重试后仍失败：${sanitizeText(message)}`,
    null,
    2,
  )
}

function attachCleanupError(original, cleanupError) {
  if (original instanceof Error && original.cause === undefined) {
    original.cause = cleanupError
  }
}

function configureConnection(db) {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  db.exec('PRAGMA foreign_keys = ON')
  // Existing v1 stores rely on the DELETE trigger for implicit deletes by REPLACE.
  db.exec('PRAGMA recursive_triggers = ON')
}

function ensureWal(db) {
  const deadline = Date.now() + WAL_RETRY_DEADLINE_MS
  let delay = 5
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      const row = db.prepare('PRAGMA journal_mode').get()
      const mode = row?.journal_mode
      if (mode === 'wal' || mode === 'memory') return
    } catch (error) {
      if (!isBusyError(error)) throw error
      if (Date.now() >= deadline) throw busyError(error)
      sleep(delay)
      delay = Math.min(delay * 2, 50)
    }
    if (Date.now() >= deadline) {
      throw new PathLeaseError(
        'store_busy',
        '无法启用共享租约库的 WAL 模式',
        null,
        2,
      )
    }
  }
}

function userVersion(db) {
  const row = db.prepare('PRAGMA user_version').get()
  return row?.user_version
}

function readMetaMap(db) {
  const map = {}
  for (const row of db.prepare('SELECT key, value FROM meta').all()) {
    map[row.key] = row.value
  }
  return map
}

function setMetaValue(db, key, value) {
  db.prepare(
    'INSERT INTO meta (key, value) VALUES (?, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value)
}

function numericVersion(text) {
  return typeof text === 'string' && /^-?\d+$/u.test(text)
    ? Number(text)
    : null
}

function headerOf(db) {
  const meta = readMetaMap(db)
  const maxSeenAt = meta.max_seen_at
  return {
    userVersion: userVersion(db),
    foldVersion: numericVersion(meta.fold_rule_version),
    conflictVersion: numericVersion(meta.conflict_rule_version),
    maxSeenAt:
      typeof maxSeenAt === 'string' && maxSeenAt !== '' ? maxSeenAt : null,
  }
}

/** Read schema, rule versions, clock watermark, and mismatch flags. */
export function readHeader(db) {
  const header = headerOf(db)
  return {
    ...header,
    versionMismatch: header.userVersion !== SUPPORTED_USER_VERSION,
    rulesMismatch:
      header.foldVersion !== FOLD_RULE_VERSION ||
      header.conflictVersion !== CONFLICT_RULE_VERSION,
  }
}

/** Throw when a header's schema or rule versions cannot be used by this CLI. */
export function assertSupportedHeader(header) {
  if (header.userVersion !== SUPPORTED_USER_VERSION) {
    throw new PathLeaseError(
      'store_version_unsupported',
      `共享库版本 ${String(header.userVersion)} 不受支持` +
        `（当前 CLI 支持 ${SUPPORTED_USER_VERSION}），已拒绝写入；` +
        '请改用匹配版本的 CLI',
      {
        userVersion: header.userVersion,
        supported: SUPPORTED_USER_VERSION,
      },
      2,
    )
  }
  if (
    header.foldVersion !== FOLD_RULE_VERSION ||
    header.conflictVersion !== CONFLICT_RULE_VERSION
  ) {
    throw new PathLeaseError(
      'rules_version_mismatch',
      `共享库规则版本（fold=${String(header.foldVersion)}，` +
        `conflict=${String(header.conflictVersion)}）与当前 CLI` +
        `（${FOLD_RULE_VERSION}/${CONFLICT_RULE_VERSION}）不一致，` +
        '已拒绝写入；请改用匹配版本的入口',
      {
        foldVersion: header.foldVersion,
        conflictVersion: header.conflictVersion,
      },
      2,
    )
  }
}

function assertWritableHeader(db) {
  assertSupportedHeader(headerOf(db))
}

function tableNames(db) {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' " +
        "AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all()
    .map((row) => row.name)
}

function foreignSchemaError(tables) {
  const listed = tables.length > 0 ? tables.join(', ') : 'unknown'
  return new PathLeaseError(
    'store_version_unsupported',
    `共享租约库 user_version=0 但已有表（${sanitizeText(listed)}），` +
      '无法确认它是本工具的共享库，已拒绝读写',
    { userVersion: 0, tables },
    2,
  )
}

function readStoreState(db) {
  return runReadTransaction(db, () => {
    const version = userVersion(db)
    return { version, tables: version === 0 ? tableNames(db) : [] }
  })
}

function applyV1(db) {
  db.exec(SCHEMA_V1)
  setMetaValue(db, 'fold_rule_version', String(FOLD_RULE_VERSION))
  setMetaValue(db, 'conflict_rule_version', String(CONFLICT_RULE_VERSION))
  setMetaValue(db, 'max_seen_at', '')
  db.exec('PRAGMA user_version = 1')
}

function beginImmediate(db, deadline = Date.now() + BUSY_DEADLINE_MS) {
  let delay = 5
  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE')
      return
    } catch (error) {
      if (!isBusyError(error)) throw error
      if (Date.now() >= deadline) throw busyError(error)
      sleep(delay)
      delay = Math.min(delay * 2, 50)
    }
  }
}

function unsupportedVersionError(version) {
  return new PathLeaseError(
    'store_version_unsupported',
    `共享库版本 ${String(version)} 不受支持` +
      `（当前 CLI 支持 ${SUPPORTED_USER_VERSION}），已拒绝写入`,
    {
      userVersion: version,
      supported: SUPPORTED_USER_VERSION,
    },
    2,
  )
}

function ensureSchema(db, options) {
  if (userVersion(db) === SUPPORTED_USER_VERSION) return
  options.beforeMigrateLock?.()
  beginImmediate(db)
  try {
    const version = userVersion(db)
    if (version === 0) {
      const tables = tableNames(db)
      if (tables.length > 0) throw foreignSchemaError(tables)
      applyV1(db)
    } else if (version !== SUPPORTED_USER_VERSION) {
      throw unsupportedVersionError(version)
    }
    db.exec('COMMIT')
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      attachCleanupError(error, rollbackError)
    }
    throw error
  }
}

function validateExistingHeaderBeforeWrite(db) {
  const { version, tables } = readStoreState(db)
  if (version === 0) {
    if (tables.length > 0) throw foreignSchemaError(tables)
    return
  }
  if (version !== SUPPORTED_USER_VERSION) throw unsupportedVersionError(version)
  assertWritableHeader(db)
}

function storePathExists(dbPath) {
  const absolute = resolve(dbPath)
  let current = absolute
  for (;;) {
    let stat
    try {
      stat = lstatSync(current)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
      continue
    }
    if (stat.isSymbolicLink()) statSync(current)
    return current === absolute
  }
}

function validateStorePathForWrite(dbPath) {
  const absolute = resolve(dbPath)
  let stat
  try {
    stat = lstatSync(absolute)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isSymbolicLink()) statSync(absolute)
}

/** Open the writable shared lease store, creating and validating its schema. */
export function openStore(dbPath, options = {}) {
  const absolute = resolve(dbPath)
  mkdirSync(dirname(absolute), { recursive: true })
  validateStorePathForWrite(absolute)
  const db = new DatabaseSync(absolute)
  try {
    configureConnection(db)
    validateExistingHeaderBeforeWrite(db)
    ensureWal(db)
    ensureSchema(db, options)
    assertWritableHeader(db)
    return db
  } catch (error) {
    try {
      db.close()
    } catch (closeError) {
      attachCleanupError(error, closeError)
    }
    throw error
  }
}

/** Open the store read-only, returning null when the database does not exist. */
export function openReadStore(dbPath) {
  const absolute = resolve(dbPath)
  if (!storePathExists(absolute)) return null
  const db = new DatabaseSync(absolute, { readOnly: true })
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    db.exec('PRAGMA foreign_keys = ON')
    const state = readStoreState(db)
    if (state.version === 0) {
      if (state.tables.length === 0) {
        db.close()
        return null
      }
      throw foreignSchemaError(state.tables)
    }
    return db
  } catch (error) {
    try {
      db.close()
    } catch (closeError) {
      attachCleanupError(error, closeError)
    }
    throw error
  }
}

/** Close a database handle when one exists. */
export function closeStore(db) {
  if (db !== null && db !== undefined) db.close()
}

/** Run a callback inside a deferred read transaction and always roll back. */
export function runReadTransaction(db, run) {
  db.exec('BEGIN DEFERRED')
  let result
  try {
    result = run()
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      attachCleanupError(error, rollbackError)
    }
    throw error
  }
  db.exec('ROLLBACK')
  return result
}

function advanceClock(db, options, now) {
  const skipGuard = options.skipClockGuard === true
  if (skipGuard) return { now, effectiveNow: now }
  const header = headerOf(db)
  const nowMs = Date.parse(now)
  const maxMs =
    header.maxSeenAt === null ? Number.NaN : Date.parse(header.maxSeenAt)
  if (
    Number.isFinite(maxMs) &&
    nowMs + CLOCK_ROLLBACK_TOLERANCE_MS < maxMs
  ) {
    throw new PathLeaseError(
      'clock_regressed',
      `检测到时钟回拨：当前时间 ${now} 早于见过最大时间 ` +
        `${header.maxSeenAt} 超过 60 秒，已拒绝写入；请立即停止工作，` +
        '确认系统时间后运行 clock-reset --to <真实时间> --yes 恢复，' +
        '然后重新执行 acquire 申请租约',
      { now, maxSeenAt: header.maxSeenAt },
      2,
    )
  }
  const effectiveNow =
    Number.isFinite(maxMs) && maxMs > nowMs ? header.maxSeenAt : now
  if (!Number.isFinite(maxMs) || nowMs > maxMs) {
    setMetaValue(db, 'max_seen_at', now)
  }
  return { now, effectiveNow }
}

function writeOnce(db, options, run) {
  const clock = options.clock ?? (() => new Date())
  beginImmediate(db)
  try {
    assertWritableHeader(db)
    const now = nowIso(clock)
    const { effectiveNow } = advanceClock(db, options, now)
    const result = run({ db, now, effectiveNow })
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      attachCleanupError(error, rollbackError)
    }
    throw error
  }
}

/** Run a write callback inside an immediate transaction, retrying busy locks. */
export function runWriteTransaction(db, options, run) {
  const deadline = Date.now() + BUSY_DEADLINE_MS
  const clock = options.clock ?? (() => new Date())
  for (;;) {
    try {
      return writeOnce(db, { ...options, clock }, run)
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) {
        throw isBusyError(error) ? busyError(error) : error
      }
      sleep(10)
    }
  }
}

function takeLeaseRow(row) {
  if (row === undefined) return null
  return { ...row }
}

/** Read one lease row by lease id, or null when absent. */
export function readLeaseRow(db, leaseId) {
  return takeLeaseRow(
    db.prepare('SELECT * FROM path_leases WHERE lease_id = ?').get(leaseId),
  )
}

/** Read lease rows ordered by lease id with optional plan and release filters. */
export function readLeaseRows(db, { planKey = null, unreleasedOnly = false } = {}) {
  const clauses = []
  const params = []
  if (planKey !== null) {
    clauses.push('plan_key = ?')
    params.push(planKey)
  }
  if (unreleasedOnly) clauses.push('released_at IS NULL')
  const where = clauses.length === 0 ? '' : ` WHERE ${clauses.join(' AND ')}`
  return db
    .prepare(`SELECT * FROM path_leases${where} ORDER BY lease_id`)
    .all(...params)
    .map((row) => ({ ...row }))
}

/** Read one lease's paths ordered by folded path key. */
export function readLeasePaths(db, leaseId) {
  return db
    .prepare(
      'SELECT path_key, display, kind FROM lease_paths ' +
        'WHERE lease_id = ? ORDER BY path_key',
    )
    .all(leaseId)
    .map((row) => ({ ...row }))
}

/** Read path rows for all leases or only the provided lease ids. */
export function readLeasePathsMap(db, leaseIds = null) {
  const allowed = leaseIds === null ? null : new Set(leaseIds)
  const map = new Map()
  const rows = db
    .prepare(
      'SELECT lease_id, path_key, display, kind FROM lease_paths ' +
        'ORDER BY lease_id, path_key',
    )
    .all()
  for (const row of rows) {
    if (allowed !== null && !allowed.has(row.lease_id)) continue
    const list = map.get(row.lease_id) ?? []
    list.push({
      pathKey: row.path_key,
      display: row.display,
      kind: row.kind,
    })
    map.set(row.lease_id, list)
  }
  return map
}

/** Insert a full lease row. */
export function insertLeaseRow(db, row) {
  db.prepare(
    `INSERT INTO path_leases (
      lease_id, plan_key, task_key, issue_identifier, holder_session,
      generation, acquired_at, heartbeat_at, expires_at, released_at,
      release_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.leaseId,
    row.planKey,
    row.taskKey,
    row.issueIdentifier ?? null,
    row.holderSession,
    row.generation,
    row.acquiredAt,
    row.heartbeatAt,
    row.expiresAt,
    row.releasedAt ?? null,
    row.releaseReason ?? null,
  )
}

/** Update a full lease row identified by lease id. */
export function updateLeaseRow(db, row) {
  db.prepare(
    `UPDATE path_leases SET
      issue_identifier = ?, holder_session = ?, generation = ?,
      acquired_at = ?, heartbeat_at = ?, expires_at = ?,
      released_at = ?, release_reason = ?
    WHERE lease_id = ?`,
  ).run(
    row.issueIdentifier ?? null,
    row.holderSession,
    row.generation,
    row.acquiredAt,
    row.heartbeatAt,
    row.expiresAt,
    row.releasedAt ?? null,
    row.releaseReason ?? null,
    row.leaseId,
  )
}

/** Replace all path rows for one lease. */
export function replaceLeasePaths(db, leaseId, paths) {
  db.prepare('DELETE FROM lease_paths WHERE lease_id = ?').run(leaseId)
  const insert = db.prepare(
    'INSERT INTO lease_paths (lease_id, path_key, display, kind) ' +
      'VALUES (?, ?, ?, ?)',
  )
  for (const path of paths) {
    insert.run(leaseId, path.pathKey, path.display, path.kind)
  }
}

/** Append one lease event row with its path snapshot serialized as JSON. */
export function writeEvent(db, event) {
  db.prepare(
    `INSERT INTO lease_events (
      at, kind, lease_id, plan_key, task_key, holder_session,
      generation, paths_json, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.at,
    event.kind,
    event.leaseId,
    event.planKey,
    event.taskKey,
    event.holderSession,
    event.generation,
    JSON.stringify(
      event.paths.map((path) => ({
        path: path.display,
        kind: path.kind,
      })),
    ),
    event.reason ?? null,
  )
}

/** Read all lease events ordered by sequence with parsed path snapshots. */
export function readEvents(db) {
  return db
    .prepare('SELECT * FROM lease_events ORDER BY seq')
    .all()
    .map((row) => ({
      ...row,
      paths: JSON.parse(row.paths_json),
    }))
}

/** Record the maximum clock timestamp seen in the write transactions. */
export function setMaxSeenAt(db, at) {
  setMetaValue(db, 'max_seen_at', at)
}
