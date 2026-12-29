import { readBinding } from './merge-binding.mjs'
/**
 * Lease rules, table validation, and time helpers for plan write commands.
 *
 * A lease prevents accidental writes from another session; it does not defend
 * against a malicious process that can write the database file. `leases` and
 * `command_log`, `submissions` and `reviews` live in schema v3, and `gates`,
 * `merges` and `merge_intents` in schema v4; none are part of the event hash
 * chain, so `index` can only detect structural problems in them.
 */
import { canonicalJson } from './snapshot.mjs'
import { isLowerHexSha, isUtcTimestamp } from './format.mjs'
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
const SUBMISSION_SELECT = `SELECT task_id, seq, assignment_id, head, base, session_id, submitted_at, reported_event_seq FROM submissions`
const REVIEW_SELECT = `SELECT task_id, seq, verdict, model, reviewer_session, review_url, reviewed_at, recorded_event_seq FROM reviews`
const GATE_SELECT = `SELECT gate_id, task_id, question, options_json, opened_by, opened_at, answer, answered_by, answered_at FROM gates`
const MERGE_SELECT = `SELECT * FROM merges`
const MERGE_INTENT_SELECT = `SELECT * FROM merge_intents`
const MERGE_INTENT_KEYS = new Set(['markerVersion', 'headSha', 'baseSha', 'diffSha', 'verdict', 'reviewer', 'model'])
const MARKER_BASE_SHA = /^[0-9a-f]{40}$/iu
const MARKER_DIFF_SHA = /^[0-9a-f]{64}$/iu
function markerObject(text) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (Object.keys(parsed).some((key) => !MERGE_INTENT_KEYS.has(key))) return null
  return parsed
}
function markerShapeValid(parsed) {
  if (!isTextValue(parsed.reviewer) || !isTextValue(parsed.model)) return false
  if (parsed.markerVersion === 'v1') return !('baseSha' in parsed) && !('diffSha' in parsed)
  if (parsed.markerVersion !== 'v2') return false
  return MARKER_BASE_SHA.test(parsed.baseSha ?? '') && MARKER_DIFF_SHA.test(parsed.diffSha ?? '')
}
/** Parse a normalized, verified passing review marker stored on a merge intent. */
export function storedReviewMarker(text, head) {
  if (typeof text !== 'string') return null
  const parsed = markerObject(text)
  if (parsed === null || !markerShapeValid(parsed)) return null
  if (parsed.headSha !== head || parsed.verdict !== 'pass') return null
  return canonicalJson(parsed) === text ? parsed : null
}
function isTextValue(value) {
  return isNonEmptyString(value) && !value.includes('\u0000')
}
/** Whether a value is a plain https URL without whitespace. */
export function isHttpsUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://') || /\s/u.test(value)) return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname !== ''
  } catch {
    return false
  }
}
function readEventRecords(db) {
  const events = new Map()
  for (const row of db.prepare('SELECT seq, type, payload FROM events').all()) {
    let payload = null
    try { payload = JSON.parse(row.payload) } catch { payload = null }
    events.set(row.seq, { type: row.type, payload })
  }
  return events
}
function textOrIssue(issues, code, path, value, message) {
  if (isTextValue(value)) return
  pushLeaseError(issues, code, path, message)
}
function seqOrIssue(issues, code, path, value) {
  if (Number.isSafeInteger(value) && value >= 1) return
  pushLeaseError(issues, code, path, 'expected an integer >= 1')
}
function shaOrIssue(issues, path, value) {
  if (isLowerHexSha(value)) return
  pushLeaseError(issues, 'submission_sha_invalid', path, 'expected 40 lowercase hex characters')
}
const WORKFLOW_ROWS_AFTER_SEQ_KEY = 'workflow_rows_after_seq'
const NON_NEGATIVE_INTEGER_TEXT = /^(?:0|[1-9]\d*)$/u
function eventSeqValid(issues, code, path, value) {
  if (Number.isSafeInteger(value) && value >= 1) return true
  pushLeaseError(issues, code, path, 'expected a safe integer >= 1')
  return false
}
function submissionEventIssues(row, issues, events, cutoff, path) {
  if (!eventSeqValid(issues, 'submission_event_seq_invalid', path, row.reported_event_seq)) return false
  if (row.reported_event_seq <= cutoff) {
    pushLeaseError(issues, 'submission_event_historical', path, `event ${String(row.reported_event_seq)} is at or before workflow_rows_after_seq ${String(cutoff)}`)
    return false
  }
  const event = events.get(row.reported_event_seq)
  if (event === undefined) {
    pushLeaseError(issues, 'submission_event_missing', path, `event ${String(row.reported_event_seq)} is missing`)
    return true
  }
  const matches = event.type === 'task.status_changed'
    && event.payload?.taskId === row.task_id
    && event.payload?.to === 'reported'
  if (!matches) pushLeaseError(issues, 'submission_event_mismatch', path, 'expected a reported task.status_changed event for this task')
  return true
}
function submissionAssignmentIssues(row, assignments, issues, path) {
  const assignment = assignments.get(row.assignment_id)
  if (assignment === undefined) {
    pushLeaseError(issues, 'submission_assignment_missing', path, 'assignment_state has no matching assignment row')
    return
  }
  if (assignment.task_id !== row.task_id) {
    pushLeaseError(issues, 'submission_assignment_task_mismatch', path, 'assignment belongs to another task')
  }
  if (assignment.session_id !== row.session_id) {
    pushLeaseError(issues, 'submission_assignment_session_mismatch', path, 'assignment execution session differs from row session')
  }
}
function submissionRowIssues(row, issues, events, assignments, cutoff, refs) {
  const path = `submissions:${String(row.task_id)}#${String(row.seq)}`
  textOrIssue(issues, 'submission_task_invalid', path, row.task_id, 'expected a non-empty task id')
  seqOrIssue(issues, 'submission_seq_invalid', path, row.seq)
  textOrIssue(issues, 'submission_assignment_invalid', path, row.assignment_id, 'expected a non-empty assignment id')
  submissionAssignmentIssues(row, assignments, issues, path)
  shaOrIssue(issues, `${path}.head`, row.head)
  shaOrIssue(issues, `${path}.base`, row.base)
  if (row.head === row.base) pushLeaseError(issues, 'submission_sha_identical', path, 'head and base must differ')
  textOrIssue(issues, 'submission_session_invalid', path, row.session_id, 'expected a non-empty session id')
  timestampProblem(row.submitted_at, `${path}.submitted_at`, issues, 'submission_timestamp_invalid')
  if (submissionEventIssues(row, issues, events, cutoff, path)) {
    refs.set(row.reported_event_seq, (refs.get(row.reported_event_seq) ?? 0) + 1)
  }
}
function reviewVerdictIssues(row, issues, path) {
  if (row.verdict === 'pass' || row.verdict === 'needs_revision') return
  pushLeaseError(issues, 'review_verdict_invalid', path, 'expected pass or needs_revision')
}
function reviewEventIssues(row, issues, events, cutoff, path) {
  if (!eventSeqValid(issues, 'review_event_seq_invalid', path, row.recorded_event_seq)) return false
  if (row.recorded_event_seq <= cutoff) {
    pushLeaseError(issues, 'review_event_historical', path, `event ${String(row.recorded_event_seq)} is at or before workflow_rows_after_seq ${String(cutoff)}`)
    return false
  }
  const event = events.get(row.recorded_event_seq)
  if (event === undefined) {
    pushLeaseError(issues, 'review_event_missing', path, `event ${String(row.recorded_event_seq)} is missing`)
    return true
  }
  const matches = event.type === 'review.recorded'
    && event.payload?.taskId === row.task_id
    && event.payload?.verdict === row.verdict
  if (!matches) pushLeaseError(issues, 'review_event_mismatch', path, 'expected a matching review.recorded event')
  return true
}
function reviewOrderIssues(row, submission, next, issues, path) {
  if (!Number.isSafeInteger(row.recorded_event_seq) || !Number.isSafeInteger(submission.reported_event_seq)) return
  if (row.recorded_event_seq <= submission.reported_event_seq) {
    pushLeaseError(issues, 'review_event_before_submission', `${path}.recorded_event_seq`, 'review event must be after the submission reported event')
  }
  if (next !== undefined && Number.isSafeInteger(next.reported_event_seq)
    && row.recorded_event_seq >= next.reported_event_seq) {
    pushLeaseError(issues, 'review_event_after_next_submission', `${path}.recorded_event_seq`, 'review event must be before the next submission reported event')
  }
}
function reviewRowIssues(row, issues, events, submissionMap, cutoff, refs) {
  const path = `reviews:${String(row.task_id)}#${String(row.seq)}`
  textOrIssue(issues, 'review_task_invalid', path, row.task_id, 'expected a non-empty task id')
  seqOrIssue(issues, 'review_seq_invalid', path, row.seq)
  reviewVerdictIssues(row, issues, path)
  textOrIssue(issues, 'review_model_invalid', path, row.model, 'expected a non-empty model')
  textOrIssue(issues, 'review_session_invalid', path, row.reviewer_session, 'expected a non-empty reviewer session')
  if (row.review_url !== null && !isHttpsUrl(row.review_url)) {
    pushLeaseError(issues, 'review_url_invalid', `${path}.review_url`, 'expected an https URL or null')
  }
  timestampProblem(row.reviewed_at, `${path}.reviewed_at`, issues, 'review_timestamp_invalid')
  const key = `${String(row.task_id)}\u0000${String(row.seq)}`
  const submission = submissionMap.get(key)
  if (submission === undefined) {
    pushLeaseError(issues, 'review_submission_missing', path, 'no matching submission row')
  } else {
    const next = submissionMap.get(`${String(row.task_id)}\u0000${String(row.seq + 1)}`)
    reviewOrderIssues(row, submission, next, issues, path)
  }
  if (reviewEventIssues(row, issues, events, cutoff, path)) {
    refs.set(row.recorded_event_seq, (refs.get(row.recorded_event_seq) ?? 0) + 1)
  }
}
function sequenceGapIssues(rows, prefix, code, issues) {
  const byTask = new Map()
  for (const row of rows) {
    if (!isTextValue(row.task_id) || !Number.isSafeInteger(row.seq)) continue
    const list = byTask.get(row.task_id) ?? []
    list.push(row.seq)
    byTask.set(row.task_id, list)
  }
  for (const [taskId, seqs] of byTask) {
    seqs.sort((left, right) => left - right)
    for (let index = 0; index < seqs.length; index += 1) {
      if (seqs[index] === index + 1) continue
      pushLeaseError(issues, code, `${prefix}:${String(taskId)}`, `expected seq ${index + 1}, got ${String(seqs[index])}`)
      break
    }
  }
}
function reverseReferenceIssues(events, refs, predicate, codes, label, cutoff, issues) {
  for (const [seq, event] of events) {
    if (seq <= cutoff || !predicate(event)) continue
    const count = refs.get(seq) ?? 0
    if (count === 1) continue
    if (count === 0) pushLeaseError(issues, codes.missing, `events:${seq}`, `${label} has no row`)
    else pushLeaseError(issues, codes.duplicate, `events:${seq}`, `${label} has ${count} rows`)
  }
}
function isReportedEvent(event) {
  return event.type === 'task.status_changed' && event.payload?.to === 'reported'
}
function isRecordedReviewEvent(event) {
  return event.type === 'review.recorded'
}
const REPORTED_CODES = Object.freeze({ missing: 'submission_missing', duplicate: 'submission_duplicate' })
const REVIEW_CODES = Object.freeze({ missing: 'review_missing', duplicate: 'review_duplicate' })
function rowsAfterSeq(db, issues, events, key, codes) {
  const path = `meta:${key}`
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  let lastSeq = 0
  for (const seq of events.keys()) if (seq > lastSeq) lastSeq = seq
  if (row === undefined) {
    pushLeaseError(issues, codes.missing, path, `meta.${key} is missing`)
    return 0
  }
  if (typeof row.value !== 'string' || !NON_NEGATIVE_INTEGER_TEXT.test(row.value)) {
    pushLeaseError(issues, codes.invalid, path, 'expected a non-negative integer')
    return 0
  }
  const value = Number(row.value)
  if (!Number.isSafeInteger(value)) {
    pushLeaseError(issues, codes.invalid, path, 'expected a safe non-negative integer')
    return 0
  }
  if (value > lastSeq) {
    pushLeaseError(issues, codes.outOfRange, path, `expected a value <= last event seq ${String(lastSeq)}`)
    return value
  }
  return value
}
const WORKFLOW_BOUNDARY_CODES = Object.freeze({
  missing: 'workflow_rows_after_seq_missing',
  invalid: 'workflow_rows_after_seq_invalid',
  outOfRange: 'workflow_rows_after_seq_out_of_range',
})
const MERGE_BOUNDARY_KEY = 'merge_rows_after_seq'
const MERGE_BOUNDARY_CODES = Object.freeze({
  missing: 'merge_rows_after_seq_missing',
  invalid: 'merge_rows_after_seq_invalid',
  outOfRange: 'merge_rows_after_seq_out_of_range',
})
function gateOptionsValid(text) {
  if (typeof text !== 'string') return null
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  if (!Array.isArray(parsed) || parsed.length < 2) return null
  if (!parsed.every((option) => isTextValue(option))) return null
  if (new Set(parsed).size !== parsed.length) return null
  return parsed
}
function gateTaskIssues(row, issues, taskIds, path) {
  if (row.task_id === null) return
  textOrIssue(issues, 'gate_task_invalid', path, row.task_id, 'expected null or a non-empty task id')
  if (isTextValue(row.task_id) && !taskIds.has(row.task_id)) {
    pushLeaseError(issues, 'gate_task_missing', path, `task_state has no row for ${row.task_id}`)
  }
}
function gateAnswerIssues(row, choices, issues, path) {
  const answered = [row.answer, row.answered_by, row.answered_at]
  const present = answered.filter((value) => value !== null).length
  if (present !== 0 && present !== 3) {
    pushLeaseError(issues, 'gate_answer_incomplete', path, 'answer, answered_by, and answered_at must be all null or all set')
    return
  }
  if (present === 0) return
  textOrIssue(issues, 'gate_answer_invalid', `${path}.answer`, row.answer, 'expected a non-empty answer')
  if (choices !== null && isTextValue(row.answer) && !choices.includes(row.answer)) {
    pushLeaseError(issues, 'gate_answer_invalid', `${path}.answer`, 'answer must be one of the options')
  }
  textOrIssue(issues, 'gate_answered_by_invalid', `${path}.answered_by`, row.answered_by, 'expected a non-empty answered by')
  timestampProblem(row.answered_at, `${path}.answered_at`, issues, 'gate_timestamp_invalid')
}
function gateRowIssues(row, issues, taskIds) {
  const path = `gates:${String(row.gate_id)}`
  if (typeof row.gate_id !== 'string' || !/^G[1-9]\d*$/u.test(row.gate_id)) {
    pushLeaseError(issues, 'gate_id_invalid', path, 'expected G<n>')
  }
  gateTaskIssues(row, issues, taskIds, path)
  textOrIssue(issues, 'gate_question_invalid', path, row.question, 'expected a non-empty question')
  const choices = gateOptionsValid(row.options_json)
  if (choices === null) pushLeaseError(issues, 'gate_options_invalid', path, 'expected a JSON array of at least two unique non-empty options')
  textOrIssue(issues, 'gate_opened_by_invalid', path, row.opened_by, 'expected a non-empty session id')
  timestampProblem(row.opened_at, `${path}.opened_at`, issues, 'gate_timestamp_invalid')
  gateAnswerIssues(row, choices, issues, path)
}
function mergeEventMatches(event, row) {
  return event.type === 'task.status_changed'
    && event.payload?.taskId === row.task_id
    && event.payload?.from === 'merge_ready'
    && event.payload?.to === 'done'
}
function mergeEventIssues(row, issues, events, cutoff, path) {
  if (!eventSeqValid(issues, 'merge_event_seq_invalid', path, row.merged_event_seq)) return false
  if (row.merged_event_seq <= cutoff) {
    pushLeaseError(issues, 'merge_event_historical', path, `event ${String(row.merged_event_seq)} is at or before merge_rows_after_seq ${String(cutoff)}`)
    return false
  }
  const event = events.get(row.merged_event_seq)
  if (event === undefined) {
    pushLeaseError(issues, 'merge_event_missing', path, `event ${String(row.merged_event_seq)} is missing`)
    return true
  }
  if (!mergeEventMatches(event, row)) {
    pushLeaseError(issues, 'merge_event_mismatch', path, 'expected a merge_ready to done event for this task')
    return true
  }
  if (event.payload?.note !== row.merge_commit) {
    pushLeaseError(issues, 'merge_commit_event_mismatch', `${path}.merge_commit`, 'merge_commit differs from the merge event note')
  }
  return true
}
function mergeRowIssues(row, issues, events, submissions, cutoff, refs) {
  const path = `merges:${String(row.task_id)}`
  textOrIssue(issues, 'merge_task_invalid', path, row.task_id, 'expected a non-empty task id')
  seqOrIssue(issues, 'merge_submission_seq_invalid', path, row.submission_seq)
  if (!Number.isSafeInteger(row.pr) || row.pr < 1) pushLeaseError(issues, 'merge_pr_invalid', path, 'expected a positive integer PR number')
  shaOrIssue(issues, `${path}.head`, row.head)
  if (!isLowerHexSha(row.merge_commit)) pushLeaseError(issues, 'merge_commit_invalid', `${path}.merge_commit`, 'expected 40 lowercase hex characters')
  timestampProblem(row.merged_at, `${path}.merged_at`, issues, 'merge_timestamp_invalid')
  const submission = submissions.get(`${String(row.task_id)}\u0000${String(row.submission_seq)}`)
  if (submission === undefined) {
    pushLeaseError(issues, 'merge_submission_missing', path, 'no matching submission row')
  } else if (submission.head !== row.head) {
    pushLeaseError(issues, 'merge_head_mismatch', `${path}.head`, 'head differs from the matching submission')
  }
  if (mergeEventIssues(row, issues, events, cutoff, path)) {
    refs.set(row.merged_event_seq, (refs.get(row.merged_event_seq) ?? 0) + 1)
  }
}
function isMergedDoneEvent(event) {
  return event.type === 'task.status_changed'
    && event.payload?.from === 'merge_ready'
    && event.payload?.to === 'done'
}
function mergeIntentFormatIssues(row, issues, path) {
  textOrIssue(issues, 'merge_intent_id_invalid', `${path}.intent_id`, row.intent_id, 'expected a non-empty intent id')
  if (!Number.isSafeInteger(row.pr) || row.pr < 1) {
    pushLeaseError(issues, 'merge_intent_pr_invalid', path, 'expected a positive integer PR number')
  }
  if (!isLowerHexSha(row.head)) {
    pushLeaseError(issues, 'merge_intent_head_invalid', `${path}.head`, 'expected 40 lowercase hex characters')
  }
  if (storedReviewMarker(row.review_marker, row.head) === null) {
    pushLeaseError(issues, 'merge_intent_marker_invalid', `${path}.review_marker`, 'expected a normalized passing review marker for the intent head')
  }
  timestampProblem(row.review_submitted_at, `${path}.review_submitted_at`, issues, 'merge_intent_submitted_at_invalid')
  textOrIssue(issues, 'merge_intent_plan_session_invalid', `${path}.plan_session`, row.plan_session, 'expected a non-empty plan session')
  timestampProblem(row.started_at, `${path}.started_at`, issues, 'merge_intent_started_at_invalid')
  if (row.idempotency_key !== null && !isTextValue(row.idempotency_key)) {
    pushLeaseError(issues, 'merge_intent_idempotency_key_invalid', `${path}.idempotency_key`, 'expected null or a non-empty idempotency key')
  }
}
function mergeIntentUniquenessIssues(db, intents, issues) {
  const intentIds = new Set()
  const keys = new Set()
  const loggedKeys = new Set(db.prepare('SELECT idempotency_key FROM command_log').all().map((row) => row.idempotency_key))
  for (const row of intents) {
    const path = `merge_intents:${String(row.task_id)}`
    if (isTextValue(row.intent_id)) {
      if (intentIds.has(row.intent_id)) {
        pushLeaseError(issues, 'merge_intent_id_duplicate', `${path}.intent_id`, 'intent_id must be unique')
      }
      intentIds.add(row.intent_id)
    }
    if (!isTextValue(row.idempotency_key)) continue
    if (keys.has(row.idempotency_key)) {
      pushLeaseError(issues, 'merge_intent_idempotency_key_duplicate', `${path}.idempotency_key`, 'idempotency_key must be unique')
    }
    keys.add(row.idempotency_key)
    if (loggedKeys.has(row.idempotency_key)) {
      pushLeaseError(issues, 'merge_intent_idempotency_conflict', `${path}.idempotency_key`, 'idempotency_key already appears in command_log')
    }
  }
}
function mergeIntentTargetIssues(row, issues, taskIds, taskStatuses, latestSubmissions, path) {
  if (!isTextValue(row.task_id)) return
  if (!taskIds.has(row.task_id)) {
    pushLeaseError(issues, 'merge_intent_task_missing', path, `task_state has no row for ${row.task_id}`)
    return
  }
  if (taskStatuses.get(row.task_id) !== 'merge_ready') {
    pushLeaseError(issues, 'merge_intent_task_status_invalid', path, `task_state status is ${String(taskStatuses.get(row.task_id))}, expected merge_ready`)
  }
  const latest = latestSubmissions.get(row.task_id)
  if (latest === undefined) {
    pushLeaseError(issues, 'merge_intent_submission_missing', path, 'task has no submission row')
  } else if (String(latest.head) !== String(row.head)) {
    pushLeaseError(issues, 'merge_intent_head_mismatch', `${path}.head`, 'head differs from the latest submission')
  }
}
function mergeIntentRowIssues(row, issues, taskIds, taskStatuses, latestSubmissions) {
  const path = `merge_intents:${String(row.task_id)}`
  textOrIssue(issues, 'merge_intent_task_invalid', path, row.task_id, 'expected a non-empty task id')
  mergeIntentFormatIssues(row, issues, path)
  mergeIntentTargetIssues(row, issues, taskIds, taskStatuses, latestSubmissions, path)
  issues.push({
    severity: 'warning', code: 'merge_in_progress', path,
    message: `task ${String(row.task_id)} has a pending merge intent; rerun merge to finish`,
  })
}
const MERGE_CODES = Object.freeze({ missing: 'merge_missing', duplicate: 'merge_duplicate' })
function latestSubmissionsOf(submissions) {
  const latestSubmissions = new Map()
  for (const row of submissions) latestSubmissions.set(row.task_id, row)
  return latestSubmissions
}
function checkReviewRows(reviews, issues, events, submissionMap, cutoff, reviewRefs) {
  const reviewTargets = new Map()
  for (const row of reviews) {
    reviewRowIssues(row, issues, events, submissionMap, cutoff, reviewRefs)
    const key = `${String(row.task_id)}\u0000${String(row.seq)}`
    reviewTargets.set(key, (reviewTargets.get(key) ?? 0) + 1)
  }
  for (const [key, count] of reviewTargets) {
    if (count <= 1) continue
    const [taskId, seq] = key.split('\u0000')
    pushLeaseError(issues, 'review_duplicate_submission', `reviews:${taskId}#${seq}`, `submission has ${count} review rows`)
  }
}
function matchesMergeLog(db, binding) {
  if (!binding.key) return true
  const log = db.prepare(`
    SELECT command, request_hash FROM command_log WHERE idempotency_key = ?
  `).get(binding.key)
  return log?.command === binding.request.command && log.request_hash === binding.requestHash
}

function matchesMergeBinding(db, row, latestSubmissions) {
  const binding = readBinding(row)
  if (!binding) return false
  if (row.intent_id) return latestSubmissions.get(row.task_id)?.seq === binding.seq
  return matchesMergeLog(db, binding)
}

function checkMergeBindings(db, issues, rows, latestSubmissions) {
  for (const row of rows) {
    if (row.binding === undefined || row.binding === 'legacy') continue
    if (!matchesMergeBinding(db, row, latestSubmissions)) {
      pushLeaseError(issues, 'merge_binding_invalid', row.task_id, '合并目标或请求绑定无效')
    }
  }
}
function workflowTableIssues(db, issues) {
  const events = readEventRecords(db)
  const cutoff = rowsAfterSeq(db, issues, events, WORKFLOW_ROWS_AFTER_SEQ_KEY, WORKFLOW_BOUNDARY_CODES)
  const mergeCutoff = rowsAfterSeq(db, issues, events, MERGE_BOUNDARY_KEY, MERGE_BOUNDARY_CODES)
  const taskRows = db.prepare('SELECT task_id, status FROM task_state').all()
  const taskIds = new Set(taskRows.map((row) => row.task_id))
  const taskStatuses = new Map(taskRows.map((row) => [row.task_id, row.status]))
  const assignments = new Map(
    db.prepare('SELECT assignment_id, task_id, session_id FROM assignment_state').all()
      .map((row) => [row.assignment_id, row]),
  )
  const submissions = db.prepare(`${SUBMISSION_SELECT} ORDER BY task_id, seq`).all()
  const reviews = db.prepare(`${REVIEW_SELECT} ORDER BY task_id, seq`).all()
  const gates = db.prepare(`${GATE_SELECT} ORDER BY gate_id`).all()
  const merges = db.prepare(`${MERGE_SELECT} ORDER BY task_id`).all()
  const intents = db.prepare(`${MERGE_INTENT_SELECT} ORDER BY task_id`).all()
  const submissionRefs = new Map()
  const reviewRefs = new Map()
  const mergeRefs = new Map()
  for (const row of submissions) submissionRowIssues(row, issues, events, assignments, cutoff, submissionRefs)
  const submissionMap = new Map(submissions.map((row) => [`${String(row.task_id)}\u0000${String(row.seq)}`, row]))
  const latestSubmissions = latestSubmissionsOf(submissions)
  checkReviewRows(reviews, issues, events, submissionMap, cutoff, reviewRefs)
  for (const row of gates) gateRowIssues(row, issues, taskIds)
  checkMergeBindings(db, issues, [...merges, ...intents], latestSubmissions)
  for (const row of merges) mergeRowIssues(row, issues, events, submissionMap, mergeCutoff, mergeRefs)
  for (const row of intents) mergeIntentRowIssues(row, issues, taskIds, taskStatuses, latestSubmissions)
  mergeIntentUniquenessIssues(db, intents, issues)
  sequenceGapIssues(submissions, 'submissions', 'submission_seq_gap', issues)
  reverseReferenceIssues(events, submissionRefs, isReportedEvent, REPORTED_CODES, 'reported event', cutoff, issues)
  reverseReferenceIssues(events, reviewRefs, isRecordedReviewEvent, REVIEW_CODES, 'review.recorded event', cutoff, issues)
  reverseReferenceIssues(events, mergeRefs, isMergedDoneEvent, MERGE_CODES, 'merge_ready→done event', mergeCutoff, issues)
}
function touchedLeaseIssues(db, key, issues, now) {
  const row = db.prepare(`${LEASE_SELECT} WHERE lease_key = ?`).get(key)
  if (row === undefined) return
  const taskId = typeof row.lease_key === 'string' && row.lease_key.startsWith(TASK_LEASE_PREFIX)
    ? row.lease_key.slice(TASK_LEASE_PREFIX.length)
    : null
  const found = taskId !== null && db.prepare('SELECT task_id FROM task_state WHERE task_id = ?').get(taskId) !== undefined
  leaseRowIssues(row, issues, new Set(found ? [taskId] : []))
  leaseExpiryIssues(row, issues, now)
}

/** Structural issues in the schema v3 lease, command-log, submission and review tables. */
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
  workflowTableIssues(db, issues)
  return issues
}
/** Run the same row checks used by `writeTableIssues` for the rows one write touched. */
export function writtenRecordIssues(db, { leaseKey = null, leaseKeys = [], idempotencyKey = null, now }) {
  const issues = []
  const touchedLeaseKeys = new Set([leaseKey, ...leaseKeys].filter((key) => key !== null && key !== undefined))
  for (const key of touchedLeaseKeys) touchedLeaseIssues(db, key, issues, now)
  if (idempotencyKey !== null) {
    const row = db.prepare(`${COMMAND_LOG_SELECT} WHERE idempotency_key = ?`).get(idempotencyKey)
    if (row !== undefined) commandLogRowIssues(row, issues)
  }
  workflowTableIssues(db, issues)
  return issues
}
