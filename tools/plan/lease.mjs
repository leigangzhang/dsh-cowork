/**
 * Lease rules, table validation, and time helpers for plan write commands.
 *
 * A lease prevents accidental writes from another session; it does not defend
 * against a malicious process that can write the database file. `leases` and
 * `command_log` live in schema v2 and are not part of the event hash chain, so
 * `index` can only detect structural problems in them.
 */
import { isUtcTimestamp } from './format.mjs'
export const PLAN_LEASE_KEY = 'plan'
export const PLAN_TTL_MINUTES = 60
export const TASK_TTL_MINUTES = 120
export const MIN_TTL_MINUTES = 5
export const MAX_TTL_MINUTES = 720
const TASK_LEASE_PREFIX = 'task:'
const TASK_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u
const SHA256_HEX = /^[0-9a-f]{64}$/u
const MS_PER_MINUTE = 60_000
function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}
function isPlainIdent(value) {
  return isNonEmptyString(value) && !value.includes('\u0000')
}
/** Parse `plan` or `task:<KEY>` into a normalized scope descriptor, or null. */
export function parseLeaseScope(text) {
  if (text === PLAN_LEASE_KEY) return { scope: 'plan', leaseKey: PLAN_LEASE_KEY, taskId: null }
  if (typeof text !== 'string' || !text.startsWith(TASK_LEASE_PREFIX)) return null
  const taskId = text.slice(TASK_LEASE_PREFIX.length)
  if (!TASK_KEY_PATTERN.test(taskId)) return null
  return { scope: text, leaseKey: text, taskId }
}
/** Default lease TTL in minutes for one scope. */
export function defaultTtlMinutes(scope) {
  return scope === 'plan' ? PLAN_TTL_MINUTES : TASK_TTL_MINUTES
}
/** Whether a ttl-minutes option is inside the supported range. */
export function isValidTtlMinutes(value) {
  return Number.isSafeInteger(value) && value >= MIN_TTL_MINUTES && value <= MAX_TTL_MINUTES
}
/** Convert an injectable clock result to a UTC ISO timestamp. */
export function nowIso(clock = () => new Date()) {
  const value = clock()
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new Error('clock returned an invalid timestamp')
  return date.toISOString()
}
/** Add whole minutes to a UTC ISO timestamp. */
export function addMinutes(isoTimestamp, minutes) {
  return new Date(Date.parse(isoTimestamp) + minutes * MS_PER_MINUTE).toISOString()
}
/** Whether a lease row is past its expiry at `now`. */
export function isLeaseExpired(row, now) {
  return Date.parse(row.expires_at) <= Date.parse(now)
}
/** Camel-case view of a lease row with the current expiry computed. */
export function leaseView(row, now) {
  return {
    leaseKey: row.lease_key,
    holderSession: row.holder_session,
    generation: row.generation,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
    releasedAt: row.released_at,
    expired: isLeaseExpired(row, now),
  }
}
function leaseKeyProblem(key) {
  if (key === PLAN_LEASE_KEY) return null
  if (typeof key !== 'string' || !key.startsWith(TASK_LEASE_PREFIX)) return 'expected plan or task:<KEY>'
  const taskId = key.slice(TASK_LEASE_PREFIX.length)
  return TASK_KEY_PATTERN.test(taskId) ? null : 'expected task:<KEY>'
}
function timestampProblem(value, path, issues, code = 'lease_timestamp_invalid') {
  if (isUtcTimestamp(value)) return true
  issues.push({ severity: 'error', code, path, message: 'expected a UTC ISO timestamp' })
  return false
}
function pushLeaseError(issues, code, path, message) {
  issues.push({ severity: 'error', code, path, message })
}
function leaseIdentityIssues(row, path, issues) {
  const keyProblem = leaseKeyProblem(row.lease_key)
  if (keyProblem !== null) pushLeaseError(issues, 'lease_key_invalid', path, keyProblem)
  if (!isPlainIdent(row.holder_session)) {
    pushLeaseError(issues, 'lease_holder_invalid', path, 'expected a non-empty session id')
  }
  if (!Number.isSafeInteger(row.generation) || row.generation < 1) {
    pushLeaseError(issues, 'lease_generation_invalid', path, 'expected an integer >= 1')
  }
}
function leaseTimestampIssues(row, path, issues) {
  const valid = [
    timestampProblem(row.acquired_at, `${path}.acquired_at`, issues),
    timestampProblem(row.heartbeat_at, `${path}.heartbeat_at`, issues),
    timestampProblem(row.expires_at, `${path}.expires_at`, issues),
  ]
  if (row.released_at !== null) {
    timestampProblem(row.released_at, `${path}.released_at`, issues, 'lease_released_at_invalid')
  }
  if (!valid.every(Boolean)) return
  const ordered = Date.parse(row.acquired_at) <= Date.parse(row.heartbeat_at)
    && Date.parse(row.heartbeat_at) <= Date.parse(row.expires_at)
  if (!ordered) pushLeaseError(issues, 'lease_time_order', path, 'expected acquired_at <= heartbeat_at <= expires_at')
}
function leaseTaskIssues(row, path, issues, taskIds) {
  if (typeof row.lease_key !== 'string' || !row.lease_key.startsWith(TASK_LEASE_PREFIX)) return
  const taskId = row.lease_key.slice(TASK_LEASE_PREFIX.length)
  if (taskIds.has(taskId)) return
  pushLeaseError(issues, 'lease_task_missing', path, `task_state has no row for ${taskId}`)
}
function leaseRowIssues(row, issues, taskIds) {
  const path = `leases:${String(row.lease_key)}`
  leaseIdentityIssues(row, path, issues)
  leaseTimestampIssues(row, path, issues)
  leaseTaskIssues(row, path, issues, taskIds)
}
function leaseExpiryIssues(row, issues, now) {
  if (row.released_at !== null || !isUtcTimestamp(row.expires_at)) return
  if (!isLeaseExpired(row, now)) return
  issues.push({
    severity: 'warning',
    code: 'lease_expired',
    path: `leases:${String(row.lease_key)}`,
    message: `lease expired at ${row.expires_at}`,
  })
}
function commandLogRowIssues(row, issues) {
  const path = `command_log:${String(row.idempotency_key)}`
  if (!isNonEmptyString(row.idempotency_key)) {
    issues.push({ severity: 'error', code: 'command_log_key_invalid', path, message: 'expected a non-empty key' })
  }
  if (!isNonEmptyString(row.command)) {
    issues.push({ severity: 'error', code: 'command_log_command_invalid', path, message: 'expected a command name' })
  }
  if (typeof row.request_hash !== 'string' || !SHA256_HEX.test(row.request_hash)) {
    issues.push({ severity: 'error', code: 'command_log_request_hash_invalid', path, message: 'expected 64 lowercase hex characters' })
  }
  let validResult = true
  try {
    JSON.parse(row.result_json)
  } catch {
    validResult = false
  }
  if (!validResult) {
    issues.push({ severity: 'error', code: 'command_log_result_invalid', path, message: 'result_json is not valid JSON' })
  }
  timestampProblem(row.created_at, `${path}.created_at`, issues, 'command_log_timestamp_invalid')
}
const LEASE_SELECT = `SELECT lease_key, holder_session, generation, acquired_at, heartbeat_at, expires_at, released_at FROM leases`
const COMMAND_LOG_SELECT = 'SELECT idempotency_key, command, request_hash, result_json, created_at FROM command_log'
/** Structural issues in the schema v2 lease and command-log tables. */
export function writeTableIssues(db, now = new Date().toISOString()) {
  const issues = []
  const taskIds = new Set(db.prepare('SELECT task_id FROM task_state').all().map((row) => row.task_id))
  for (const row of db.prepare(`${LEASE_SELECT} ORDER BY lease_key`).all()) {
    leaseRowIssues(row, issues, taskIds)
    leaseExpiryIssues(row, issues, now)
  }
  for (const row of db.prepare(`${COMMAND_LOG_SELECT} ORDER BY idempotency_key`).all()) {
    commandLogRowIssues(row, issues)
  }
  return issues
}
/** Run the same row checks used by `writeTableIssues` for the rows one write touched. */
export function writtenRecordIssues(db, { leaseKey = null, idempotencyKey = null, now }) {
  const issues = []
  if (leaseKey !== null) {
    const row = db.prepare(`${LEASE_SELECT} WHERE lease_key = ?`).get(leaseKey)
    if (row !== undefined) {
      const taskId = typeof row.lease_key === 'string' && row.lease_key.startsWith(TASK_LEASE_PREFIX)
        ? row.lease_key.slice(TASK_LEASE_PREFIX.length)
        : null
      const found = taskId !== null && db.prepare('SELECT task_id FROM task_state WHERE task_id = ?').get(taskId) !== undefined
      leaseRowIssues(row, issues, new Set(found ? [taskId] : []))
      leaseExpiryIssues(row, issues, now)
    }
  }
  if (idempotencyKey !== null) {
    const row = db.prepare(`${COMMAND_LOG_SELECT} WHERE idempotency_key = ?`).get(idempotencyKey)
    if (row !== undefined) commandLogRowIssues(row, issues)
  }
  return issues
}
