/**
 * SQLite runtime store for plan events and projected state.
 *
 * `appendEvents` validates and canonicalizes new payloads, assigns contiguous
 * seq values inside one `BEGIN IMMEDIATE` transaction, appends hash-chained
 * events, folds the full log through `projectEvents`, replaces the three state
 * tables, and records `meta.events_head` in the same transaction. Migrations
 * use `user_version` and run one version per transaction.
 *
 * Tamper evidence: each event hash is
 * `sha256(previous hash + canonical JSON(envelope))` starting from the
 * all-zero 64-hex genesis hash, and `meta.events_head` stores the latest
 * `{ seq, hash }`. This detects accidental edits, single-event payload/actor
 * changes, deletions and reordering. It does not defend against an actor who
 * can rewrite every event hash and `meta.events_head` together.
 *
 * Read-only opens of a WAL-mode store can create `-wal` and `-shm` sidecar
 * files as part of SQLite's read-only WAL protocol; they never modify the main
 * database file or any table.
 *
 * Caller authority for `recordSnapshot` (who may set the authoritative plan key
 * and snapshot checksum) belongs to the PT2 lease contract, not this module.
 *
 * Index splits the finish check deliberately: task-branch hooks (PT4/PT6) write
 * finish into the snapshot and plan-check (PT3) enforces it in CI. The
 * coordinator's local snapshot only gains finish after the merge result is
 * pulled, so a done Task with a merges row and no finish is a warning, while a
 * done Task without a merges row stays an error.
 */
import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import './loader.mjs'
import { validateEvents } from './events.mjs'
import { describeValue, memberPath } from './format.mjs'
import { canonicalJson, compareCodePoints, snapshotChecksum } from './snapshot.mjs'
import { writeTableIssues } from './lease.mjs'

const { EMPTY_PROJECTION, projectEvents } = await import(
  new URL('../../src/domains/plan/index.ts', import.meta.url).href
)

export const STORE_SCHEMA_VERSION = 5
const READABLE_SCHEMA_VERSIONS = Object.freeze([4, 5])

const GENESIS_HASH = '0'.repeat(64)
const GENESIS_HEAD_TEXT = canonicalJson({ seq: 0, hash: GENESIS_HASH })
const WAL_RETRY_TIMEOUT_MS = 5000
const WAL_RETRY_MIN_DELAY_MS = 5
const WAL_RETRY_MAX_DELAY_MS = 50
const WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4))
const ARRAY_INDEX_KEY = /^(?:0|[1-9]\d*)$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u

const SCHEMA_V1 = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
CREATE TABLE events (
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  project_id TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL,
  payload TEXT NOT NULL,
  hash TEXT NOT NULL
) STRICT;
CREATE TRIGGER events_no_update BEFORE UPDATE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
BEGIN
  SELECT RAISE(ABORT, 'events are append-only');
END;
CREATE TRIGGER events_no_duplicate BEFORE INSERT ON events
WHEN EXISTS (SELECT 1 FROM events WHERE seq = NEW.seq)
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
) STRICT;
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
) STRICT;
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
) STRICT;
`


const SCHEMA_V2 = `
CREATE TABLE leases (
  lease_key TEXT PRIMARY KEY CHECK (lease_key = 'plan' OR (lease_key LIKE 'task:%' AND lease_key <> 'task:')),
  holder_session TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT
) STRICT;
CREATE TRIGGER leases_no_delete BEFORE DELETE ON leases
BEGIN
  SELECT RAISE(ABORT, 'leases cannot be deleted');
END;
CREATE TRIGGER leases_generation_monotonic BEFORE UPDATE ON leases
WHEN NEW.generation < OLD.generation
BEGIN
  SELECT RAISE(ABORT, 'lease generation cannot decrease');
END;
CREATE TRIGGER leases_holder_needs_generation BEFORE UPDATE ON leases
WHEN NEW.generation = OLD.generation AND NEW.holder_session <> OLD.holder_session
BEGIN
  SELECT RAISE(ABORT, 'lease holder change requires a new generation');
END;
CREATE TABLE command_log (
  idempotency_key TEXT PRIMARY KEY,
  command TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER command_log_no_update BEFORE UPDATE ON command_log
BEGIN
  SELECT RAISE(ABORT, 'command_log is append-only');
END;
CREATE TRIGGER command_log_no_delete BEFORE DELETE ON command_log
BEGIN
  SELECT RAISE(ABORT, 'command_log is append-only');
END;
`

const SCHEMA_V3 = `
CREATE TABLE submissions (
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  assignment_id TEXT NOT NULL,
  head TEXT NOT NULL,
  base TEXT NOT NULL,
  session_id TEXT NOT NULL,
  submitted_at TEXT NOT NULL,
  reported_event_seq INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq)
) STRICT;
CREATE TRIGGER submissions_no_update BEFORE UPDATE ON submissions
BEGIN
  SELECT RAISE(ABORT, 'submissions are append-only');
END;
CREATE TRIGGER submissions_no_delete BEFORE DELETE ON submissions
BEGIN
  SELECT RAISE(ABORT, 'submissions are append-only');
END;
CREATE TABLE reviews (
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  verdict TEXT NOT NULL CHECK (verdict IN ('pass', 'needs_revision')),
  model TEXT NOT NULL,
  reviewer_session TEXT NOT NULL,
  review_url TEXT,
  reviewed_at TEXT NOT NULL,
  recorded_event_seq INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq)
) STRICT;
CREATE TRIGGER reviews_no_update BEFORE UPDATE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews are append-only');
END;
CREATE TRIGGER reviews_no_delete BEFORE DELETE ON reviews
BEGIN
  SELECT RAISE(ABORT, 'reviews are append-only');
END;
`

const SCHEMA_V4 = `
CREATE TABLE gates (
  gate_id TEXT PRIMARY KEY,
  task_id TEXT,
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  answer TEXT,
  answered_by TEXT,
  answered_at TEXT
) STRICT;
CREATE TRIGGER gates_no_delete BEFORE DELETE ON gates
BEGIN
  SELECT RAISE(ABORT, 'gates cannot be deleted');
END;
CREATE TRIGGER gates_answer_once BEFORE UPDATE ON gates
WHEN OLD.answer IS NOT NULL
  OR NEW.gate_id IS NOT OLD.gate_id
  OR NEW.task_id IS NOT OLD.task_id
  OR NEW.question IS NOT OLD.question
  OR NEW.options_json IS NOT OLD.options_json
  OR NEW.opened_by IS NOT OLD.opened_by
  OR NEW.opened_at IS NOT OLD.opened_at
  OR NEW.answer IS NULL
  OR NEW.answered_by IS NULL
  OR NEW.answered_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'gates only allow one answer update');
END;
CREATE TABLE merges (
  task_id TEXT PRIMARY KEY,
  submission_seq INTEGER NOT NULL CHECK (submission_seq >= 1),
  pr INTEGER NOT NULL CHECK (pr >= 1),
  head TEXT NOT NULL,
  merge_commit TEXT NOT NULL,
  merged_at TEXT NOT NULL,
  merged_event_seq INTEGER NOT NULL
) STRICT;
CREATE TRIGGER merges_no_update BEFORE UPDATE ON merges
BEGIN
  SELECT RAISE(ABORT, 'merges are append-only');
END;
CREATE TRIGGER merges_no_delete BEFORE DELETE ON merges
BEGIN
  SELECT RAISE(ABORT, 'merges cannot be deleted');
END;
CREATE TABLE merge_intents (
  task_id TEXT PRIMARY KEY,
  intent_id TEXT NOT NULL,
  pr INTEGER NOT NULL CHECK (pr >= 1),
  head TEXT NOT NULL,
  review_marker TEXT NOT NULL,
  review_submitted_at TEXT NOT NULL,
  plan_session TEXT NOT NULL,
  started_at TEXT NOT NULL,
  idempotency_key TEXT
) STRICT;
`

const SCHEMA_V5 = `
CREATE TABLE sync_state (
  task_id TEXT NOT NULL,
  field TEXT NOT NULL CHECK (field IN
    ('column','base_sha','head_sha','pr','exec_session','review','startDate','dueDate')),
  issue_id TEXT NOT NULL,
  confirmed_value TEXT,
  pending_value TEXT,
  sent_at INTEGER,
  superseded_value TEXT,
  superseded_sent_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (task_id, field)
) STRICT;
CREATE TABLE sync_run (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  plan_session TEXT NOT NULL,
  plan_generation INTEGER NOT NULL,
  token TEXT NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
`

class StoreError extends Error {
  constructor(code, path, message) {
    super(message)
    this.name = 'StoreError'
    this.code = code
    this.path = path
  }
}

function issueData(severity, code, path, message) {
  return { severity, code, path, message }
}

function errorIssue(issues, code, path, message) {
  issues.push(issueData('error', code, path, message))
}

function pushStoreError(issues, error) {
  if (error instanceof StoreError) {
    errorIssue(issues, error.code, error.path, error.message)
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  errorIssue(issues, 'database_error', 'database', message)
}

function isPlainPrototype(proto) {
  return proto === Object.prototype || proto === null
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && isPlainPrototype(Object.getPrototypeOf(value))
}

export function assertTextValue(value, path, label = 'string') {
  if (!value.isWellFormed()) throw new Error(`${path}: ${label} is not well-formed Unicode`)
  if (value.includes('\u0000')) throw new Error(`${path}: ${label} contains NUL`)
}

function jsonKindOf(value) {
  if (value === null) return 'null'
  return Array.isArray(value) ? 'array' : typeof value
}

function validateJsonNumber(value, _seen, path) {
  if (!Number.isFinite(value)) throw new Error(`${path}: number must be finite`)
  if (Object.is(value, -0)) throw new Error(`${path}: negative zero is not lossless`)
}

function isAllowedArrayKey(key, length) {
  if (key === 'length') return true
  if (typeof key !== 'string' || !ARRAY_INDEX_KEY.test(key)) return false
  return Number(key) < length
}

function arrayEntryProblem(value, index) {
  const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
  return descriptor === undefined || !('value' in descriptor) || !descriptor.enumerable
}

function arrayHasBadEntry(value) {
  for (let index = 0; index < value.length; index += 1) {
    if (arrayEntryProblem(value, index)) return true
  }
  return false
}

function checkArrayEntries(value, path) {
  const extraKey = Reflect.ownKeys(value).find((key) => !isAllowedArrayKey(key, value.length))
  if (extraKey !== undefined) throw new Error(`${path}: unsupported array property`)
  if (arrayHasBadEntry(value)) throw new Error(`${path}: array must be dense with data entries`)
}

function validateJsonArray(value, seen, path) {
  if (Object.getPrototypeOf(value) !== Array.prototype) throw new Error(`${path}: array subclass is not supported`)
  if (seen.has(value)) throw new Error(`${path}: circular reference`)
  seen.add(value)
  try {
    checkArrayEntries(value, path)
    for (let index = 0; index < value.length; index += 1) {
      validateJsonValue(value[index], seen, `${path}[${index}]`)
    }
  } finally {
    seen.delete(value)
  }
}

function validateObjectMember(value, key, seen, path) {
  if (typeof key !== 'string') throw new Error(`${path}: symbol keys are not supported`)
  const member = memberPath(path, key)
  assertTextValue(key, member, 'object key')
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (!('value' in descriptor) || !descriptor.enumerable) {
    throw new Error(`${member}: accessor or non-enumerable property is not supported`)
  }
  validateJsonValue(descriptor.value, seen, member)
}

function validateJsonObject(value, seen, path) {
  if (!isPlainPrototype(Object.getPrototypeOf(value))) throw new Error(`${path}: expected a plain object`)
  if (seen.has(value)) throw new Error(`${path}: circular reference`)
  seen.add(value)
  try {
    for (const key of Reflect.ownKeys(value)) validateObjectMember(value, key, seen, path)
  } finally {
    seen.delete(value)
  }
}

function validateJsonString(value, _seen, path) {
  assertTextValue(value, path)
}

const JSON_VALIDATORS = new Map([
  ['null', () => {}],
  ['string', validateJsonString],
  ['boolean', () => {}],
  ['number', validateJsonNumber],
  ['array', validateJsonArray],
  ['object', validateJsonObject],
])

function validateJsonValue(value, seen = new WeakSet(), path = '$') {
  const validator = JSON_VALIDATORS.get(jsonKindOf(value))
  if (validator === undefined) throw new Error(`${path}: unsupported JSON value type ${typeof value}`)
  validator(value, seen, path)
}

function normalizePayload(payload) {
  const text = canonicalJson(payload)
  return { text, value: JSON.parse(text) }
}

function eventEnvelope(event) {
  return {
    seq: event.seq,
    at: event.at,
    projectId: event.projectId,
    type: event.type,
    actor: event.actor,
    payload: event.payload,
  }
}

function computeEventHash(previousHash, event) {
  return createHash('sha256').update(`${previousHash}${canonicalJson(eventEnvelope(event))}`, 'utf8').digest('hex')
}

function eventsHeadText(head) {
  return canonicalJson({ seq: head.seq, hash: head.hash })
}

function expectedHead(log) {
  if (log.events.length === 0) return { seq: 0, hash: GENESIS_HASH }
  return { seq: log.events[log.events.length - 1].seq, hash: log.lastHash }
}

function readMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row?.value
}

function setMetaValue(db, key, value) {
  db.prepare(`
    INSERT INTO meta (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

function parseJsonText(text, label) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} is not valid JSON`)
  }
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0
}

function isSha256Hex(value) {
  return typeof value === 'string' && SHA256_HEX.test(value)
}

function hasOnlyHeadKeys(value) {
  return Object.keys(value).length === 2 && Object.hasOwn(value, 'seq') && Object.hasOwn(value, 'hash')
}

function isValidHead(value) {
  return isPlainObject(value) && hasOnlyHeadKeys(value) && isNonNegativeSafeInteger(value.seq) && isSha256Hex(value.hash)
}

function parseEventsHead(value) {
  const parsed = parseJsonText(value, 'meta.events_head')
  if (!isValidHead(parsed)) throw new Error('meta.events_head is invalid')
  return { seq: parsed.seq, hash: parsed.hash }
}

function readEventsHead(db) {
  const value = readMeta(db, 'events_head')
  if (value === undefined) throw new StoreError('events_head_missing', 'meta:events_head', 'meta.events_head is missing')
  try {
    return parseEventsHead(value)
  } catch (error) {
    throw new StoreError('events_head_invalid', 'meta:events_head', error.message)
  }
}

function parseEventRow(row, previousHash) {
  let payload
  try {
    payload = JSON.parse(row.payload)
  } catch {
    throw new StoreError('event_payload_invalid', `events:${row.seq}`, 'event payload is not valid JSON')
  }
  if (row.payload !== canonicalJson(payload)) {
    throw new StoreError('event_payload_not_canonical', `events:${row.seq}`, 'event payload is not canonical JSON')
  }
  const event = {
    seq: row.seq,
    at: row.at,
    projectId: row.project_id,
    type: row.type,
    actor: row.actor,
    payload,
  }
  const expected = computeEventHash(previousHash, event)
  if (row.hash !== expected) {
    throw new StoreError('event_hash_mismatch', `events:${row.seq}`, `expected ${expected}, got ${describeValue(row.hash)}`)
  }
  return { event, hash: expected }
}

function loadEventLog(db) {
  const rows = db.prepare('SELECT seq, at, project_id, type, actor, payload, hash FROM events ORDER BY seq').all()
  const events = []
  const hashes = []
  let previousHash = GENESIS_HASH
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row.seq !== index + 1) {
      throw new StoreError('event_seq_gap', 'events', `expected seq ${index + 1}, got ${String(row.seq)}`)
    }
    const entry = parseEventRow(row, previousHash)
    events.push(entry.event)
    hashes.push(entry.hash)
    previousHash = entry.hash
  }
  return { events, hashes, lastHash: previousHash }
}

/**
 * Read persisted events in append order after validating canonical payloads
 * and the hash chain.
 *
 * @param {import('better-sqlite3').Database} db Open store connection.
 * @returns {object[]}
 */
export function readPersistedEvents(db) {
  return loadEventLog(db).events
}

function checkEventsHead(db, log, issues) {
  const expected = expectedHead(log)
  let head
  try {
    head = readEventsHead(db)
  } catch (error) {
    pushStoreError(issues, error)
    return
  }
  if (head.seq !== expected.seq || head.hash !== expected.hash) {
    errorIssue(
      issues,
      'events_head_mismatch',
      'meta:events_head',
      `expected seq ${expected.seq} hash ${expected.hash}, got seq ${head.seq} hash ${head.hash}`,
    )
  }
}

function configureConnection(db) {
  db.pragma('busy_timeout = 5000')
  db.pragma('foreign_keys = ON')
  ensureWalMode(db)
}

function isBusyError(error) {
  const message = error instanceof Error ? error.message : String(error)
  return error?.code === 'SQLITE_BUSY' || /database is locked|database table is locked/u.test(message)
}

function waitBeforeRetry(delayMs) {
  Atomics.wait(WAIT_BUFFER, 0, 0, delayMs)
}

function trySetWal(db) {
  try {
    const mode = db.pragma('journal_mode = WAL', { simple: true })
    if (mode !== 'wal' && mode !== 'memory') return new Error(`cannot enable WAL journal mode: ${String(mode)}`)
    return null
  } catch (error) {
    return error
  }
}

function shouldRetryWal(error, deadline) {
  if (Date.now() >= deadline) return false
  return isBusyError(error)
}

function ensureWalMode(db) {
  const deadline = Date.now() + WAL_RETRY_TIMEOUT_MS
  let delay = WAL_RETRY_MIN_DELAY_MS
  let error = trySetWal(db)
  while (error !== null && shouldRetryWal(error, deadline)) {
    waitBeforeRetry(delay)
    delay = Math.min(delay * 2, WAL_RETRY_MAX_DELAY_MS)
    error = trySetWal(db)
  }
  if (error !== null) throw error
}

function currentVersion(db) {
  return db.pragma('user_version', { simple: true })
}

const MIGRATIONS = [
  Object.freeze({
    version: 1,
    apply(db) {
      db.exec(SCHEMA_V1)
      db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('events_head', GENESIS_HEAD_TEXT)
    },
  }),
  Object.freeze({ version: 2, apply: (db) => db.exec(SCHEMA_V2) }),
  Object.freeze({
    version: 3,
    apply(db) {
      db.exec(SCHEMA_V3)
      const lastSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM events').get().last
      db.prepare(`
        INSERT INTO meta (key, value) VALUES ('workflow_rows_after_seq', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(lastSeq))
    },
  }),
  Object.freeze({
    version: 4,
    apply(db) {
      db.exec(SCHEMA_V4)
      const lastSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS last FROM events').get().last
      db.prepare(`
        INSERT INTO meta (key, value) VALUES ('merge_rows_after_seq', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(String(lastSeq))
    },
  }),
  Object.freeze({ version: 5, apply: (db) => db.exec(SCHEMA_V5) }),
]

function schemaVersionError(version, label = 'database schema version') {
  const error = new Error(`版本不支持: unsupported ${label}: ${String(version)}`)
  error.code = 'STORE_SCHEMA_UNSUPPORTED'
  return error
}

function isReadableSchemaVersion(version) {
  return READABLE_SCHEMA_VERSIONS.includes(version)
}

function migrateLocked(db) {
  let version = currentVersion(db)
  if (version > STORE_SCHEMA_VERSION) throw schemaVersionError(version)
  for (const migration of MIGRATIONS) {
    if (version >= migration.version) continue
    if (version !== migration.version - 1) throw schemaVersionError(version)
    migration.apply(db)
    db.pragma(`user_version = ${migration.version}`)
    version = migration.version
  }
}

function runMigrateHook(options) {
  if (typeof options.beforeMigrateLock === 'function') options.beforeMigrateLock()
}

function migrate(db, options) {
  if (currentVersion(db) === STORE_SCHEMA_VERSION) return
  runMigrateHook(options)
  const upgrade = db.transaction(() => migrateLocked(db))
  upgrade.immediate()
}

function createDatabase(dbPath) {
  if (dbPath !== ':memory:') mkdirSync(dirname(resolve(dbPath)), { recursive: true })
  return new Database(dbPath)
}

/**
 * Open (creating if needed), configure and migrate a writable plan store.
 *
 * `options.beforeMigrateLock` is an optional synchronization seam invoked after
 * the first version read and before acquiring the migration write lock.
 *
 * @param {string} dbPath SQLite database file path, or `:memory:`.
 * @param {{ beforeMigrateLock?: () => void }} [options]
 * @returns {import('better-sqlite3').Database}
 */
export function openStore(dbPath, options = {}) {
  if (typeof dbPath !== 'string' || dbPath === '') throw new Error('database path must be a non-empty string')
  const db = createDatabase(dbPath)
  try {
    configureConnection(db)
    migrate(db, options)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/**
 * Open an existing plan store read-only. Never creates or migrates the main
 * file or modifies any table; SQLite may create `-wal` and `-shm` sidecars for
 * a cold WAL-mode database.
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

/** Open a read-only store after checking it uses a readable schema version (v4 or v5). */
export function openCurrentReadOnlyStore(dbPath) {
  const db = openReadOnlyStore(dbPath)
  try {
    const version = db.pragma('user_version', { simple: true })
    if (!isReadableSchemaVersion(version)) throw schemaVersionError(version)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function withReadTransaction(db, run) {
  db.exec('BEGIN DEFERRED')
  try {
    return run()
  } finally {
    db.exec('ROLLBACK')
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
  return rows.sort((left, right) => compareCodePoints(String(left[idField]), String(right[idField])))
}

function stateRowsFromProjection(projection) {
  return {
    plans: sortRows([...projection.plans.values()].map(planStateRow), 'plan_id'),
    tasks: sortRows([...projection.tasks.values()].map(taskStateRow), 'task_id'),
    assignments: sortRows([...projection.assignments.values()].map(assignmentStateRow), 'assignment_id'),
  }
}

const STATE_COLUMN_SPECS = Object.freeze({
  plan_state: Object.freeze({
    plan_id: { kind: 'text', nullable: false },
    project_id: { kind: 'text', nullable: false },
    rev: { kind: 'integer', nullable: false },
    status: { kind: 'text', nullable: false },
    goal: { kind: 'text', nullable: false },
    autonomy: { kind: 'text', nullable: false },
    updated_at: { kind: 'text', nullable: false },
  }),
  task_state: Object.freeze({
    task_id: { kind: 'text', nullable: false },
    plan_id: { kind: 'text', nullable: false },
    feature_id: { kind: 'text', nullable: false },
    title: { kind: 'text', nullable: false },
    status: { kind: 'text', nullable: false },
    attempts: { kind: 'integer', nullable: false },
    plan_rev: { kind: 'integer', nullable: false },
    ready_since: { kind: 'text', nullable: true },
    document_id: { kind: 'text', nullable: true },
  }),
  assignment_state: Object.freeze({
    assignment_id: { kind: 'text', nullable: false },
    task_id: { kind: 'text', nullable: false },
    state: { kind: 'text', nullable: false },
    topic_id: { kind: 'text', nullable: true },
    session_id: { kind: 'text', nullable: true },
    document_id: { kind: 'text', nullable: true },
    reserved_at: { kind: 'text', nullable: false },
    dispatched_at: { kind: 'text', nullable: true },
    started_at: { kind: 'text', nullable: true },
    last_progress_at: { kind: 'text', nullable: true },
    released_at: { kind: 'text', nullable: true },
    tokens_at_start: { kind: 'integer', nullable: true },
    tokens_at_end: { kind: 'integer', nullable: true },
    progress: { kind: 'real', nullable: true },
  }),
})

const COLUMN_VALUE_CHECKS = Object.freeze({
  text: { valid: (value) => typeof value === 'string', expected: 'text' },
  integer: { valid: (value) => Number.isSafeInteger(value), expected: 'a safe integer' },
  real: { valid: (value) => typeof value === 'number' && Number.isFinite(value), expected: 'a finite number' },
})

function columnProblem(spec, value) {
  if (value === null) return spec.nullable ? null : 'must not be null'
  const check = COLUMN_VALUE_CHECKS[spec.kind]
  return check.valid(value) ? null : `expected ${check.expected}, got ${describeValue(value)}`
}

function validateColumnValue(table, column, spec, value) {
  const problem = columnProblem(spec, value)
  if (problem !== null) throw new Error(`${table}.${column}: ${problem}`)
}

function validateStateRows(rows) {
  const tables = [
    ['plan_state', 'plans'],
    ['task_state', 'tasks'],
    ['assignment_state', 'assignments'],
  ]
  for (const [table, key] of tables) {
    const specs = STATE_COLUMN_SPECS[table]
    for (const row of rows[key]) {
      for (const [column, spec] of Object.entries(specs)) validateColumnValue(table, column, spec, row[column])
    }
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

function formatEventIssues(issues) {
  return issues
    .map((issue) => `${issue.code} ${issue.path}: ${issue.message}`)
    .join('; ')
}

function validateEventBatch(events) {
  const validation = validateEvents(events)
  if (!validation.ok) throw new Error(`invalid events: ${formatEventIssues(validation.issues)}`)
}

function throwWriteVerificationErrors(issues) {
  const errors = issues.filter((issue) => issue.severity === 'error')
  if (errors.length > 0) throw new Error(`write verification failed: ${formatEventIssues(errors)}`)
}

function compareExpectedEventLog(expectedEvents, actualEvents, issues) {
  if (expectedEvents.length !== actualEvents.length) {
    errorIssue(
      issues,
      'event_log_mismatch',
      'events',
      `expected ${expectedEvents.length} events, got ${actualEvents.length}`,
    )
    return
  }
  for (let index = 0; index < expectedEvents.length; index += 1) {
    if (canonicalJson(expectedEvents[index]) === canonicalJson(actualEvents[index])) continue
    errorIssue(
      issues,
      'event_log_mismatch',
      `events:${expectedEvents[index].seq}`,
      'stored event does not match the appended canonical event',
    )
  }
}

function verifyWrittenEventsAndState(db, expectedEvents) {
  const issues = []
  const storedLog = verifyEventLog(db, issues)
  if (storedLog !== null) {
    compareExpectedEventLog(expectedEvents, storedLog.events, issues)
    const projection = projectVerifiedLog(storedLog, issues)
    if (projection !== null) compareState(db, projection, issues)
  }
  throwWriteVerificationErrors(issues)
}

function verifyWrittenMeta(db, snapshot) {
  const issues = []
  checkMeta(db, snapshot, issues)
  throwWriteVerificationErrors(issues)
}

function prepareInputEvent(event, path) {
  if (!isPlainObject(event)) throw new Error('event must be a plain object')
  if (Object.hasOwn(event, 'seq')) throw new Error('event must not include seq; it is assigned under the write lock')
  validateJsonValue(event, new WeakSet(), path)
  return {
    at: event.at,
    projectId: event.projectId,
    type: event.type,
    actor: event.actor,
    payload: normalizePayload(event.payload),
  }
}

function prepareInputEvents(events) {
  if (!Array.isArray(events)) throw new Error('events must be an array')
  return events.map((event, index) => prepareInputEvent(event, `$[${index}]`))
}

function canonicalizeInputEvents(inputs, startSeq) {
  return inputs.map((input, index) => ({
    event: {
      seq: startSeq + index,
      at: input.at,
      projectId: input.projectId,
      type: input.type,
      actor: input.actor,
      payload: input.payload.value,
    },
    payloadText: input.payload.text,
  }))
}

function insertEventRecords(db, records, previousHash) {
  const insert = db.prepare(`
    INSERT INTO events (seq, at, project_id, type, actor, payload, hash)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  let hash = previousHash
  for (const record of records) {
    hash = computeEventHash(hash, record.event)
    insert.run(
      record.event.seq,
      record.event.at,
      record.event.projectId,
      record.event.type,
      record.event.actor,
      record.payloadText,
      hash,
    )
  }
  return hash
}

function updateEventsHead(db, seq, hash) {
  setMetaValue(db, 'events_head', eventsHeadText({ seq, hash }))
}

function replaceStateRows(db, rows) {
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

function expectedLastSeqValue(options) {
  if (typeof options === 'number') return options
  return options?.expectedLastSeq
}

function enforceExpectedLastSeq(options, lastSeq) {
  const expected = expectedLastSeqValue(options)
  if (expected === undefined) return
  if (!isNonNegativeSafeInteger(expected)) throw new Error('expectedLastSeq must be a non-negative safe integer')
  if (expected !== lastSeq) throw new Error(`expected last seq ${expected}, got ${lastSeq}`)
}

function assertHeadMatches(head, log) {
  const computed = expectedHead(log)
  if (head.seq !== computed.seq || head.hash !== computed.hash) {
    throw new Error('meta.events_head does not match the event log')
  }
}

/** Run a callback inside one immediate transaction. */
export function runWriteTransaction(db, run) {
  const execute = db.transaction(run)
  return execute.immediate()
}

function appendEventsLocked(db, inputs, options) {
  const log = loadEventLog(db)
  assertHeadMatches(readEventsHead(db), log)
  const head = expectedHead(log)
  enforceExpectedLastSeq(options, head.seq)
  const records = canonicalizeInputEvents(inputs, head.seq + 1)
  const canonicalEvents = records.map((record) => record.event)
  validateEventBatch(canonicalEvents)
  const projection = projectEvents(EMPTY_PROJECTION, [...log.events, ...canonicalEvents])
  const rows = stateRowsFromProjection(projection)
  validateStateRows(rows)
  const lastHash = insertEventRecords(db, records, head.hash)
  if (records.length > 0) updateEventsHead(db, canonicalEvents[canonicalEvents.length - 1].seq, lastHash)
  replaceStateRows(db, rows)
  verifyWrittenEventsAndState(db, [...log.events, ...canonicalEvents])
  return { events: canonicalEvents, projection }
}

/**
 * Append new events atomically. Input events follow the protocol
 * `NewDomainEvent` shape without `seq`; contiguous seq values are assigned
 * under the write lock. Returns the canonical events with seq and the new
 * projection. Supplying `options.expectedLastSeq` rejects a stale writer and
 * rolls the whole batch back.
 *
 * @param {import('better-sqlite3').Database} db Open store connection.
 * @param {object[]} events New event envelopes without `seq`.
 * @param {{ expectedLastSeq?: number } | number} [options]
 * @returns {{ events: object[], projection: object }}
 */
export function appendEvents(db, events, options = {}) {
  const inputs = prepareInputEvents(events)
  return runWriteTransaction(db, () => appendEventsLocked(db, inputs, options))
}

export function appendEventsInTransaction(db, events, options = {}) {
  return appendEventsLocked(db, prepareInputEvents(events), options)
}

function validateSnapshotRecord(snapshot) {
  if (!isPlainObject(snapshot)) throw new Error('snapshot must be a plain object')
  if (typeof snapshot.key !== 'string' || snapshot.key === '') throw new Error('snapshot.key must be a non-empty string')
  assertTextValue(snapshot.key, 'snapshot.key')
}

/**
 * Record the authoritative snapshot key and checksum in `meta`. Rejects a
 * different `plan_key` once one is recorded; which caller may invoke this is
 * governed by the PT2 lease contract.
 *
 * @param {import('better-sqlite3').Database} db Open store connection.
 * @param {object} snapshot Validated snapshot document.
 * @returns {string} The recorded checksum.
 */
function recordSnapshotLocked(db, snapshot) {
  validateSnapshotRecord(snapshot)
  const checksum = snapshotChecksum(snapshot)
  const existing = readMeta(db, 'plan_key')
  if (existing !== undefined && existing !== snapshot.key) {
    throw new Error(`plan_key is already recorded as ${describeValue(existing)}`)
  }
  setMetaValue(db, 'plan_key', snapshot.key)
  setMetaValue(db, 'snapshot_checksum', checksum)
  // Keep the v4 digest key equal to the checksum so a store registered by the
  // previous checksum algorithm can still be refreshed when its digest matches.
  setMetaValue(db, 'snapshot_content_digest', checksum)
  verifyWrittenMeta(db, snapshot)
  if (readMeta(db, 'snapshot_content_digest') !== checksum) {
    throw new Error('write verification failed: meta.snapshot_content_digest does not match')
  }
  return checksum
}

export function recordSnapshot(db, snapshot) {
  validateSnapshotRecord(snapshot)
  return runWriteTransaction(db, () => recordSnapshotLocked(db, snapshot))
}

export function recordSnapshotInTransaction(db, snapshot) {
  return recordSnapshotLocked(db, snapshot)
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

function readTaskStatusesLocked(db) {
  const version = currentVersion(db)
  if (!isReadableSchemaVersion(version)) throw schemaVersionError(version)
  return new Map(
    db.prepare('SELECT task_id, status FROM task_state ORDER BY task_id').all()
      .map((row) => [row.task_id, row.status]),
  )
}

/**
 * Read each task's status from an existing store in one deferred read
 * transaction without migrating or writing.
 *
 * @param {string} dbPath Existing SQLite database path.
 * @returns {Map<string, string>}
 */
export function readTaskStatuses(dbPath) {
  const db = openReadOnlyStore(dbPath)
  try {
    return withReadTransaction(db, () => readTaskStatusesLocked(db))
  } finally {
    db.close()
  }
}

function gateSortNumber(gateId) {
  const match = /^G([1-9]\d*)$/u.exec(gateId)
  return match === null ? Number.MAX_SAFE_INTEGER : Number(match[1])
}
function readShowTaskStates(db) {
  const states = new Map()
  for (const row of db.prepare('SELECT task_id, status FROM task_state ORDER BY task_id').all()) {
    states.set(row.task_id, { status: row.status, head: null, verdict: null, pr: null, mergeCommit: null })
  }
  return states
}
function applyShowSubmissions(db, states, latestSeq) {
  for (const row of db.prepare('SELECT task_id, seq, head FROM submissions ORDER BY task_id, seq').all()) {
    const entry = states.get(row.task_id)
    if (entry === undefined) continue
    entry.head = row.head
    latestSeq.set(row.task_id, row.seq)
  }
}
function applyShowReviews(db, states, latestSeq) {
  for (const row of db.prepare('SELECT task_id, seq, verdict FROM reviews ORDER BY task_id, seq').all()) {
    const entry = states.get(row.task_id)
    if (entry !== undefined && latestSeq.get(row.task_id) === row.seq) entry.verdict = row.verdict
  }
}
function applyShowMerges(db, states) {
  for (const row of db.prepare('SELECT task_id, pr, merge_commit FROM merges ORDER BY task_id').all()) {
    const entry = states.get(row.task_id)
    if (entry === undefined) continue
    entry.pr = row.pr
    entry.mergeCommit = row.merge_commit
  }
}
function showGateOptions(text) {
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}
function readOpenGateShowStates(db) {
  const gates = db.prepare(`
    SELECT gate_id, task_id, question, options_json, opened_by, opened_at
    FROM gates WHERE answer IS NULL
  `).all().map((row) => ({
    gateId: row.gate_id, taskId: row.task_id, question: row.question,
    options: showGateOptions(row.options_json), openedBy: row.opened_by, openedAt: row.opened_at,
  }))
  gates.sort((left, right) => gateSortNumber(left.gateId) - gateSortNumber(right.gateId))
  return gates
}
function readTaskShowStatesLocked(db) {
  const version = currentVersion(db)
  if (!isReadableSchemaVersion(version)) throw schemaVersionError(version)
  const states = readShowTaskStates(db)
  const latestSeq = new Map()
  applyShowSubmissions(db, states, latestSeq)
  applyShowReviews(db, states, latestSeq)
  applyShowMerges(db, states)
  return { tasks: states, gates: readOpenGateShowStates(db) }
}

/**
 * Read each task's status, latest submission head, verdict for that submission
 * (null before a review), merge record, and unanswered gates read-only, without
 * migrating or writing.
 *
 * @param {string} dbPath Existing SQLite database path.
 * @returns {{ tasks: Map<string, { status: string, head: string | null, verdict: string | null, pr: number | null, mergeCommit: string | null }>, gates: object[] }}
 */
export function readTaskShowStates(dbPath) {
  const db = openReadOnlyStore(dbPath)
  try {
    return withReadTransaction(db, () => readTaskShowStatesLocked(db))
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

function foreignKeySortKey(row) {
  return `${String(row.table)}\u0000${String(row.rowid)}\u0000${String(row.parent)}`
}

function checkForeignKeys(db, issues) {
  const violations = db.pragma('foreign_key_check')
  const list = Array.isArray(violations) ? [...violations] : []
  list.sort((left, right) => compareCodePoints(foreignKeySortKey(left), foreignKeySortKey(right)))
  for (const row of list) {
    errorIssue(
      issues,
      'foreign_key_violation',
      `${String(row.table)}:${String(row.rowid)}`,
      `references missing ${String(row.parent)}`,
    )
  }
}

function readMetaMap(db) {
  return new Map(db.prepare('SELECT key, value FROM meta ORDER BY key').all().map((row) => [row.key, row.value]))
}

function checkPlanKeyMeta(meta, snapshot, issues) {
  if (!meta.has('plan_key')) {
    errorIssue(issues, 'meta_missing', 'meta:plan_key', 'meta.plan_key is missing')
    return
  }
  if (meta.get('plan_key') === snapshot.key) return
  errorIssue(
    issues,
    'meta_plan_key_mismatch',
    'meta:plan_key',
    `expected ${describeValue(snapshot.key)}, got ${describeValue(meta.get('plan_key'))}`,
  )
}

function checkSnapshotChecksumMeta(meta, snapshot, issues) {
  if (!meta.has('snapshot_checksum')) {
    errorIssue(issues, 'meta_missing', 'meta:snapshot_checksum', 'meta.snapshot_checksum is missing')
    return
  }
  const expected = snapshotChecksum(snapshot)
  if (meta.get('snapshot_checksum') === expected) return
  errorIssue(
    issues,
    'snapshot_checksum_mismatch',
    'meta:snapshot_checksum',
    `索引过期: expected ${expected}, got ${describeValue(meta.get('snapshot_checksum'))}; 请用 Plan 租约命令刷新登记（例如 lease renew --scope plan）`,
  )
}

function checkMeta(db, snapshot, issues) {
  const meta = readMetaMap(db)
  checkPlanKeyMeta(meta, snapshot, issues)
  checkSnapshotChecksumMeta(meta, snapshot, issues)
}

function checkTaskSet(db, snapshot, issues) {
  const snapshotKeys = new Set(snapshot.tasks.map((task) => task.key))
  const tableKeys = new Set(db.prepare('SELECT task_id FROM task_state ORDER BY task_id').all().map((row) => row.task_id))
  for (const key of [...snapshotKeys].sort(compareCodePoints)) {
    if (!tableKeys.has(key)) errorIssue(issues, 'task_set_mismatch', `task_state:${key}`, 'snapshot task missing from task_state')
  }
  for (const key of [...tableKeys].sort(compareCodePoints)) {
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

function finishIssues(task, status, merged) {
  const finish = task.finish ?? null
  const path = `$.tasks[${task.key}]`
  if (doneWithoutFinish(status, finish)) {
    if (merged) {
      return [issueData(
        'warning', 'finish_not_in_snapshot', path,
        'task is done and has a merge record, but the local snapshot has no finish yet; pull the merge result into the snapshot',
      )]
    }
    return [issueData('error', 'done_without_finish', path, 'task is done in task_state but snapshot has no finish')]
  }
  if (cancelledWithFinish(status, finish)) {
    return [issueData('error', 'cancelled_with_finish', path, 'task is cancelled in task_state but snapshot has finish')]
  }
  if (finishBeforeDone(status, finish)) {
    return [issueData('warning', 'finish_before_done', path, `snapshot has finish while task_state status is ${status}`)]
  }
  return []
}

function mergedTaskIds(db) {
  return new Set(db.prepare('SELECT task_id FROM merges').all().map((row) => row.task_id))
}

function checkFinish(snapshot, projection, issues, merged) {
  const tasks = [...snapshot.tasks].sort((left, right) => compareCodePoints(left.key, right.key))
  for (const task of tasks) {
    const state = projection.tasks.get(task.key)
    if (state !== undefined) issues.push(...finishIssues(task, state.status, merged.has(task.key)))
  }
}

function pushValidationIssues(issues, validationIssues) {
  for (const issue of validationIssues) {
    errorIssue(issues, issue.code, `events${issue.path.slice(1)}`, issue.message)
  }
}

function verifyEventLog(db, issues) {
  let log
  try {
    log = loadEventLog(db)
  } catch (error) {
    pushStoreError(issues, error)
    return null
  }
  const validation = validateEvents(log.events)
  if (!validation.ok) {
    pushValidationIssues(issues, validation.issues)
    return null
  }
  checkEventsHead(db, log, issues)
  return log
}

function projectVerifiedLog(log, issues) {
  try {
    return projectEvents(EMPTY_PROJECTION, log.events)
  } catch (error) {
    errorIssue(issues, 'projection_failed', 'events', error.message)
    return null
  }
}

function runEventsReadHook(options) {
  if (typeof options.afterEventsRead === 'function') options.afterEventsRead()
}

function verifyNow(options) {
  const value = typeof options.clock === 'function' ? options.clock() : new Date()
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function verifyProjectionState(snapshot, db, log, issues) {
  const projection = projectVerifiedLog(log, issues)
  if (projection === null) return
  compareState(db, projection, issues)
  checkMeta(db, snapshot, issues)
  checkTaskSet(db, snapshot, issues)
  checkFinish(snapshot, projection, issues, mergedTaskIds(db))
}

function outcomeFromIssues(issues) {
  return issues.some((issue) => issue.severity === 'error') ? 'invalid' : 'ok'
}

function verifyOpenStore(snapshot, db, options) {
  const issues = []
  const version = currentVersion(db)
  if (!isReadableSchemaVersion(version)) {
    errorIssue(
      issues,
      'unsupported_schema_version',
      'database',
      `版本不支持: unsupported schema version: ${String(version)}; expected ${READABLE_SCHEMA_VERSIONS.join(' or ')}`,
    )
    return { status: 'io', issues }
  }
  const integrity = db.pragma('integrity_check', { simple: true })
  if (integrity !== 'ok') {
    errorIssue(issues, 'database_corrupt', 'database', `integrity_check failed: ${describeValue(integrity)}`)
    return { status: 'io', issues }
  }
  checkForeignKeys(db, issues)
  issues.push(...writeTableIssues(db, verifyNow(options)))
  const log = verifyEventLog(db, issues)
  if (log !== null) {
    runEventsReadHook(options)
    verifyProjectionState(snapshot, db, log, issues)
  }
  return { status: outcomeFromIssues(issues), issues }
}

/**
 * Read-only consistency check between a validated snapshot and a store file.
 * All queries run inside one deferred read transaction so the version,
 * integrity, foreign keys, event log, state tables and metadata share one
 * snapshot even while another process commits. `options.afterEventsRead` is an
 * optional synchronization seam invoked after the event log read and before
 * the state-table read.
 *
 * @param {object} snapshot Validated snapshot document.
 * @param {string} dbPath Existing SQLite database path.
 * @param {{ afterEventsRead?: () => void, clock?: () => Date | string }} [options]
 * @returns {{ status: 'ok' | 'invalid' | 'io', issues: object[] }}
 */
export function verifyStore(snapshot, dbPath, options = {}) {
  let db
  try {
    db = openReadOnlyStore(dbPath)
  } catch (error) {
    return { status: 'io', issues: [issueData('error', 'database_open_failed', 'database', `cannot open database: ${error.message}`)] }
  }
  try {
    return withReadTransaction(db, () => verifyOpenStore(snapshot, db, options))
  } catch (error) {
    return {
      status: 'io',
      issues: [issueData('error', 'database_read_failed', 'database', `cannot read database: ${error.message}`)],
    }
  } finally {
    db.close()
  }
}
