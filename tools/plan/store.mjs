/**
 * SQLite runtime store for plan events and projected state.
 *
 * The store is append-only at the event level: `appendEvents` validates the
 * new events, inserts them, folds the full event log through `projectEvents`
 * and rewrites the three state tables in one `BEGIN IMMEDIATE` transaction.
 * Migrations use `user_version` and run one version per transaction.
 */
import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import './loader.mjs'
import { validateEvents } from './events.mjs'
import { describeValue } from './format.mjs'
import { snapshotChecksum } from './snapshot.mjs'

const { EMPTY_PROJECTION, projectEvents } = await import(
  new URL('../../src/domains/plan/index.ts', import.meta.url).href
)

export const STORE_SCHEMA_VERSION = 1

const SCHEMA_V1 = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL
);
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TABLE plan_state (
  plan_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'approved', 'active', 'paused', 'done', 'cancelled')),
  goal TEXT NOT NULL,
  autonomy TEXT NOT NULL CHECK (autonomy IN ('manual', 'auto-low', 'auto')),
  updated_at TEXT NOT NULL
);
CREATE TABLE task_state (
  task_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'ready', 'reserved', 'dispatched', 'running', 'reported',
    'in_review', 'merge_ready', 'done', 'blocked', 'suspect', 'replanning', 'cancelled'
  )),
  attempts INTEGER NOT NULL CHECK (attempts >= 0),
  plan_rev INTEGER NOT NULL,
  ready_since TEXT,
  document_id TEXT
);
CREATE TABLE assignment_state (
  assignment_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task_state(task_id),
  state TEXT NOT NULL CHECK (state IN ('reserved', 'dispatched', 'running', 'released')),
  topic_id TEXT,
  session_id TEXT,
  document_id TEXT,
  reserved_at TEXT NOT NULL,
  dispatched_at TEXT,
  started_at TEXT,
  last_progress_at TEXT,
  released_at TEXT,
  tokens_at_start INTEGER,
  tokens_at_end INTEGER,
  progress REAL
);
`

function pushIssue(issues, severity, code, path, message) {
  issues.push({ severity, code, path, message })
}

function errorIssue(issues, code, path, message) {
  pushIssue(issues, 'error', code, path, message)
}

function configureConnection(db) {
  db.pragma('journal_mode = WAL')
  db.pragma('busy_timeout = 5000')
  db.pragma('foreign_keys = ON')
}

function migrate(db) {
  const version = db.pragma('user_version', { simple: true })
  if (!Number.isInteger(version) || version < 0 || version > STORE_SCHEMA_VERSION) {
    throw new Error(`unsupported database schema version: ${String(version)}`)
  }
  if (version === STORE_SCHEMA_VERSION) return
  const upgrade = db.transaction(() => {
    const current = db.pragma('user_version', { simple: true })
    if (current !== 0) throw new Error(`unexpected database schema version during migration: ${String(current)}`)
    db.exec(SCHEMA_V1)
    db.pragma(`user_version = ${STORE_SCHEMA_VERSION}`)
  })
  upgrade.immediate()
}

function createDatabase(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true })
  return new Database(dbPath)
}

/**
 * Open (creating if needed), configure and migrate a writable plan store.
 *
 * @param {string} dbPath SQLite database file path, or `:memory:`.
 * @returns {import('better-sqlite3').Database}
 */
export function openStore(dbPath) {
  if (typeof dbPath !== 'string' || dbPath === '') throw new Error('database path must be a non-empty string')
  const db = createDatabase(dbPath)
  try {
    configureConnection(db)
    migrate(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * Open an existing plan store read-only. Never creates or migrates a file.
 *
 * @param {string} dbPath Existing SQLite database file path.
 * @returns {import('better-sqlite3').Database}
 */
export function openReadOnlyStore(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 5000')
    db.pragma('foreign_keys = ON')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function planStateRow(plan) {
  return {
    plan_id: plan.planId,
    project_id: plan.projectId,
    rev: plan.rev,
    status: plan.status,
    goal: plan.goal,
    autonomy: plan.autonomy,
    updated_at: plan.updatedAt,
  }
}

function taskStateRow(task) {
  return {
    task_id: task.taskId,
    plan_id: task.planId,
    feature_id: task.featureId,
    title: task.title,
    status: task.status,
    attempts: task.attempts,
    plan_rev: task.planRev,
    ready_since: task.readySince,
    document_id: task.documentId,
  }
}

function assignmentStateRow(assignment) {
  return {
    assignment_id: assignment.assignmentId,
    task_id: assignment.taskId,
    state: assignment.state,
    topic_id: assignment.topicId,
    session_id: assignment.sessionId,
    document_id: assignment.documentId,
    reserved_at: assignment.reservedAt,
    dispatched_at: assignment.dispatchedAt,
    started_at: assignment.startedAt,
    last_progress_at: assignment.lastProgressAt,
    released_at: assignment.releasedAt,
    tokens_at_start: assignment.tokensAtStart,
    tokens_at_end: assignment.tokensAtEnd,
    progress: assignment.progress ?? null,
  }
}

function sortRows(rows, idField) {
  return rows.sort((left, right) => String(left[idField]).localeCompare(String(right[idField])))
}

/**
 * Project one `projectEvents` result into the canonical state-row shape.
 *
 * @param {object} projection Result of `projectEvents`.
 * @returns {{ plans: object[], tasks: object[], assignments: object[] }}
 */
export function stateRowsFromProjection(projection) {
  return {
    plans: sortRows([...projection.plans.values()].map(planStateRow), 'plan_id'),
    tasks: sortRows([...projection.tasks.values()].map(taskStateRow), 'task_id'),
    assignments: sortRows([...projection.assignments.values()].map(assignmentStateRow), 'assignment_id'),
  }
}

/**
 * Read the three state tables in canonical row shape.
 *
 * @param {import('better-sqlite3').Database} db Open store connection.
 * @returns {{ plans: object[], tasks: object[], assignments: object[] }}
 */
export function readStateRows(db) {
  return {
    plans: db.prepare(`
      SELECT plan_id, project_id, rev, status, goal, autonomy, updated_at
      FROM plan_state ORDER BY plan_id
    `).all(),
    tasks: db.prepare(`
      SELECT task_id, plan_id, feature_id, title, status, attempts, plan_rev, ready_since, document_id
      FROM task_state ORDER BY task_id
    `).all(),
    assignments: db.prepare(`
      SELECT assignment_id, task_id, state, topic_id, session_id, document_id, reserved_at,
             dispatched_at, started_at, last_progress_at, released_at, tokens_at_start,
             tokens_at_end, progress
      FROM assignment_state ORDER BY assignment_id
    `).all(),
  }
}

function parseEventRow(row) {
  let payload
  try {
    payload = JSON.parse(row.payload)
  } catch (error) {
    throw new Error(`event ${row.seq} has invalid JSON payload: ${error.message}`)
  }
  return {
    seq: row.seq,
    at: row.at,
    projectId: row.project_id,
    type: row.type,
    actor: row.actor,
    payload,
  }
}

/**
 * Read persisted events in append order.
 *
 * @param {import('better-sqlite3').Database} db Open store connection.
 * @returns {object[]}
 */
export function readPersistedEvents(db) {
  const rows = db.prepare('SELECT seq, at, project_id, type, actor, payload FROM events ORDER BY seq').all()
  return rows.map(parseEventRow)
}

function seqGap(events) {
  for (let index = 0; index < events.length; index += 1) {
    if (events[index].seq !== index + 1) {
      return `event seq must start at 1 and be contiguous: expected ${index + 1}, got ${events[index].seq}`
    }
  }
  return null
}

function formatEventIssues(issues) {
  return issues
    .map((issue) => `${issue.code} ${issue.path}: ${issue.message}`)
    .join('; ')
}

function writeEvents(db, events) {
  const insert = db.prepare(`
    INSERT INTO events (seq, at, project_id, type, actor, payload)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  for (const event of events) {
    insert.run(event.seq, event.at, event.projectId, event.type, event.actor, JSON.stringify(event.payload))
  }
}

function replaceStateRows(db, projection) {
  const rows = stateRowsFromProjection(projection)
  db.prepare('DELETE FROM assignment_state').run()
  db.prepare('DELETE FROM task_state').run()
  db.prepare('DELETE FROM plan_state').run()
  const insertPlan = db.prepare(`
    INSERT INTO plan_state (plan_id, project_id, rev, status, goal, autonomy, updated_at)
    VALUES (@plan_id, @project_id, @rev, @status, @goal, @autonomy, @updated_at)
  `)
  const insertTask = db.prepare(`
    INSERT INTO task_state (task_id, plan_id, feature_id, title, status, attempts, plan_rev, ready_since, document_id)
    VALUES (@task_id, @plan_id, @feature_id, @title, @status, @attempts, @plan_rev, @ready_since, @document_id)
  `)
  const insertAssignment = db.prepare(`
    INSERT INTO assignment_state (
      assignment_id, task_id, state, topic_id, session_id, document_id, reserved_at,
      dispatched_at, started_at, last_progress_at, released_at, tokens_at_start,
      tokens_at_end, progress
    ) VALUES (
      @assignment_id, @task_id, @state, @topic_id, @session_id, @document_id, @reserved_at,
      @dispatched_at, @started_at, @last_progress_at, @released_at, @tokens_at_start,
      @tokens_at_end, @progress
    )
  `)
  for (const row of rows.plans) insertPlan.run(row)
  for (const row of rows.tasks) insertTask.run(row)
  for (const row of rows.assignments) insertAssignment.run(row)
}

function checkEventContinuity(existing, events) {
  let previousSeq = existing.length === 0 ? 0 : existing[existing.length - 1].seq
  for (const event of events) {
    if (event.seq !== previousSeq + 1) {
      throw new Error(`event seq must be contiguous: expected ${previousSeq + 1}, got ${event.seq}`)
    }
    previousSeq = event.seq
  }
}

/**
 * Append events atomically: validate, insert events, fold the projection and
 * replace the state tables. Any failure rolls the whole batch back.
 *
 * @param {import('better-sqlite3').Database} db Open store connection.
 * @param {object[]} events Complete DomainEvent envelopes with seq.
 * @returns {object} The resulting projection.
 */
export function appendEvents(db, events) {
  if (!Array.isArray(events)) throw new Error('events must be an array')
  const execute = db.transaction(() => {
    const validation = validateEvents(events)
    if (!validation.ok) throw new Error(`invalid events: ${formatEventIssues(validation.issues)}`)
    const existing = readPersistedEvents(db)
    checkEventContinuity(existing, events)
    writeEvents(db, events)
    const projection = projectEvents(EMPTY_PROJECTION, [...existing, ...events])
    replaceStateRows(db, projection)
    return projection
  })
  return execute.immediate()
}

/**
 * Back up the live database with better-sqlite3's backup API and verify the
 * destination copy with `integrity_check`.
 *
 * @param {import('better-sqlite3').Database} db Open store connection.
 * @param {string} destinationPath Backup file path.
 * @returns {Promise<string>} The backup path.
 */
export async function backupStore(db, destinationPath) {
  if (destinationPath !== ':memory:') mkdirSync(dirname(resolve(destinationPath)), { recursive: true })
  await db.backup(destinationPath)
  const copy = new Database(destinationPath, { readonly: true, fileMustExist: true })
  try {
    const integrity = copy.pragma('integrity_check', { simple: true })
    if (integrity !== 'ok') throw new Error(`backup integrity_check failed: ${String(integrity)}`)
  } finally {
    copy.close()
  }
  return destinationPath
}

/**
 * Read each task's status from an existing store without migrating or writing.
 *
 * @param {string} dbPath Existing SQLite database path.
 * @returns {Map<string, string>}
 */
export function readTaskStatuses(dbPath) {
  const db = openReadOnlyStore(dbPath)
  try {
    const version = db.pragma('user_version', { simple: true })
    if (version !== STORE_SCHEMA_VERSION) throw new Error(`unsupported database schema version: ${String(version)}`)
    return new Map(
      db.prepare('SELECT task_id, status FROM task_state ORDER BY task_id').all()
        .map((row) => [row.task_id, row.status]),
    )
  } finally {
    db.close()
  }
}

function compareRows(label, expectedRows, actualRows, idField, issues) {
  const expected = new Map(expectedRows.map((row) => [row[idField], row]))
  const actual = new Map(actualRows.map((row) => [row[idField], row]))
  for (const [id, expectedRow] of expected) {
    const actualRow = actual.get(id)
    if (actualRow === undefined) {
      errorIssue(issues, 'state_missing_row', `${label}:${id}`, `state table is missing row ${id}`)
      continue
    }
    for (const field of Object.keys(expectedRow)) {
      if (Object.is(expectedRow[field], actualRow[field])) continue
      errorIssue(
        issues,
        'state_field_mismatch',
        `${label}:${id}.${field}`,
        `expected ${describeValue(expectedRow[field])}, got ${describeValue(actualRow[field])}`,
      )
    }
  }
  for (const id of actual.keys()) {
    if (!expected.has(id)) errorIssue(issues, 'state_extra_row', `${label}:${id}`, `state table has extra row ${id}`)
  }
}

function compareState(db, projection, issues) {
  const expected = stateRowsFromProjection(projection)
  const actual = readStateRows(db)
  compareRows('plan_state', expected.plans, actual.plans, 'plan_id', issues)
  compareRows('task_state', expected.tasks, actual.tasks, 'task_id', issues)
  compareRows('assignment_state', expected.assignments, actual.assignments, 'assignment_id', issues)
}

function checkForeignKeys(db, issues) {
  const violations = db.pragma('foreign_key_check')
  const list = Array.isArray(violations) ? [...violations] : []
  list.sort((left, right) => {
    const key = (row) => `${String(row.table)}\u0000${String(row.rowid)}\u0000${String(row.parent)}`
    return key(left).localeCompare(key(right))
  })
  for (const row of list) {
    errorIssue(
      issues,
      'foreign_key_violation',
      `${String(row.table)}:${String(row.rowid)}`,
      `references missing ${String(row.parent)}`,
    )
  }
}

function checkMeta(db, snapshot, issues) {
  const meta = new Map(db.prepare('SELECT key, value FROM meta ORDER BY key').all().map((row) => [row.key, row.value]))
  if (!meta.has('plan_key')) {
    errorIssue(issues, 'meta_missing', 'meta:plan_key', 'meta.plan_key is missing')
  } else if (meta.get('plan_key') !== snapshot.key) {
    errorIssue(
      issues,
      'meta_plan_key_mismatch',
      'meta:plan_key',
      `expected ${describeValue(snapshot.key)}, got ${describeValue(meta.get('plan_key'))}`,
    )
  }
  if (!meta.has('snapshot_checksum')) {
    errorIssue(issues, 'meta_missing', 'meta:snapshot_checksum', 'meta.snapshot_checksum is missing')
    return
  }
  const expected = snapshotChecksum(snapshot)
  if (meta.get('snapshot_checksum') !== expected) {
    errorIssue(
      issues,
      'snapshot_checksum_mismatch',
      'meta:snapshot_checksum',
      `索引过期: expected ${expected}, got ${describeValue(meta.get('snapshot_checksum'))}`,
    )
  }
}

function checkTaskSet(db, snapshot, issues) {
  const snapshotKeys = new Set(snapshot.tasks.map((task) => task.key))
  const tableKeys = new Set(db.prepare('SELECT task_id FROM task_state ORDER BY task_id').all().map((row) => row.task_id))
  for (const key of [...snapshotKeys].sort()) {
    if (!tableKeys.has(key)) errorIssue(issues, 'task_set_mismatch', `task_state:${key}`, 'snapshot task missing from task_state')
  }
  for (const key of [...tableKeys].sort()) {
    if (!snapshotKeys.has(key)) errorIssue(issues, 'task_set_mismatch', `task_state:${key}`, 'task_state row missing from snapshot')
  }
}

function doneWithoutFinish(status, finish) {
  return status === 'done' && finish === null
}

function cancelledWithFinish(status, finish) {
  return status === 'cancelled' && finish !== null
}

function finishBeforeDone(status, finish) {
  return finish !== null && status !== 'done'
}

function finishIssues(task, status) {
  const finish = task.finish ?? null
  const path = `$.tasks[${task.key}]`
  if (doneWithoutFinish(status, finish)) {
    return [{ severity: 'error', code: 'done_without_finish', path, message: 'task is done in task_state but snapshot has no finish' }]
  }
  if (cancelledWithFinish(status, finish)) {
    return [{ severity: 'error', code: 'cancelled_with_finish', path, message: 'task is cancelled in task_state but snapshot has finish' }]
  }
  if (finishBeforeDone(status, finish)) {
    return [{ severity: 'warning', code: 'finish_before_done', path, message: `snapshot has finish while task_state status is ${status}` }]
  }
  return []
}

function checkFinish(snapshot, projection, issues) {
  const tasks = [...snapshot.tasks].sort((left, right) => left.key.localeCompare(right.key))
  for (const task of tasks) {
    const state = projection.tasks.get(task.key)
    if (state !== undefined) issues.push(...finishIssues(task, state.status))
  }
}

function projectionFromEvents(db, issues) {
  let events
  try {
    events = readPersistedEvents(db)
  } catch (error) {
    errorIssue(issues, 'event_payload_invalid', 'events', error.message)
    return null
  }
  const validation = validateEvents(events)
  if (!validation.ok) {
    for (const issue of validation.issues) {
      errorIssue(issues, issue.code, `events${issue.path.slice(1)}`, issue.message)
    }
    return null
  }
  const gap = seqGap(events)
  if (gap !== null) {
    errorIssue(issues, 'event_seq_gap', 'events', gap)
    return null
  }
  try {
    return projectEvents(EMPTY_PROJECTION, events)
  } catch (error) {
    errorIssue(issues, 'projection_failed', 'events', error.message)
    return null
  }
}

/**
 * Read-only consistency check between a validated snapshot and a store file.
 *
 * @param {object} snapshot Validated snapshot document.
 * @param {string} dbPath Existing SQLite database path.
 * @returns {{ status: 'ok' | 'invalid' | 'io', issues: object[] }}
 */
export function verifyStore(snapshot, dbPath) {
  const issues = []
  let db
  try {
    db = openReadOnlyStore(dbPath)
  } catch (error) {
    errorIssue(issues, 'database_open_failed', 'database', `cannot open database: ${error.message}`)
    return { status: 'io', issues }
  }
  try {
    const version = db.pragma('user_version', { simple: true })
    if (version !== STORE_SCHEMA_VERSION) {
      errorIssue(
        issues,
        'unsupported_schema_version',
        'database',
        `unsupported schema version: ${String(version)}; expected ${STORE_SCHEMA_VERSION}`,
      )
      return { status: 'io', issues }
    }
    const integrity = db.pragma('integrity_check', { simple: true })
    if (integrity !== 'ok') {
      errorIssue(issues, 'database_corrupt', 'database', `integrity_check failed: ${describeValue(integrity)}`)
      return { status: 'io', issues }
    }
    checkForeignKeys(db, issues)
    const projection = projectionFromEvents(db, issues)
    if (projection !== null) {
      compareState(db, projection, issues)
      checkMeta(db, snapshot, issues)
      checkTaskSet(db, snapshot, issues)
      checkFinish(snapshot, projection, issues)
    }
  } catch (error) {
    errorIssue(issues, 'database_read_failed', 'database', `cannot read database: ${error.message}`)
    return { status: 'io', issues }
  } finally {
    db.close()
  }
  return { status: issues.some((issue) => issue.severity === 'error') ? 'invalid' : 'ok', issues }
}
