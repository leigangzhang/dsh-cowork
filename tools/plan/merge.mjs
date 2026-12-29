/** Merge evidence is collected outside SQLite. Only a fresh, unreserved OPEN
 * request may issue a remote merge. Every recovery path is registration-only. */
import { readRemote, remoteTarget, sendMerge, verifyGate } from './merge-remote.mjs'
import { bindingFor, digest, readBinding } from './merge-binding.mjs'
import { isUtcTimestamp } from './format.mjs'
import { appendEventsInTransaction, openCurrentReadOnlyStore, withMigratedTransaction, readPersistedEvents } from './store.mjs'
import './loader.mjs'
import { randomUUID } from 'node:crypto'
import { parseReviewMarker } from '../../scripts/ci/review-verdict.mjs'
import { nowIso, storedReviewMarker } from './lease.mjs'
import { ACTOR, appendReadyEventsInTransaction, statusEvent } from './ready.mjs'
import { canonicalJson } from './snapshot.mjs'
import {
  ensurePlanTaskWrite, latestSubmission, planLeaseOption, projectIdOf, readTaskRow,
  requirePlanLeaseCredentials,
} from './workflow.mjs'
import {
  assertIdempotencyKeyNotReserved, assertNoMergeInProgress, assertNoOpenGates, assertPlanSnapshotCurrent,
  latestActiveAssignment, PlanWriteError,
  readLeaseRow, replayIdempotentResult, requireHeldLease,
  requireWriteText, runWriteCommand, withWriteStore,
} from './write.mjs'
const MERGE_INTENT_ACTIVE_MS = 3 * 60_000
function reviewCommitId(review) { return review?.commit?.oid ?? review?.commit_id ?? review?.commitId ?? null }
function reviewEntries(reviews, headSha) {
  if (!Array.isArray(reviews)) return []
  const entries = []
  reviews.forEach((review, index) => {
    if (review === null || typeof review !== 'object') return
    const commitId = reviewCommitId(review)
    if (commitId !== headSha) return
    const submittedAt = typeof review.submittedAt === 'string' ? review.submittedAt : ''
    const at = submittedAt === '' ? Number.NaN : Date.parse(submittedAt)
    if (!isUtcTimestamp(submittedAt)) reject('pr_review_invalid', '当前 head 的评审时间无效')
    try {
      const marker = parseReviewMarker({ state: review.state, commitId, body: review.body ?? '', headSha })
      entries.push({ marker, submittedAt, at, index })
    } catch {
      // A review without a valid marker is not a verdict for this head.
    }
  })
  entries.sort((left, right) => left.at - right.at || left.index - right.index)
  return entries
}
function latestMarkedReview(reviews, headSha, notAfterMs = null) {
  const entries = reviewEntries(reviews, headSha)
  if (notAfterMs === null) return entries.at(-1) ?? null
  return entries.filter((entry) => entry.at <= notAfterMs).at(-1) ?? null
}
function assertOpenPr(prData, pr) {
  if (String(prData.state ?? '').toUpperCase() !== 'OPEN') {
    throw new PlanWriteError('pr_not_open', `PR #${pr} 未处于 open 状态`, { state: prData.state ?? null })
  }
  if (prData.isDraft === true) throw new PlanWriteError('pr_draft', `PR #${pr} 仍是 draft`)
  if (prData.mergeStateStatus !== 'CLEAN') {
    throw new PlanWriteError('pr_not_clean', `PR #${pr} mergeStateStatus 为 ${String(prData.mergeStateStatus ?? 'null')}，需要 CLEAN`)
  }
}
function assertPassingReview(prData, options, expectedHead, notAfterMs = null) {
  const entry = latestMarkedReview(prData.reviews, expectedHead, notAfterMs)
  if (entry === null) {
    throw new PlanWriteError('pr_review_missing', `PR #${options.pr} 在 head ${expectedHead} 上没有可用的带 review-verdict marker 的评审`)
  }
  if (entry.marker.verdict !== 'pass') {
    throw new PlanWriteError('pr_review_not_pass', `PR #${options.pr} 最新评审结论是 ${entry.marker.verdict}`, { verdict: entry.marker.verdict })
  }
  return entry
}
function intentView(row) {
  return {
    taskId: row.task_id, intentId: row.intent_id, pr: row.pr, head: row.head,
    reviewMarker: row.review_marker, reviewSubmittedAt: row.review_submitted_at,
    planSession: row.plan_session, startedAt: row.started_at, idempotencyKey: row.idempotency_key,
  }
}
function intentIdOf(options) {
  const id = (options.randomUUID ?? randomUUID)()
  if (typeof id !== 'string' || id === '') throw new Error('randomUUID must return a non-empty string')
  return id
}
function mergeResult(key, row) {
  return {
    ok: true, command: readBinding(row).request.command, key, taskId: row.task_id, pr: row.pr, head: row.head,
    mergeCommit: row.merge_commit, submissionSeq: row.submission_seq, mergedAt: row.merged_at, status: 'done',
  }
}
function taskNotMergeReady(options, status) {
  return new PlanWriteError('task_not_merge_ready', `任务 ${options.taskId} 当前状态 ${status} 不是 merge_ready`, { status })
}
function requirePlanMergeLease(db, options, now) {
  requireHeldLease(db, {
    leaseKey: 'plan', session: options.planSession, generation: options.planGeneration,
    now, code: 'plan_lease_not_held', message: 'Plan 租约持有者凭据无效或已过期',
  })
}
function rejectActiveIntent(options, intent, now = nowIso(options.clock)) {
  const deadline = Date.parse(intent.started_at) + MERGE_INTENT_ACTIVE_MS
  const retryAt = new Date(deadline).toISOString()
  const waitSeconds = Math.max(0, Math.ceil((deadline - Date.parse(now)) / 1000))
  throw new PlanWriteError(
    'merge_in_progress',
    `任务 ${options.taskId} 的合并仍在进行中，请至少在 ${retryAt} 后重跑 merge`,
    { taskId: options.taskId, pr: intent.pr, head: intent.head, startedAt: intent.started_at, retryAt, waitSeconds },
  )
}
function intentExpiredAt(now, intent) {
  return Date.parse(now) - Date.parse(intent.started_at) > MERGE_INTENT_ACTIVE_MS
}
function persistMerge(db, options, info, submission, active, now) {
  const projectId = projectIdOf(db)
  const { events: appended } = appendEventsInTransaction(db, [
    statusEvent(now, projectId, options.taskId, 'merge_ready', 'done', 'merged', info.mergeCommit),
    { at: now, projectId, type: 'assignment.released', actor: ACTOR, payload: { assignmentId: active.assignment_id, reason: 'done' } },
  ])
  const mergedEvent = appended.find((event) => event.type === 'task.status_changed' && event.payload.to === 'done')
  const taskLeaseKey = `task:${options.taskId}`
  const taskLease = readLeaseRow(db, taskLeaseKey)
  if (taskLease !== undefined && taskLease.released_at === null) {
    db.prepare('UPDATE leases SET released_at = ? WHERE lease_key = ?').run(now, taskLeaseKey)
  }
  appendReadyEventsInTransaction(db, options.snapshot, projectId, now)
  const row = {
    task_id: options.taskId, submission_seq: submission.seq, pr: options.pr, head: info.head,
    merge_commit: info.mergeCommit, merged_at: now, merged_event_seq: mergedEvent.seq,
  }
  row.binding = bindingFor(row, info.binding)
  db.prepare(`
    INSERT INTO merges (task_id, submission_seq, pr, head, merge_commit, merged_at, merged_event_seq, binding)
    VALUES (@task_id, @submission_seq, @pr, @head, @merge_commit, @merged_at, @merged_event_seq, @binding)
  `).run(row)
  return mergeResult(options.planKey, row)
}

function reject(code, message) {
  throw new PlanWriteError(code, message)
}

function same(left, right) {
  return canonicalJson(left ?? null) === canonicalJson(right ?? null)
}

function requestFor(options, command, target, submission) {
  const request = {
    command, key: options.planKey, taskId: options.taskId, pr: options.pr,
    planSession: options.planSession, planGeneration: options.planGeneration,
  }
  if (command === 'merge.register') Object.assign(request, { target, seq: submission.seq, head: submission.head })
  return request
}

function requireBinding(row) {
  const data = readBinding(row)
  if (!data) reject('merge_binding_invalid', '缺少完整原始绑定，保留记录和预留键')
  return data
}

function checkOwner(options, row, submission, command) {
  const binding = requireBinding(row)
  if (binding.seq !== submission.seq || row.head !== submission.head || options.pr !== row.pr) {
    reject('merge_state_mismatch', 'PR 或提交序号与原始绑定不符')
  }
  if (command !== 'merge.abandon' && binding.key !== (options.idempotencyKey ?? null)) {
    reject('idempotency_conflict', '必须使用原始幂等键')
  }
  verifyIdentity(binding.request, options, command)
  return binding
}

function verifyIdentity(request, options, command) {
  if (request.planGeneration !== options.planGeneration || request.planSession !== options.planSession) {
    reject('merge_generation_mismatch', '原始代次不符，缺少可信的独占恢复授权')
  }
  if (request.key !== options.planKey) reject('merge_state_mismatch', 'Plan 与原始绑定不符')
  if (command === 'merge' && request.command !== command) reject('idempotency_conflict', '登记键不能用于普通合并')
}

function inspect(db, options, command, now, ownIntent = false) {
  assertPlanSnapshotCurrent(db, options.planKey, options.snapshot, options.snapshotFailure ?? null)
  requirePlanMergeLease(db, options, now)
  const task = readTaskRow(db, options.taskId)
  const intent = db.prepare('SELECT * FROM merge_intents WHERE task_id = ?').get(options.taskId)
  const merged = db.prepare('SELECT * FROM merges WHERE task_id = ?').get(options.taskId)
  const log = inspectKey(db, options, command, intent, merged)
  const { submission, review } = inspectReview(db, options, task, merged)
  const active = inspectAssignment(db, options, task, intent, merged, submission)
  if (intent && !ownIntent) checkAge(options, intent, now)
  const row = intent ?? merged
  const binding = row ? checkOwner(options, row, submission, command) : null
  if (binding && !same(binding.request, requestFor(options, binding.request.command, binding.target, submission))) {
    reject('merge_binding_invalid', '原请求摘要与当前身份不符')
  }
  return { intent, merged, submission, review, active, binding, log, task, lease: readLeaseRow(db, 'plan') }
}

function inspectKey(db, options, command, intent, merged) {
  const key = options.idempotencyKey ?? null
  const log = key && db.prepare('SELECT * FROM command_log WHERE idempotency_key = ?').get(key)
  if (key && !intent) assertIdempotencyKeyNotReserved(db, key)
  if (log) checkLogOwner(command, intent, merged)
  return log
}

function checkLogOwner(command, intent, merged) {
  if (intent) reject('idempotency_conflict', '意向与命令日志冲突')
  if (!merged && command !== 'merge.abandon') reject('idempotency_conflict', '已有日志缺少对应登记')
}

function inspectReview(db, options, task, merged) {
  const submission = latestSubmission(db, options.taskId)
  if (!merged && task.status !== 'merge_ready') throw taskNotMergeReady(options, task.status)
  if (!submission) reject('review_not_pass', '缺少最新提交')
  const review = db.prepare('SELECT * FROM reviews WHERE task_id = ? AND seq = ?').get(options.taskId, submission.seq)
  if (review?.verdict !== 'pass') reject('review_not_pass', '最近提交没有 pass 评审')
  return { submission, review }
}

function inspectAssignment(db, options, task, intent, merged, submission) {
  const active = latestActiveAssignment(db, options.taskId)
  if (merged && (intent || task.status !== 'done' || active)) reject('merge_state_mismatch', '已登记状态与意向或指派冲突')
  if (!merged) {
    assertNoOpenGates(db, options.taskId)
    if (!active || active.assignment_id !== submission.assignment_id) reject('invalid_transition', '缺少原始指派')
  }
  return active
}

function checkAge(options, intent, now) {
  if (!isUtcTimestamp(intent.started_at)) reject('merge_binding_invalid', '意向时间无效')
  if (!intentExpiredAt(now, intent)) rejectActiveIntent(options, intent, now)
}

function preflight(path, options, command) {
  requirePlanLeaseCredentials(options, path)
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  if (typeof options.gh !== 'function' || !Number.isSafeInteger(options.pr) || options.pr < 1) {
    reject('invalid_request', '需要正整数 PR 和 gh 执行函数')
  }
  if (options.managed !== undefined) reject('merge_managed_unsupported', '受管恢复须由 PT4 接入')
  const db = openCurrentReadOnlyStore(path)
  try {
    return db.transaction(() => inspect(db, options, command, nowIso(options.clock)))()
  } finally { db.close() }
}

function verifyCurrent(db, options, command, pre, now, ownIntent) {
  const current = inspect(db, options, command, now, ownIntent)
  for (const field of ['intent', 'merged', 'submission', 'review', 'active', 'task', 'lease', 'log']) {
    if (!same(current[field], pre[field])) reject('merge_in_progress', '预读后状态发生变化')
  }
  return current
}

function confirmTarget(options, target) {
  const { branch, ...expected } = target
  if (!same(remoteTarget(options), expected)) reject('pr_identity_mismatch', '仓库或目标分支已变化')
}

function createIntent(path, options, pre, remote) {
  const { view, target } = remote
  assertOpenPr(view, options.pr)
  if (view.isDraft !== false) reject('pr_draft', 'PR 草稿状态不明')
  const evidence = assertPassingReview(view, options, pre.submission.head)
  verifyGate(options, target, pre.submission.head)
  confirmTarget(options, target)
  return withMigratedTransaction(path, db => {
    const now = nowIso(options.clock)
    verifyCurrent(db, options, 'merge', pre, now, false)
    const request = requestFor(options, 'merge', target, pre.submission)
    const row = {
      task_id: options.taskId, intent_id: intentIdOf(options), pr: options.pr, head: pre.submission.head,
      review_marker: canonicalJson(evidence.marker), review_submitted_at: evidence.submittedAt,
      plan_session: options.planSession, started_at: now, idempotency_key: options.idempotencyKey ?? null,
    }
    row.binding = bindingFor(row, {
      request, requestHash: digest(request), target, seq: pre.submission.seq, key: row.idempotency_key,
      intentId: row.intent_id, review: evidence.marker, submittedAt: evidence.submittedAt,
    })
    db.prepare(`
      INSERT INTO merge_intents (task_id, intent_id, pr, head, review_marker, review_submitted_at, plan_session, started_at, idempotency_key, binding)
      VALUES (@task_id, @intent_id, @pr, @head, @review_marker, @review_submitted_at, @plan_session, @started_at, @idempotency_key, @binding)
    `).run(row)
    return { ...pre, intent: row, binding: requireBinding(row) }
  })
}

function consume(db, intent) {
  const deleted = db.prepare('DELETE FROM merge_intents WHERE task_id = ? AND intent_id = ?').run(intent.task_id, intent.intent_id)
  if (deleted.changes !== 1) reject('merge_in_progress', '原意向已变化')
}

function replay(db, options, pre, current, info) {
  const { merged, binding } = current
  const { checksum, ...evidence } = binding
  if (!same(evidence, info.binding) || merged.merge_commit !== info.mergeCommit
    || (pre.merged && !same(pre.merged, merged))) reject('merge_state_mismatch', '登记结果与原请求不符')
  verifyDone(db, options, merged)
  const result = mergeResult(options.planKey, merged)
  const cached = replayIdempotentResult(db, { command: binding.request.command, request: binding.request, idempotencyKey: binding.key })
  if (binding.key !== null && !same(cached, result)) reject('idempotency_conflict', '登记日志不符')
  return result
}

function verifyDone(db, options, merged) {
  const event = readPersistedEvents(db).find(item => item.seq === merged.merged_event_seq)
  if (event?.type !== 'task.status_changed' || event.payload.taskId !== options.taskId
    || event.payload.from !== 'merge_ready' || event.payload.to !== 'done' || event.payload.note !== merged.merge_commit) {
    reject('merge_state_mismatch', 'done 事件不符')
  }
}

function originalEvidence(pre, view, options, head) {
  if (pre.binding) return pre.binding
  const evidence = assertPassingReview(view, options, head, Date.parse(view.mergedAt))
  return { review: evidence.marker, submittedAt: evidence.submittedAt, intentId: null }
}

function registrationEvidence(options, command, pre, remote) {
  const { target, view, candidate } = remote
  if (view.state !== 'MERGED') reject('pr_not_merged', '只能登记已合并的 PR')
  const head = pre.submission.head
  const evidence = originalEvidence(pre, view, options, head)
  const request = pre.binding?.request ?? requestFor(options, command, target, pre.submission)
  const binding = {
    request, requestHash: digest(request), target, seq: pre.submission.seq, key: options.idempotencyKey ?? null,
    intentId: evidence.intentId, review: evidence.review,
    submittedAt: evidence.submittedAt, mergedAt: view.mergedAt,
  }
  validateEvidence(binding, head)
  return { head, mergeCommit: candidate, binding }
}

function validateEvidence(binding, head) {
  if (!isUtcTimestamp(binding.submittedAt) || Date.parse(binding.submittedAt) > Date.parse(binding.mergedAt)
    || !storedReviewMarker(canonicalJson(binding.review), head)) reject('merge_intent_invalid', '评审证据或时间无效')
}

function register(path, options, command, pre, remote, ownIntent) {
  const info = registrationEvidence(options, command, pre, remote)
  const { binding } = info
  const { request } = binding
  confirmTarget(options, binding.target)
  return withMigratedTransaction(path, db => {
    const now = nowIso(options.clock)
    const current = inspect(db, options, command, now, ownIntent)
    if (current.merged) {
      if (!same(pre.submission, current.submission) || !same(pre.review, current.review)) {
        reject('merge_state_mismatch', '提交或评审已变化')
      }
      return replay(db, options, pre, current, info)
    }
    verifyCurrent(db, options, command, pre, now, ownIntent)
    if (current.intent) consume(db, current.intent)
    return runWriteCommand(db, {
      command: request.command, request, clock: () => new Date(now), idempotencyKey: binding.key,
      lease: planLeaseOption(options.planSession, options.planGeneration),
    }, () => {
      const result = persistMerge(db, options, info, current.submission, current.active, now)
      return result
    })
  })
}

function executeMerge(path, options, command) {
  const pre = preflight(path, options, command)
  const head = pre.submission.head
  const remote = readRemote(options, head, pre.binding?.target)
  if (remote.view.state === 'MERGED' || command === 'merge.register' || pre.intent || pre.merged) {
    return register(path, options, command, pre, remote, false)
  }
  const pending = createIntent(path, options, pre, remote)
  let failure
  try { sendMerge(options, remote.target, head) } catch (error) { failure = error }
  try {
    const result = readRemote(options, head, remote.target)
    return register(path, options, command, pending, result, true)
  } catch (error) {
    if (!failure) throw error
    failure.details = { taskId: options.taskId, pr: options.pr, expectedHead: head, checkCode: error.code }
    throw failure
  }
}

export function mergeTask(path, options) {
  return executeMerge(path, options, 'merge')
}

export function registerMerge(path, options) {
  return executeMerge(path, options, 'merge.register')
}

function checkAbandonKey(options, original) {
  if (options.idempotencyKey && options.idempotencyKey === original?.idempotency_key) {
    reject('idempotency_conflict', '清理不能使用原合并键')
  }
}

function readAbandonment(path, options) {
  const db = openCurrentReadOnlyStore(path)
  let intent, cached
  try {
    intent = db.prepare('SELECT * FROM merge_intents WHERE task_id = ?').get(options.taskId)
    if (!intent && options.idempotencyKey) {
      const row = db.prepare('SELECT result_json FROM command_log WHERE idempotency_key = ?').get(options.idempotencyKey)
      if (row) cached = JSON.parse(row.result_json)
    }
  } finally { db.close() }
  if (!intent && !cached) reject('merge_intent_not_found', '没有待清理意向')
  const original = intent ?? cached.original
  checkAbandonKey(options, original)
  return { intent, cached, original, binding: requireBinding(original) }
}

export function abandonMerge(path, options) {
  requirePlanLeaseCredentials(options, path)
  const reason = requireWriteText(options.reason, 'options.reason', 'reason')
  const command = 'merge.abandon'
  const { intent, cached, original, binding } = readAbandonment(path, options)
  const args = { ...options, pr: original.pr }
  const pre = preflight(path, args, command)
  checkOwner(args, original, pre.submission, command)
  if (pre.merged || !same(intent, pre.intent)) reject('merge_in_progress', '意向状态已变化')
  const remote = readRemote(args, original.head, binding.target, true)
  if (remote.view.state === 'MERGED') reject('merge_already_merged', '已合并，请执行仅登记')
  if (remote.view.state !== 'CLOSED') reject('pr_not_closed', '仅允许清理已关闭且未合并的 PR')
  confirmTarget(args, remote.target)
  const request = { ...requestFor(args, command), reason, original }
  const result = { ok: true, command, key: args.planKey, taskId: args.taskId, reason, intent: intentView(original), original, prState: 'CLOSED' }
  return withMigratedTransaction(path, db => {
    const now = nowIso(args.clock)
    verifyCurrent(db, args, command, pre, now, false)
    if (cached) {
      const replay = replayIdempotentResult(db, { command, request, idempotencyKey: args.idempotencyKey })
      if (!same(replay, result)) reject('idempotency_conflict', '清理日志不符')
      return result
    }
    return runWriteCommand(db, {
      command, request, clock: () => new Date(now), idempotencyKey: args.idempotencyKey ?? null,
      lease: planLeaseOption(args.planSession, args.planGeneration),
    }, () => {
      consume(db, original)
      return result
    })
  })
}
/** Reopen an in_review or merge_ready Task to running through blocked. */
export function reopenTask(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  const reason = requireWriteText(options.reason, 'options.reason', 'reason')
  requirePlanLeaseCredentials(options, dbPath)
  return withWriteStore(dbPath, (db) => {
    const request = {
      command: 'reopen', key: options.planKey, taskId: options.taskId, reason,
      planSession: options.planSession, planGeneration: options.planGeneration,
    }
    return runWriteCommand(
      db,
      {
        command: 'reopen', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null,
        lease: planLeaseOption(options.planSession, options.planGeneration),
      },
      (now) => {
        assertNoMergeInProgress(db, options.taskId)
        const task = ensurePlanTaskWrite(db, options, now)
        if (task.status !== 'in_review' && task.status !== 'merge_ready') {
          throw new PlanWriteError('invalid_transition', `任务 ${options.taskId} 当前状态 ${task.status} 不能 reopen`, {
            status: task.status,
          })
        }
        const projectId = projectIdOf(db)
        appendEventsInTransaction(db, [
          statusEvent(now, projectId, options.taskId, task.status, 'blocked', 'blocker', reason),
          statusEvent(now, projectId, options.taskId, 'blocked', 'running', 'answered', reason),
        ])
        return { ok: true, command: 'reopen', key: options.planKey, taskId: options.taskId, status: 'running', reason }
      },
    )
  })
}
