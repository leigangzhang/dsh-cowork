/**
 * Common plan write-command machinery and the `lease` command group.
 *
 * Every write opens the store, runs one `BEGIN IMMEDIATE` transaction, checks
 * optional idempotency, validates lease fencing (holder, generation, unreleased,
 * unexpired), performs the writes, and reads the written rows back before
 * commit. Plan-scope writes compare snapshot checksums: a checksum change whose
 * content digest still matches re-registers the snapshot (an older checksum
 * algorithm), while any other change is rejected for the later snapshot/sync
 * flow (PT6). The clock is injectable and read once after the
 * write lock is held; timestamps are UTC ISO.
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  addMinutes, defaultTtlMinutes, isLeaseExpired, isValidTtlMinutes, leaseView,
  MAX_TTL_MINUTES, MIN_TTL_MINUTES, nowIso, PLAN_LEASE_KEY, writtenRecordIssues,
} from './lease.mjs'
import {
  appendEventsInTransaction, assertTextValue, openCurrentReadOnlyStore, openStore,
  recordSnapshotInTransaction, runWriteTransaction,
} from './store.mjs'
import {
  canonicalJson, convertScopePath, featureIdOf, snapshotChecksum,
} from './snapshot.mjs'
import { appendReadyEventsInTransaction } from './ready.mjs'
import './loader.mjs'
const { DEFAULT_BUDGETS } = await import(new URL('../../src/protocol/index.ts', import.meta.url).href)
/** A stable business rejection: exit code 1, with `code` and optional details. */
export class PlanWriteError extends Error {
  constructor(code, message, details = null) {
    super(message)
    this.name = 'PlanWriteError'
    this.code = code
    this.details = details
  }
}
/** A snapshot loading failure deferred until the write transaction has no replay. */
export class PlanSnapshotError extends Error {
  constructor(code, message, { exitCode = 1, issues = null } = {}) {
    super(message)
    this.name = 'PlanSnapshotError'
    this.code = code
    this.exitCode = exitCode
    this.issues = issues
  }
}
function requirementError(message) {
  return new PlanWriteError('invalid_request', message)
}
const MAX_SESSION_LENGTH = 200
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F]/u
export function requireWriteText(value, path, label) {
  if (!isNonEmptyString(value)) throw requirementError(`${path}: ${label} must be a non-empty string`)
  try {
    assertTextValue(value, path, label)
  } catch (error) {
    throw requirementError(error instanceof Error ? error.message : String(error))
  }
  return value
}
export function requireSessionText(value, path, label) {
  requireWriteText(value, path, label)
  if (value.length > MAX_SESSION_LENGTH) {
    throw requirementError(`${path}: ${label} must be at most ${MAX_SESSION_LENGTH} characters`)
  }
  if (CONTROL_CHARACTERS.test(value)) throw requirementError(`${path}: ${label} must not contain control characters`)
  return value
}
export function requireOptionalIdempotencyKey(value) {
  if (value !== null && value !== undefined) requireWriteText(value, 'options.idempotencyKey', 'idempotency key')
}
export function requireOptionalPlanSession(value) {
  if (value !== null && value !== undefined) requireSessionText(value, 'options.planSession', 'plan session')
}
export function assertNoOpenGates(db, taskId) {
  const rows = db.prepare(`
    SELECT gate_id FROM gates
    WHERE answer IS NULL AND (task_id IS NULL OR task_id = ?)
    ORDER BY CAST(SUBSTR(gate_id, 2) AS INTEGER), gate_id
  `).all(taskId)
  if (rows.length === 0) return
  const gateIds = rows.map((row) => row.gate_id)
  throw new PlanWriteError('gate_open', `存在未回答的 gate: ${gateIds.join(', ')}`, { gateIds })
}
/** Reject commands that need a registered store without creating the file. */
export function requireExistingStore(dbPath) {
  if (!existsSync(dbPath)) {
    throw new PlanWriteError('snapshot_not_registered', '运行数据库不存在，Plan 快照尚未登记')
  }
}
/** A merge intent blocks gates and reopen for the Task until merge reruns. */
export function assertNoMergeInProgress(db, taskId = null) {
  const row = taskId === null
    ? db.prepare('SELECT task_id FROM merge_intents ORDER BY task_id LIMIT 1').get()
    : db.prepare('SELECT task_id FROM merge_intents WHERE task_id = ?').get(taskId)
  if (row === undefined) return
  throw new PlanWriteError('merge_in_progress', `任务 ${row.task_id} 正在合并中，请重跑 merge 收尾`, { taskId: row.task_id })
}
function readMetaValue(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value
}
export function readLeaseRow(db, leaseKey) {
  return db.prepare(`
    SELECT lease_key, holder_session, generation, acquired_at, heartbeat_at, expires_at, released_at
    FROM leases WHERE lease_key = ?
  `).get(leaseKey)
}
function readEventCount(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM events').get().count
}
function isNonEmptyString(value) {
  return typeof value === 'string' && value !== ''
}
function hasValidGeneration(value) {
  return Number.isSafeInteger(value) && value >= 1
}
function leaseIsHeld(row, session, generation, now) {
  return row !== undefined
    && row.released_at === null
    && row.holder_session === session
    && row.generation === generation
    && !isLeaseExpired(row, now)
}
function assertClockNotRegressed(row, now) {
  if (row === undefined || Date.parse(now) >= Date.parse(row.heartbeat_at)) return
  throw new PlanWriteError(
    'clock_regressed',
    `当前时间 ${now} 早于租约 ${row.lease_key} 的 heartbeat_at ${row.heartbeat_at}`,
    { leaseKey: row.lease_key, heartbeatAt: row.heartbeat_at },
  )
}
function laterTimestamp(left, right) {
  return Date.parse(left) >= Date.parse(right) ? left : right
}
/** Check holder, generation, unreleased and unexpired in one lease row. */
export function requireHeldLease(db, {
  leaseKey, session, generation, now, code = 'lease_not_held', message = `调用方不持有有效租约 ${leaseKey}`,
}) {
  const row = readLeaseRow(db, leaseKey)
  assertClockNotRegressed(row, now)
  if (!leaseIsHeld(row, session, generation, now)) {
    throw new PlanWriteError(code, message, { leaseKey })
  }
  return row
}
/** Extend a held lease in place without changing generation; omitted TTL never shortens expiry. */
export function touchLease(db, leaseKey, now, ttlMinutes, { explicit = false } = {}) {
  const row = readLeaseRow(db, leaseKey)
  assertClockNotRegressed(row, now)
  const candidate = addMinutes(now, ttlMinutes)
  const expiresAt = explicit || row === undefined ? candidate : laterTimestamp(row.expires_at, candidate)
  db.prepare('UPDATE leases SET heartbeat_at = ?, expires_at = ? WHERE lease_key = ?').run(now, expiresAt, leaseKey)
  return readLeaseRow(db, leaseKey)
}
function requirePlanLease(db, planSession, planGeneration, now) {
  if (!isNonEmptyString(planSession) || !hasValidGeneration(planGeneration)) {
    throw new PlanWriteError('plan_lease_not_held', '需要有效的 Plan 租约持有者凭据')
  }
  const row = readLeaseRow(db, PLAN_LEASE_KEY)
  assertClockNotRegressed(row, now)
  if (!leaseIsHeld(row, planSession, planGeneration, now)) {
    throw new PlanWriteError('plan_lease_not_held', 'Plan 租约持有者凭据无效或已过期')
  }
}
function requestDigest(request) {
  return createHash('sha256').update(canonicalJson(request), 'utf8').digest('hex')
}
function parseStoredResult(text) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('command_log.result_json is not valid JSON')
  }
}
function readIdempotentResult(db, idempotencyKey, command, requestHash) {
  if (idempotencyKey === null) return null
  const row = db.prepare(`
    SELECT command, request_hash, result_json FROM command_log WHERE idempotency_key = ?
  `).get(idempotencyKey)
  if (row === undefined) return null
  if (row.request_hash !== requestHash || row.command !== command) {
    throw new PlanWriteError('idempotency_conflict', `幂等键 ${idempotencyKey} 已用于不同命令或内容`, { idempotencyKey })
  }
  return parseStoredResult(row.result_json)
}
function writeCommandLog(db, { idempotencyKey, command, requestHash, result, now }) {
  if (idempotencyKey === null) return
  db.prepare(`
    INSERT INTO command_log (idempotency_key, command, request_hash, result_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(idempotencyKey, command, requestHash, canonicalJson(result), now)
}
function leaseViewFromResult(result) {
  if (result === null || typeof result !== 'object') return null
  if (typeof result.lease?.leaseKey !== 'string') return null
  return result.lease
}
function verifyLeaseReadBack(db, expectedLease, now) {
  if (expectedLease === null) return
  const row = readLeaseRow(db, expectedLease.leaseKey)
  if (row === undefined) throw new Error(`write verification failed: lease ${expectedLease.leaseKey} is missing`)
  if (canonicalJson(leaseView(row, now)) !== canonicalJson(expectedLease)) {
    throw new Error(`write verification failed: lease ${expectedLease.leaseKey} does not match`)
  }
}
function verifyCommandLogReadBack(db, { idempotencyKey, command, requestHash, result, now }) {
  if (idempotencyKey === null) return
  const row = db.prepare(`
    SELECT command, request_hash, result_json, created_at FROM command_log WHERE idempotency_key = ?
  `).get(idempotencyKey)
  if (row === undefined) throw new Error('write verification failed: command_log row is missing')
  if (row.command !== command || row.request_hash !== requestHash
    || row.result_json !== canonicalJson(result) || row.created_at !== now) {
    throw new Error('write verification failed: command_log row does not match')
  }
}
function verifyWrittenCommand(db, context, result) {
  verifyCommandLogReadBack(db, { ...context, result })
  const expectedLease = leaseViewFromResult(result)
  if (expectedLease !== null) verifyLeaseReadBack(db, expectedLease, context.now)
  const leaseKeys = [context.leaseKey, expectedLease?.leaseKey ?? null]
  const issues = writtenRecordIssues(db, { leaseKeys, idempotencyKey: context.idempotencyKey, now: context.now })
  const errors = issues.filter((issue) => issue.severity === 'error')
  if (errors.length > 0) {
    const text = errors.map((issue) => `${issue.code} ${issue.path}: ${issue.message}`).join('; ')
    throw new Error(`write verification failed: ${text}`)
  }
}
/** Whether `request` is the merge request whose intent row reserved its key. */
export function isMergeIntentRequestOwner(command, request, intentRow) {
  return command === 'merge' && request?.taskId === intentRow.task_id
    && request?.pr === intentRow.pr && request?.planSession === intentRow.plan_session
}
/**
 * Reject a key already reserved by a live merge intent unless this call is the
 * owning merge request finishing that intent.
 */
export function assertIdempotencyKeyNotReserved(db, command, request, idempotencyKey) {
  if (idempotencyKey === null) return
  const row = db.prepare('SELECT task_id, pr, plan_session FROM merge_intents WHERE idempotency_key = ?').get(idempotencyKey)
  if (row === undefined || isMergeIntentRequestOwner(command, request, row)) return
  throw new PlanWriteError(
    'idempotency_conflict',
    `幂等键 ${idempotencyKey} 正被任务 ${row.task_id} 的合并意向占用`,
    { idempotencyKey, taskId: row.task_id },
  )
}
/**
 * Run one idempotent write in a single immediate transaction. `request` is
 * hashed as canonical JSON; the clock is read once after `BEGIN IMMEDIATE`
 * succeeds and reused for fencing, timestamps and the read-back check.
 * `lease`, when present, is validated before the callback and renewed
 * afterwards unless `autoRenew` is false.
 */
export function runWriteCommand(db, options, execute) {
  const { command, request, clock, idempotencyKey = null, lease = null } = options
  const requestHash = requestDigest(request)
  return runWriteTransaction(db, () => {
    const now = nowIso(clock)
    const replay = readIdempotentResult(db, idempotencyKey, command, requestHash)
    if (replay !== null) return replay
    assertIdempotencyKeyNotReserved(db, command, request, idempotencyKey)
    if (lease !== null) requireHeldLease(db, { ...lease, now })
    const result = execute(now)
    if (lease !== null && lease.autoRenew !== false) {
      touchLease(db, lease.leaseKey, now, lease.ttlMinutes, { explicit: lease.explicitTtl === true })
    }
    writeCommandLog(db, { idempotencyKey, command, requestHash, result, now })
    verifyWrittenCommand(
      db,
      { idempotencyKey, command, requestHash, now, leaseKey: lease?.leaseKey ?? null },
      result,
    )
    return result
  })
}
function planScopeSnapshot(snapshot) {
  if (snapshot === undefined || snapshot === null) {
    throw new PlanWriteError('snapshot_invalid', 'Plan 范围的写命令需要有效快照')
  }
  return snapshot
}
function buildPlanCreatedEvent(snapshot, now) {
  const planId = snapshot.key
  const projectId = snapshot.source.project
  const plan = {
    planId, projectId, rev: 1, goal: snapshot.goal, status: 'active', autonomy: 'manual',
    budgets: { ...DEFAULT_BUDGETS }, policies: [], policiesRev: 0,
    source: { kind: 'import', ref: `.plan/${snapshot.key}.lock.json` },
    runParams: {}, priority: 0, createdAt: now, updatedAt: now,
  }
  const features = snapshot.tasks.map((task) => ({
    featureId: featureIdOf(task), planId, title: task.title, dependsOn: [],
    topicId: null, ownedScope: [], status: 'pending',
  }))
  const tasks = snapshot.tasks.map((task) => ({
    taskId: task.key, planId, featureId: featureIdOf(task), title: task.title,
    contract: {
      objective: task.brief, acceptance: [...task.acceptance],
      inScope: task.scope.map(convertScopePath), outOfScope: task.outOfScope.map(convertScopePath),
      inputs: [], outputs: [], estimate: { size: 'S', tokens: 0 }, risk: task.sensitivity,
      affinity: { featureId: featureIdOf(task), topicId: null },
      reviewPolicy: 'independent', policiesRev: 0,
    },
    dependsOn: [...task.dependsOn],
    status: task.finish === null || task.finish === undefined ? 'pending' : 'done',
    gate: task.sensitivity === 'high' ? 'pending' : 'none',
    attempts: 0, planRev: 1, readySince: null, documentId: null,
  }))
  return { at: now, projectId, type: 'plan.created', actor: 'master', payload: { plan, features, tasks } }
}
function assertPlanKeyMatch(storedKey, snapshotKey) {
  if (storedKey === undefined || storedKey === snapshotKey) return
  throw new PlanWriteError('plan_key_mismatch', `plan_key 已登记为 ${storedKey}，与快照 ${snapshotKey} 不一致`)
}
function snapshotMeta(db, snapshot) {
  return {
    storedKey: readMetaValue(db, 'plan_key'),
    checksum: snapshotChecksum(snapshot),
    storedChecksum: readMetaValue(db, 'snapshot_checksum'),
    digest: readMetaValue(db, 'snapshot_content_digest'),
  }
}
function snapshotDigestMissing(meta) {
  return new PlanWriteError(
    'snapshot_digest_missing',
    '数据库缺少 snapshot_content_digest；请先用与登记校验和一致的快照执行一次 Plan 租约命令',
    { expectedChecksum: meta.storedChecksum, actualChecksum: meta.checksum },
  )
}
function snapshotConflict(meta) {
  return new PlanWriteError(
    'snapshot_conflict',
    '快照除 finish 和校验和外的内容已变化，拒绝写入；请交由后续的 snapshot/sync 处理',
    { expectedChecksum: meta.storedChecksum, actualChecksum: meta.checksum },
  )
}
function ensureSnapshotDigest(meta) {
  if (meta.storedChecksum !== undefined && meta.storedChecksum !== meta.checksum && meta.digest === undefined) {
    throw snapshotDigestMissing(meta)
  }
}
function ensurePlanSnapshot(db, snapshot, now) {
  const meta = snapshotMeta(db, snapshot)
  ensureSnapshotDigest(meta)
  if (readEventCount(db) === 0) {
    assertPlanKeyMatch(meta.storedKey, snapshot.key)
    appendEventsInTransaction(db, [buildPlanCreatedEvent(snapshot, now)])
    recordSnapshotInTransaction(db, snapshot)
    appendReadyEventsInTransaction(db, snapshot, snapshot.source.project, now)
    return { initialized: true }
  }
  if (meta.storedKey === undefined) throw new PlanWriteError('snapshot_not_registered', '数据库已有事件但没有登记快照')
  assertPlanKeyMatch(meta.storedKey, snapshot.key)
  if (meta.storedChecksum === meta.checksum) {
    recordSnapshotInTransaction(db, snapshot)
    return { initialized: false, refreshed: false }
  }
  if (meta.digest === meta.checksum) {
    recordSnapshotInTransaction(db, snapshot)
    return { initialized: false, refreshed: true }
  }
  throw snapshotConflict(meta)
}
/** Read-only snapshot comparison for commands that check before an external call. */
export function assertPlanSnapshotCurrent(db, planKey, snapshot, snapshotFailure) {
  if (snapshotFailure !== null && snapshotFailure !== undefined) throw snapshotFailure
  const document = planScopeSnapshot(snapshot)
  if (document.key !== planKey) {
    throw new PlanWriteError('plan_key_mismatch', `快照 key ${document.key} 与 plan_key ${planKey} 不一致`)
  }
  const meta = snapshotMeta(db, document)
  if (meta.storedKey === undefined) throw new PlanWriteError('snapshot_not_registered', '数据库已有事件但没有登记快照')
  assertPlanKeyMatch(meta.storedKey, document.key)
  ensureSnapshotDigest(meta)
  if (meta.storedChecksum === meta.checksum || meta.digest === meta.checksum) return
  throw snapshotConflict(meta)
}
/** Return the stored idempotent result for this request, if one exists. */
export function replayIdempotentResult(db, { command, request, idempotencyKey }) {
  if (idempotencyKey === null || idempotencyKey === undefined) return null
  return readIdempotentResult(db, idempotencyKey, command, requestDigest(request))
}
function ensurePlanKey(db, planKey) {
  const storedKey = readMetaValue(db, 'plan_key')
  if (storedKey === undefined || storedKey !== planKey) {
    throw new PlanWriteError('plan_key_mismatch', `plan_key 与 ${planKey} 不一致或尚未登记`)
  }
}
export function ensureTaskTarget(db, planKey, taskId) {
  ensurePlanKey(db, planKey)
  if (db.prepare('SELECT task_id FROM task_state WHERE task_id = ?').get(taskId) === undefined) {
    throw new PlanWriteError('task_not_found', `task_state 中没有任务 ${taskId}`)
  }
}
export function leaseInsert(db, leaseKey, session, now, expiresAt) {
  db.prepare(`
    INSERT INTO leases (lease_key, holder_session, generation, acquired_at, heartbeat_at, expires_at, released_at)
    VALUES (?, ?, 1, ?, ?, ?, NULL)
  `).run(leaseKey, session, now, now, expiresAt)
  return readLeaseRow(db, leaseKey)
}
export function leaseTakeover(db, leaseKey, session, generation, now, expiresAt) {
  db.prepare(`
    UPDATE leases
    SET holder_session = ?, generation = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?, released_at = NULL
    WHERE lease_key = ?
  `).run(session, generation, now, now, expiresAt, leaseKey)
  return readLeaseRow(db, leaseKey)
}
function activeLeaseAcquire(db, existing, params) {
  const { scopeInfo, session, ttlMinutes, explicitTtl, now } = params
  if (existing === undefined || existing.released_at !== null || isLeaseExpired(existing, now)) return null
  if (existing.holder_session !== session) {
    throw new PlanWriteError(
      'lease_held',
      `租约 ${scopeInfo.leaseKey} 由 ${existing.holder_session} 持有，到 ${existing.expires_at} 过期`,
      { holderSession: existing.holder_session, expiresAt: existing.expires_at, generation: existing.generation },
    )
  }
  return { row: touchLease(db, scopeInfo.leaseKey, now, ttlMinutes, { explicit: explicitTtl }), acquired: false }
}
function requiresPlanAuthority(existing, session) {
  return existing === undefined || existing.holder_session !== session || existing.released_at !== null
}
export function latestActiveAssignment(db, taskId) {
  return db.prepare(`
    SELECT assignment_id, state, session_id, topic_id FROM assignment_state
    WHERE task_id = ? AND state <> 'released'
    ORDER BY reserved_at DESC, assignment_id DESC LIMIT 1
  `).get(taskId)
}
function assertTaskLeaseAssignmentMatches(db, scopeInfo, session) {
  if (scopeInfo.scope === 'plan') return
  const assignment = latestActiveAssignment(db, scopeInfo.taskId)
  if (assignment === undefined || assignment.session_id === session) return
  throw new PlanWriteError(
    'redispatch_required',
    `任务 ${scopeInfo.taskId} 有进行中的指派 ${assignment.assignment_id}（执行会话 ${assignment.session_id ?? '无'}）；换执行会话请用 dispatch 重新派发`,
    { taskId: scopeInfo.taskId, assignmentId: assignment.assignment_id, assignmentSession: assignment.session_id },
  )
}
export function takeoverExpiry(existing, session, explicitTtl, now, ttlMinutes) {
  const candidate = addMinutes(now, ttlMinutes)
  if (existing === undefined || existing.holder_session !== session || explicitTtl) return candidate
  return laterTimestamp(existing.expires_at, candidate)
}
function acquireLeaseRow(db, params) {
  const { scopeInfo, session, ttlMinutes, explicitTtl, now, planSession, planGeneration } = params
  const existing = readLeaseRow(db, scopeInfo.leaseKey)
  assertClockNotRegressed(existing, now)
  assertTaskLeaseAssignmentMatches(db, scopeInfo, session)
  const active = activeLeaseAcquire(db, existing, params)
  if (active !== null) return active
  if (scopeInfo.scope !== 'plan' && requiresPlanAuthority(existing, session)) {
    requirePlanLease(db, planSession, planGeneration, now)
  }
  const expiresAt = takeoverExpiry(existing, session, explicitTtl, now, ttlMinutes)
  if (existing === undefined) {
    return { row: leaseInsert(db, scopeInfo.leaseKey, session, now, expiresAt), acquired: true }
  }
  return {
    row: leaseTakeover(db, scopeInfo.leaseKey, session, existing.generation + 1, now, expiresAt),
    acquired: true,
  }
}
function requireLeaseInputs(options, needsSession = true) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  if (needsSession) requireSessionText(options.session, 'options.session', 'session')
}
export function withWriteStore(dbPath, run) {
  const db = openStore(dbPath)
  try {
    return run(db)
  } finally {
    db.close()
  }
}
function leaseWriteSetup(options) {
  const scopeInfo = leaseScopeOf(options)
  const explicitTtl = options.ttlMinutes !== null && options.ttlMinutes !== undefined
  return { scopeInfo, explicitTtl, resolvedTtl: leaseTtlOf(scopeInfo, options.ttlMinutes) }
}
function leaseScopeOf(options) {
  if (options.scopeInfo === null || options.scopeInfo === undefined) throw requirementError('缺少或无效的 --scope')
  return options.scopeInfo
}
function leaseGenerationOf(options) {
  if (!hasValidGeneration(options.generation)) throw requirementError('缺少有效的 --generation')
  return options.generation
}
export function leaseTtlOf(scopeInfo, ttlMinutes) {
  const resolved = ttlMinutes ?? defaultTtlMinutes(scopeInfo.scope)
  if (!isValidTtlMinutes(resolved)) {
    throw new PlanWriteError('ttl_out_of_range', `ttl-minutes 必须在 ${MIN_TTL_MINUTES} 到 ${MAX_TTL_MINUTES} 之间`)
  }
  return resolved
}
function leaseRequest(command, planKey, scopeInfo, fields) {
  return { command, key: planKey, scope: scopeInfo.scope, ...fields }
}
export function ensurePlanTarget(db, planKey, snapshot, snapshotFailure, now) {
  if (snapshotFailure !== null && snapshotFailure !== undefined) throw snapshotFailure
  const document = planScopeSnapshot(snapshot)
  if (document.key !== planKey) {
    throw new PlanWriteError('plan_key_mismatch', `快照 key ${document.key} 与 plan_key ${planKey} 不一致`)
  }
  ensurePlanSnapshot(db, document, now)
}
function ensureLeaseTarget(db, scopeInfo, planKey, snapshot, snapshotFailure, now) {
  if (scopeInfo.scope === 'plan') ensurePlanTarget(db, planKey, snapshot, snapshotFailure, now)
  else ensureTaskTarget(db, planKey, scopeInfo.taskId)
}
export function writeResult(command, planKey, scopeInfo, extra, row, now) {
  return { ok: true, command, key: planKey, scope: scopeInfo.scope, ...extra, lease: leaseView(row, now) }
}
/** Acquire or renew a Plan or Task lease; Task grant/change needs Plan authority. */
export function acquireLease(dbPath, options) {
  requireLeaseInputs(options)
  requireOptionalPlanSession(options.planSession)
  requireOptionalIdempotencyKey(options.idempotencyKey)
  const { planKey, snapshot = null, snapshotFailure = null } = options
  const { scopeInfo, explicitTtl, resolvedTtl } = leaseWriteSetup(options)
  return withWriteStore(dbPath, (db) => {
    const planFields = scopeInfo.scope === 'plan'
      ? { planSession: null, planGeneration: null }
      : { planSession: options.planSession ?? null, planGeneration: options.planGeneration ?? null }
    const request = leaseRequest('lease.acquire', planKey, scopeInfo, {
      session: options.session, ...planFields, ttlMinutes: options.ttlMinutes ?? null,
    })
    return runWriteCommand(
      db,
      { command: 'lease.acquire', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null, lease: null },
      (now) => {
        ensureLeaseTarget(db, scopeInfo, planKey, snapshot, snapshotFailure, now)
        const { row, acquired } = acquireLeaseRow(db, {
          scopeInfo, session: options.session, ttlMinutes: resolvedTtl, explicitTtl, now,
          planSession: options.planSession, planGeneration: options.planGeneration,
        })
        return writeResult('lease.acquire', planKey, scopeInfo, { acquired }, row, now)
      },
    )
  })
}
/** Renew a held lease; holder session and generation must match. */
export function renewLease(dbPath, options) {
  requireLeaseInputs(options)
  const { planKey, snapshot = null, snapshotFailure = null } = options
  const generation = leaseGenerationOf(options)
  const { scopeInfo, explicitTtl, resolvedTtl } = leaseWriteSetup(options)
  return withWriteStore(dbPath, (db) => {
    const request = leaseRequest('lease.renew', planKey, scopeInfo, {
      session: options.session, generation, ttlMinutes: resolvedTtl,
    })
    return runWriteCommand(
      db,
      { command: 'lease.renew', request, clock: options.clock, idempotencyKey: null, lease: null },
      (now) => {
        requireHeldLease(db, { leaseKey: scopeInfo.leaseKey, session: options.session, generation, now })
        ensureLeaseTarget(db, scopeInfo, planKey, snapshot, snapshotFailure, now)
        const row = touchLease(db, scopeInfo.leaseKey, now, resolvedTtl, { explicit: explicitTtl })
        return writeResult('lease.renew', planKey, scopeInfo, {}, row, now)
      },
    )
  })
}
/** Release a held lease; repeated release for the same generation is a no-op. */
export function releaseLease(dbPath, options) {
  requireLeaseInputs(options)
  requireOptionalIdempotencyKey(options.idempotencyKey)
  const { planKey, idempotencyKey = null } = options
  const generation = leaseGenerationOf(options)
  const scopeInfo = leaseScopeOf(options)
  return withWriteStore(dbPath, (db) => {
    const request = leaseRequest('lease.release', planKey, scopeInfo, { session: options.session, generation })
    return runWriteCommand(
      db,
      { command: 'lease.release', request, clock: options.clock, idempotencyKey, lease: null },
      (now) => {
        const existing = readLeaseRow(db, scopeInfo.leaseKey)
        if (existing === undefined) throw new PlanWriteError('lease_not_held', `没有租约 ${scopeInfo.leaseKey}`)
        assertClockNotRegressed(existing, now)
        if (existing.holder_session !== options.session || existing.generation !== generation) {
          throw new PlanWriteError('lease_not_held', `调用方不持有租约 ${scopeInfo.leaseKey} 的这一代`)
        }
        if (scopeInfo.scope === 'plan') ensurePlanKey(db, planKey)
        else ensureTaskTarget(db, planKey, scopeInfo.taskId)
        if (existing.released_at !== null) {
          return writeResult('lease.release', planKey, scopeInfo, { released: false }, existing, now)
        }
        if (isLeaseExpired(existing, now)) throw new PlanWriteError('lease_not_held', `租约 ${scopeInfo.leaseKey} 已过期`)
        db.prepare('UPDATE leases SET released_at = ? WHERE lease_key = ?').run(now, scopeInfo.leaseKey)
        const row = readLeaseRow(db, scopeInfo.leaseKey)
        return writeResult('lease.release', planKey, scopeInfo, { released: true }, row, now)
      },
    )
  })
}
/** Revoke a Task lease as the live Plan lease holder; Plan leases cannot be revoked. */
export function revokeLease(dbPath, options) {
  requireLeaseInputs(options, false)
  requireOptionalIdempotencyKey(options.idempotencyKey)
  const { planKey, idempotencyKey = null } = options
  const scopeInfo = leaseScopeOf(options)
  if (scopeInfo.scope !== 'plan') requireSessionText(options.planSession, 'options.planSession', 'plan session')
  return withWriteStore(dbPath, (db) => {
    const request = leaseRequest('lease.revoke', planKey, scopeInfo, {
      planSession: options.planSession, planGeneration: options.planGeneration,
    })
    return runWriteCommand(
      db,
      { command: 'lease.revoke', request, clock: options.clock, idempotencyKey, lease: null },
      (now) => {
        if (scopeInfo.scope === 'plan') {
          throw new PlanWriteError('revoke_not_allowed', 'Plan 租约不能 revoke，只能释放或等待过期')
        }
        ensureLeaseTarget(db, scopeInfo, planKey, null, null, now)
        requirePlanLease(db, options.planSession, options.planGeneration, now)
        const existing = readLeaseRow(db, scopeInfo.leaseKey)
        if (existing === undefined) throw new PlanWriteError('lease_not_found', `没有租约 ${scopeInfo.leaseKey}`)
        assertClockNotRegressed(existing, now)
        if (existing.released_at !== null) throw new PlanWriteError('lease_not_held', `租约 ${scopeInfo.leaseKey} 已释放`)
        db.prepare('UPDATE leases SET released_at = ? WHERE lease_key = ?').run(now, scopeInfo.leaseKey)
        const row = readLeaseRow(db, scopeInfo.leaseKey)
        return writeResult('lease.revoke', planKey, scopeInfo, {}, row, now)
      },
    )
  })
}
/** List leases read-only; a missing database returns `database: 'missing'` untouched. */
export function showLeases(dbPath, clock) {
  if (!existsSync(dbPath)) return { database: 'missing', leases: [] }
  const now = nowIso(clock)
  const db = openCurrentReadOnlyStore(dbPath)
  try {
    const rows = db.prepare(`
      SELECT lease_key, holder_session, generation, acquired_at, heartbeat_at, expires_at, released_at
      FROM leases ORDER BY lease_key
    `).all()
    return { database: 'present', leases: rows.map((row) => leaseView(row, now)) }
  } finally {
    db.close()
  }
}
