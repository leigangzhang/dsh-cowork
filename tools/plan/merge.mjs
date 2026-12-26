/**
 * Merge registration and reopen commands.
 *
 * Merge check and PR verification run without a database write lock and call
 * the injectable gh executor with an argument array. Before issuing `gh pr
 * merge`, one write transaction re-checks the Plan lease, Task state, latest
 * submission head, pass review and open gates, then records a merge intent with
 * the verified review evidence. Registration consumes that intent in one
 * transaction (deleting it together with the merge rows), so a review posted
 * between the merge command and registration cannot block completion. An
 * already merged PR without an intent is registered using the latest marked
 * review submitted no later than `mergedAt`.
 *
 * Merge intent rules:
 * - Identity is `intent_id` (randomUUID, injectable): every write or update
 *   gets a fresh id, and recognizing "the row I saw" compares only that id.
 * - Compare-and-write: `writeIntent` receives the preflight intent (or null),
 *   rereads inside the transaction and writes only when it saw null and none
 *   exists, or saw X, X is still current, and X is older than the 3-minute
 *   takeover window by the transaction clock; otherwise reject
 *   `merge_in_progress`, write nothing, and issue no merge command.
 * - Retain the intent when the PR cannot be read after the merge command, the
 *   lease is invalid, or the intent is no longer the caller's.
 * - Delete only four ways: registration to done or an already-done branch
 *   (any identity); the caller's own failed merge command reread as OPEN; a
 *   timeout rerun whose recheck fails; or the abandon command. The last three
 *   revalidate the Plan lease and `intent_id` in the write transaction.
 * - Remote outcome mismatch (merged with another head/base, or closed
 *   unmerged) returns `merge_outcome_mismatch` and deletes the intent only
 *   past the takeover window; within it returns `merge_in_progress`. The Task
 *   stays `merge_ready` for reopen.
 * - `merge abandon` is the Plan-lease-only escape hatch for an expired intent:
 *   it reads the PR once, refuses a merge that matches the intent, allows an
 *   unreadable PR (`prState: "unknown"`), deletes the intent without changing
 *   the Task, and never calls `gh pr merge`.
 */
import './loader.mjs'
import { randomUUID } from 'node:crypto'
import { parseReviewMarker } from '../../scripts/ci/review-verdict.mjs'
import { isLowerHexSha } from './format.mjs'
import { nowIso, storedReviewMarker } from './lease.mjs'
import { ACTOR, appendReadyEventsInTransaction, statusEvent } from './ready.mjs'
import { canonicalJson } from './snapshot.mjs'
import { appendEventsInTransaction, runWriteTransaction } from './store.mjs'
import {
  ensurePlanTaskWrite, latestSubmission, planLeaseOption, projectIdOf, readTaskRow, requireGeneration,
  requirePlanLeaseCredentials,
} from './workflow.mjs'
import {
  assertIdempotencyKeyNotReserved, assertNoMergeInProgress, assertNoOpenGates, assertPlanSnapshotCurrent,
  ensureTaskTarget, isMergeIntentRequestOwner, latestActiveAssignment, PlanSnapshotError, PlanWriteError,
  readLeaseRow, replayIdempotentResult, requireExistingStore, requireHeldLease,
  requireOptionalIdempotencyKey, requireSessionText, requireWriteText, runWriteCommand, withWriteStore,
} from './write.mjs'
const PR_VIEW_FIELDS = 'state,isDraft,mergeStateStatus,baseRefName,headRefOid,mergedAt,mergeCommit,reviews'
// One gh call times out after 60s; keep a 3-minute takeover window for the merge
// call and the post-merge PR reread before another caller may rerun the checks.
const MERGE_INTENT_ACTIVE_MS = 3 * 60_000
function externalError(code, message, details = null) {
  const error = new PlanWriteError(code, message, details)
  error.exitCode = 2
  return error
}
function ghError(code, message) { return { ok: false, code, message } }
function ghThrown(error) { return ghError(error?.code === 'ETIMEDOUT' ? 'gh_timeout' : 'gh_failed', error?.message ?? String(error)) }
function ghTimedOut(outcome) { return outcome.timedOut === true || outcome.error?.code === 'ETIMEDOUT' }
function ghFailureMessage(outcome) {
  const stderr = typeof outcome.stderr === 'string' ? outcome.stderr.trim() : ''
  if (stderr !== '') return stderr
  if (typeof outcome.error?.message === 'string') return outcome.error.message
  return `gh exited ${String(outcome.status)}`
}
function invokeGh(gh, args) {
  let outcome
  try { outcome = gh(args) } catch (error) { return ghThrown(error) }
  if (outcome === null || typeof outcome !== 'object') return ghError('gh_failed', 'gh executor returned an invalid result')
  if (ghTimedOut(outcome)) return ghError('gh_timeout', 'gh timed out')
  if (outcome.status !== 0 || outcome.error) return ghError('gh_failed', ghFailureMessage(outcome))
  return { ok: true, stdout: String(outcome.stdout ?? '') }
}
function prViewArgs(pr) { return ['pr', 'view', String(pr), '--json', PR_VIEW_FIELDS] }
function tryReadPr(gh, pr) {
  const out = invokeGh(gh, prViewArgs(pr))
  if (!out.ok) return out
  try {
    return { ok: true, data: JSON.parse(out.stdout) }
  } catch {
    return ghError('gh_failed', 'gh pr view returned invalid JSON')
  }
}
function readPr(gh, pr) {
  const result = tryReadPr(gh, pr)
  if (!result.ok) throw externalError(result.code, `读取 PR #${pr} 失败: ${result.message}`)
  return result.data
}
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
    if (Number.isNaN(at)) return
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
function mergeCommitOf(prData) { return typeof prData.mergeCommit === 'string' ? prData.mergeCommit : prData.mergeCommit?.oid ?? null }
function isMergedPr(prData) {
  return String(prData.state ?? '').toUpperCase() === 'MERGED'
    || (typeof prData.mergedAt === 'string' && prData.mergedAt !== '')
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
function assertPrBaseAndHead(prData, options, expectedHead) {
  const base = prData.baseRefName
  if (typeof base !== 'string' || !base.startsWith(`plan/${options.planKey}-`)) {
    throw new PlanWriteError('pr_base_mismatch', `PR #${options.pr} base 分支 ${String(base)} 不是 plan/${options.planKey}-*`)
  }
  if (prData.headRefOid !== expectedHead) {
    throw new PlanWriteError('pr_head_mismatch', `PR #${options.pr} head ${String(prData.headRefOid)} 与最近提交 ${expectedHead} 不一致`, { expected: expectedHead, actual: prData.headRefOid ?? null })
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
function assertPrDataObject(prData) {
  if (prData === null || typeof prData !== 'object' || Array.isArray(prData)) {
    throw new PlanWriteError('pr_invalid', 'PR 数据无效')
  }
}
function checkOpenPrData(prData, options, expectedHead) {
  assertPrDataObject(prData)
  assertOpenPr(prData, options.pr)
  assertPrBaseAndHead(prData, options, expectedHead)
  const evidence = assertPassingReview(prData, options, expectedHead)
  return { head: expectedHead, evidence }
}
function checkMergedPrData(prData, options, expectedHead, { checkReview, mergedAtMs = null } = {}) {
  assertPrDataObject(prData)
  if (!isMergedPr(prData)) throw new PlanWriteError('pr_not_merged', `PR #${options.pr} 尚未合并`)
  assertPrBaseAndHead(prData, options, expectedHead)
  const mergeCommit = mergeCommitOf(prData)
  if (!isLowerHexSha(mergeCommit)) {
    throw new PlanWriteError('merge_commit_missing', `PR #${options.pr} 已合并但 merge commit 无效`, { mergeCommit: mergeCommit ?? null })
  }
  const evidence = checkReview ? assertPassingReview(prData, options, expectedHead, mergedAtMs) : null
  return { merged: true, mergeCommit, evidence }
}
function readMergeRow(db, taskId) {
  return db.prepare(`
    SELECT task_id, submission_seq, pr, head, merge_commit, merged_at, merged_event_seq
    FROM merges WHERE task_id = ?
  `).get(taskId)
}
function readIntent(db, taskId) {
  return db.prepare(`
    SELECT task_id, intent_id, pr, head, review_marker, review_submitted_at, plan_session, started_at, idempotency_key
    FROM merge_intents WHERE task_id = ?
  `).get(taskId)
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
    ok: true, command: 'merge', key, taskId: row.task_id, pr: row.pr, head: row.head,
    mergeCommit: row.merge_commit, submissionSeq: row.submission_seq, mergedAt: row.merged_at, status: 'done',
  }
}
function requirePassReview(db, taskId, submissionSeq) {
  return db.prepare('SELECT verdict FROM reviews WHERE task_id = ? AND seq = ?').get(taskId, submissionSeq)?.verdict === 'pass'
}
function existingDoneMergeRow(db, options, expectedHead = null) {
  const row = readMergeRow(db, options.taskId)
  if (row === undefined || row.pr !== options.pr) return null
  const submission = latestSubmission(db, options.taskId)
  if (submission === undefined || row.head !== submission.head) return null
  if (expectedHead !== null && row.head !== expectedHead) return null
  return row
}
function mergeStateMismatch(options, row) {
  return new PlanWriteError('merge_state_mismatch', `任务 ${options.taskId} 已 done，但已登记的 PR/head 与本次不同`, { pr: row?.pr ?? null, head: row?.head ?? null, taskId: options.taskId })
}
function taskNotMergeReady(options, status) {
  return new PlanWriteError('task_not_merge_ready', `任务 ${options.taskId} 当前状态 ${status} 不是 merge_ready`, { status })
}
function preflightTask(db, options) {
  const task = readTaskRow(db, options.taskId)
  if (task.status === 'done') {
    const row = existingDoneMergeRow(db, options)
    if (row === null) throw mergeStateMismatch(options, row)
    return { kind: 'result', result: mergeResult(options.planKey, row) }
  }
  if (task.status !== 'merge_ready') throw taskNotMergeReady(options, task.status)
  return { kind: 'ready' }
}
function preflightReview(db, options) {
  const submission = latestSubmission(db, options.taskId)
  if (submission === undefined || !requirePassReview(db, options.taskId, submission.seq)) {
    throw new PlanWriteError('review_not_pass', `任务 ${options.taskId} 最近一次提交没有 pass 评审`, { seq: submission?.seq ?? null })
  }
  return submission
}
function requirePlanMergeLease(db, options) {
  requireHeldLease(db, {
    leaseKey: 'plan', session: options.planSession, generation: options.planGeneration,
    now: nowIso(options.clock), code: 'plan_lease_not_held', message: 'Plan 租约持有者凭据无效或已过期',
  })
}
function assertIntentRequest(intent, options) {
  if (intent.pr !== options.pr) {
    throw new PlanWriteError('merge_in_progress', `任务 ${options.taskId} 的合并意向 PR #${intent.pr} 与本次 PR #${options.pr} 不一致`, {
      taskId: options.taskId, pr: intent.pr, head: intent.head,
    })
  }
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
function mergeInProgressError(options, intent, message) {
  return new PlanWriteError('merge_in_progress', message, {
    taskId: options.taskId, pr: intent?.pr ?? null, head: intent?.head ?? null,
    ...(intent?.intent_id === undefined ? {} : { intentId: intent.intent_id }),
  })
}
function preflightMerge(db, options, request) {
  const replay = replayIdempotentResult(db, {
    command: 'merge', request, idempotencyKey: options.idempotencyKey ?? null,
  })
  if (replay !== null) return { kind: 'result', result: replay }
  assertIdempotencyKeyNotReserved(db, 'merge', request, options.idempotencyKey ?? null)
  const taskRow = readTaskRow(db, options.taskId)
  if (taskRow.status !== 'done') {
    const intent = readIntent(db, options.taskId)
    if (intent !== undefined) {
      assertPlanSnapshotCurrent(db, options.planKey, options.snapshot, options.snapshotFailure ?? null)
      requirePlanMergeLease(db, options)
      assertIntentRequest(intent, options)
      return { kind: 'intent', intent }
    }
  }
  assertPlanSnapshotCurrent(db, options.planKey, options.snapshot, options.snapshotFailure ?? null)
  requirePlanMergeLease(db, options)
  const taskState = preflightTask(db, options)
  if (taskState.kind === 'result') return taskState
  assertNoOpenGates(db, options.taskId)
  return { kind: 'ready', head: preflightReview(db, options).head }
}
function requireRegistrationSubmission(db, options, head) {
  const submission = latestSubmission(db, options.taskId)
  if (submission === undefined || submission.head !== head) {
    throw new PlanWriteError('pr_head_mismatch', `任务 ${options.taskId} 最新提交与合并 head 不一致`, { expected: head, actual: submission?.head ?? null })
  }
  if (!requirePassReview(db, options.taskId, submission.seq)) {
    throw new PlanWriteError('review_not_pass', `任务 ${options.taskId} 最近一次提交没有 pass 评审`, { seq: submission.seq })
  }
  return submission
}
function requireActiveAssignment(db, options, status) {
  const active = latestActiveAssignment(db, options.taskId)
  if (active === undefined) throw new PlanWriteError('invalid_transition', `任务 ${options.taskId} 没有进行中的指派`, { status })
  return active
}
function matchedIntentRow(db, options, info) {
  const expected = info.intent
  if (expected === undefined) return null
  const current = readIntent(db, options.taskId)
  if (current === undefined || current.intent_id !== expected.intent_id) return null
  if (storedReviewMarker(current.review_marker, info.head) === null) {
    throw new PlanWriteError('merge_intent_invalid', `任务 ${options.taskId} 的合并意向评审证据无效`, { taskId: options.taskId })
  }
  return current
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
  db.prepare(`
    INSERT INTO merges (task_id, submission_seq, pr, head, merge_commit, merged_at, merged_event_seq)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(options.taskId, submission.seq, options.pr, info.head, info.mergeCommit, now, mergedEvent.seq)
  return mergeResult(options.planKey, {
    task_id: options.taskId, submission_seq: submission.seq, pr: options.pr, head: info.head,
    merge_commit: info.mergeCommit, merged_at: now, merged_event_seq: mergedEvent.seq,
  })
}
function registerMerge(dbPath, options, request, info) {
  return withWriteStore(dbPath, (db) => runWriteCommand(
    db,
    { command: 'merge', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null, lease: planLeaseOption(options.planSession, options.planGeneration) },
    (now) => {
      ensureTaskTarget(db, options.planKey, options.taskId)
      const existingTask = readTaskRow(db, options.taskId)
      if (existingTask.status === 'done') {
        const row = existingDoneMergeRow(db, options, info.head)
        if (row === null) throw mergeStateMismatch(options, row)
        db.prepare('DELETE FROM merge_intents WHERE task_id = ?').run(options.taskId)
        return mergeResult(options.planKey, row)
      }
      const task = ensurePlanTaskWrite(db, options, now)
      if (task.status !== 'merge_ready') throw taskNotMergeReady(options, task.status)
      const submission = requireRegistrationSubmission(db, options, info.head)
      const active = requireActiveAssignment(db, options, task.status)
      const matchedIntent = info.fromIntent ? matchedIntentRow(db, options, info) : null
      if (matchedIntent === null) {
        assertNoOpenGates(db, options.taskId)
        if (info.fromIntent) assertPassingReview({ reviews: info.reviews }, options, info.head, info.mergedAtMs)
      }
      const result = persistMerge(db, options, info, submission, active, now)
      db.prepare('DELETE FROM merge_intents WHERE task_id = ?').run(options.taskId)
      return result
    },
  ))
}
function persistMergeReplay(dbPath, options, request, fallback) {
  return withWriteStore(dbPath, (db) => runWriteCommand(
    db,
    { command: 'merge', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null, lease: planLeaseOption(options.planSession, options.planGeneration) },
    (now) => {
      const task = ensurePlanTaskWrite(db, options, now)
      if (task.status !== 'done') throw taskNotMergeReady(options, task.status)
      const row = existingDoneMergeRow(db, options, fallback.head)
      if (row === null) throw mergeStateMismatch(options, row)
      db.prepare('DELETE FROM merge_intents WHERE task_id = ?').run(options.taskId)
      return mergeResult(options.planKey, row)
    },
  ))
}
function mergeArgsFor(pr, head) { return ['pr', 'merge', String(pr), '--merge', '--match-head-commit', head] }
function prField(prData, key) { return prData?.[key] ?? null }
function prFailureDetails(prData, expectedHead) {
  const actualHead = typeof prData?.headRefOid === 'string' ? prData.headRefOid : null
  return {
    expectedHead, actualHead, headChanged: actualHead !== expectedHead,
    state: prField(prData, 'state'), isDraft: prField(prData, 'isDraft'),
    mergeStateStatus: prField(prData, 'mergeStateStatus'), baseRefName: prField(prData, 'baseRefName'),
  }
}
function leaseHeldElsewhere(db, options) {
  try {
    requirePlanMergeLease(db, options)
    return true
  } catch (error) {
    if (error instanceof PlanWriteError) return false
    throw error
  }
}
function deleteMatchingIntent(dbPath, options, intent) {
  if (intent === undefined) return false
  return withWriteStore(dbPath, (db) => runWriteTransaction(db, () => {
    if (!leaseHeldElsewhere(db, options)) return false
    const current = readIntent(db, options.taskId)
    if (current === undefined || current.intent_id !== intent.intent_id) return false
    db.prepare('DELETE FROM merge_intents WHERE task_id = ? AND intent_id = ?').run(options.taskId, intent.intent_id)
    return true
  }))
}
function intentPreservingError(error) {
  if (error instanceof PlanSnapshotError) return true
  if (!(error instanceof PlanWriteError)) return false
  if (String(error.code).startsWith('snapshot_')) return true
  return ['plan_key_mismatch', 'plan_lease_not_held', 'clock_regressed', 'merge_in_progress', 'merge_intent_invalid'].includes(error.code)
}
function assertIntentKeyAvailable(db, options) {
  const key = options.idempotencyKey ?? null
  if (key === null) return null
  const logged = db.prepare('SELECT command FROM command_log WHERE idempotency_key = ?').get(key)
  if (logged !== undefined) {
    throw new PlanWriteError('idempotency_conflict', `幂等键 ${key} 已被其他请求使用`, { idempotencyKey: key })
  }
  const reserved = db.prepare('SELECT task_id, pr, plan_session FROM merge_intents WHERE idempotency_key = ?').get(key)
  if (reserved !== undefined && !isMergeIntentRequestOwner('merge', options, reserved)) {
    throw new PlanWriteError('idempotency_conflict', `幂等键 ${key} 正被任务 ${reserved.task_id} 的合并意向占用`, {
      idempotencyKey: key, taskId: reserved.task_id,
    })
  }
  return key
}
function assertIntentTakeover(options, sawIntent, current, head, now) {
  if (sawIntent === null) {
    if (current !== undefined) throw mergeInProgressError(options, current, `任务 ${options.taskId} 已有进行中的合并意向`)
    return
  }
  if (current === undefined || current.intent_id !== sawIntent.intent_id) {
    throw mergeInProgressError(options, current ?? sawIntent, `任务 ${options.taskId} 的合并意向已被其他调用替换`)
  }
  if (!intentExpiredAt(now, current)) rejectActiveIntent(options, current, now)
  if (current.pr !== options.pr || current.head !== head) {
    throw mergeInProgressError(options, current, `任务 ${options.taskId} 的合并意向 PR/head 与本次不同`)
  }
}
function writeIntent(dbPath, options, sawIntent, head, evidence) {
  return withWriteStore(dbPath, (db) => runWriteCommand(
    db,
    {
      command: 'merge.intent',
      request: { command: 'merge.intent', key: options.planKey, taskId: options.taskId, pr: options.pr, head },
      clock: options.clock,
      lease: { ...planLeaseOption(options.planSession, options.planGeneration), autoRenew: false },
    },
    (now) => {
      const task = ensurePlanTaskWrite(db, options, now)
      if (task.status !== 'merge_ready') throw taskNotMergeReady(options, task.status)
      const idempotencyKey = assertIntentKeyAvailable(db, options)
      const current = readIntent(db, options.taskId)
      assertIntentTakeover(options, sawIntent ?? null, current, head, now)
      assertNoOpenGates(db, options.taskId)
      requireRegistrationSubmission(db, options, head)
      const marker = canonicalJson(evidence.marker)
      const intentId = intentIdOf(options)
      if (current === undefined) {
        db.prepare(`
          INSERT INTO merge_intents (task_id, intent_id, pr, head, review_marker, review_submitted_at, plan_session, started_at, idempotency_key)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(options.taskId, intentId, options.pr, head, marker, evidence.submittedAt, options.planSession, now, idempotencyKey)
      } else {
        const updated = db.prepare(`
          UPDATE merge_intents
          SET intent_id = ?, review_marker = ?, review_submitted_at = ?, plan_session = ?, started_at = ?, idempotency_key = ?
          WHERE task_id = ? AND intent_id = ?
        `).run(
          intentId, marker, evidence.submittedAt, options.planSession, now, idempotencyKey,
          options.taskId, current.intent_id,
        )
        if (updated.changes !== 1) {
          throw mergeInProgressError(options, current, `任务 ${options.taskId} 的合并意向已被替换`)
        }
      }
      return readIntent(db, options.taskId)
    },
  ))
}
function mergedFailureCode(merged) { return merged.ok ? 'gh_failed' : merged.code }
function rereadFailure(options, merged, reread) {
  const message = merged.ok
    ? `合并后读取 PR #${options.pr} 失败: ${reread.message}`
    : `合并 PR #${options.pr} 失败: ${merged.message}`
  return externalError(mergedFailureCode(merged), message)
}
function rereadReviewInfo(prData) {
  return {
    reviews: prData.reviews,
    mergedAtMs: typeof prData.mergedAt === 'string' ? Date.parse(prData.mergedAt) : Number.NaN,
  }
}
function registerRereadMerged(dbPath, options, request, head, intent, merged, prData) {
  try {
    const checked = checkMergedPrData(prData, options, head, { checkReview: false })
    return registerMerge(dbPath, options, request, {
      head, mergeCommit: checked.mergeCommit, fromIntent: true, intent, ...rereadReviewInfo(prData),
    })
  } catch (error) {
    if (merged.ok) throw error
    throw externalError(merged.code, `合并 PR #${options.pr} 失败: ${merged.message}`, {
      ...prFailureDetails(prData, head), checkCode: error.code ?? null, checkMessage: error.message,
    })
  }
}
function cleanupFailureDetails(details, error) {
  return {
    ...details,
    cleanupError: {
      message: error instanceof Error ? error.message : String(error),
      code: typeof error?.code === 'string' ? error.code : null,
    },
  }
}
function rejectUnmergedReread(dbPath, options, head, intent, merged, prData) {
  const state = typeof prData.state === 'string' && prData.state !== '' ? prData.state : null
  if (state === null) throw externalError(mergedFailureCode(merged), `合并后读取 PR #${options.pr} 状态失败`)
  let details = prFailureDetails(prData, head)
  if (!merged.ok && state.toUpperCase() === 'OPEN') {
    try {
      deleteMatchingIntent(dbPath, options, intent)
    } catch (cleanupError) {
      details = cleanupFailureDetails(details, cleanupError)
    }
  }
  if (merged.ok) throw externalError('merge_not_confirmed', `PR #${options.pr} 合并命令成功但未处于已合并状态`, details)
  throw externalError(merged.code, `合并 PR #${options.pr} 失败: ${merged.message}`, details)
}
function afterMergeReread(dbPath, options, request, head, intent, merged, reread) {
  if (!reread.ok) throw rereadFailure(options, merged, reread)
  const prData = reread.data
  if (prData === null || typeof prData !== 'object' || Array.isArray(prData)) {
    throw externalError(mergedFailureCode(merged), `合并后读取 PR #${options.pr} 返回无效数据`)
  }
  if (isMergedPr(prData)) return registerRereadMerged(dbPath, options, request, head, intent, merged, prData)
  return rejectUnmergedReread(dbPath, options, head, intent, merged, prData)
}
function runMergeAndReread(dbPath, options, request, head, intent) {
  const merged = invokeGh(options.gh, mergeArgsFor(options.pr, head))
  const reread = tryReadPr(options.gh, options.pr)
  return afterMergeReread(dbPath, options, request, head, intent, merged, reread)
}
function outcomeMismatchDetails(options, intent, prData) {
  return {
    taskId: options.taskId, pr: options.pr,
    state: typeof prData.state === 'string' ? prData.state : null,
    intentHead: intent.head,
    actualHead: typeof prData.headRefOid === 'string' ? prData.headRefOid : null,
    base: typeof prData.baseRefName === 'string' ? prData.baseRefName : null,
    mergeCommit: mergeCommitOf(prData),
  }
}
function isOutcomeMismatch(prData, options, intent) {
  if (isMergedPr(prData)) {
    const base = prData.baseRefName
    const baseMatches = typeof base === 'string' && base.startsWith(`plan/${options.planKey}-`)
    return !baseMatches || prData.headRefOid !== intent.head
  }
  return String(prData.state ?? '').toUpperCase() === 'CLOSED'
}
function rejectOutcomeMismatch(dbPath, options, intent, prData, active) {
  if (active) rejectActiveIntent(options, intent)
  deleteMatchingIntent(dbPath, options, intent)
  throw externalError(
    'merge_outcome_mismatch',
    `PR #${options.pr} 的远端结果与合并意向不符`,
    outcomeMismatchDetails(options, intent, prData),
  )
}
function resumeMergeWithIntent(dbPath, options, request, intent) {
  const read = tryReadPr(options.gh, options.pr)
  if (!read.ok) throw externalError(read.code, `读取 PR #${options.pr} 失败: ${read.message}`)
  const prData = read.data
  assertPrDataObject(prData)
  const active = !intentExpiredAt(nowIso(options.clock), intent)
  if (isOutcomeMismatch(prData, options, intent)) rejectOutcomeMismatch(dbPath, options, intent, prData, active)
  if (isMergedPr(prData)) {
    const checked = checkMergedPrData(prData, options, intent.head, { checkReview: false })
    return registerMerge(dbPath, options, request, {
      head: intent.head, mergeCommit: checked.mergeCommit, fromIntent: true, intent, ...rereadReviewInfo(prData),
    })
  }
  if (active) rejectActiveIntent(options, intent)
  let head
  let updated
  try {
    head = withWriteStore(dbPath, (db) => {
      assertPlanSnapshotCurrent(db, options.planKey, options.snapshot, options.snapshotFailure ?? null)
      requirePlanMergeLease(db, options)
      const task = readTaskRow(db, options.taskId)
      if (task.status !== 'merge_ready') throw taskNotMergeReady(options, task.status)
      assertNoOpenGates(db, options.taskId)
      return preflightReview(db, options).head
    })
    const evidence = checkOpenPrData(prData, options, head).evidence
    updated = writeIntent(dbPath, options, intent, head, evidence)
  } catch (error) {
    if (intentPreservingError(error)) throw error
    if (!(error instanceof PlanWriteError)) throw error
    deleteMatchingIntent(dbPath, options, intent)
    throw error
  }
  return runMergeAndReread(dbPath, options, request, head, updated)
}
/** Merge a merge_ready Task's PR, verify it through gh, then register done. */
export function mergeTask(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  requireSessionText(options.planSession, 'options.planSession', 'plan session')
  requireGeneration(options.planGeneration)
  if (!Number.isSafeInteger(options.pr) || options.pr < 1) throw new PlanWriteError('invalid_request', '--pr 必须是正整数')
  if (typeof options.gh !== 'function') throw new PlanWriteError('invalid_request', 'merge 需要 gh 执行函数')
  requireOptionalIdempotencyKey(options.idempotencyKey)
  requireExistingStore(dbPath)
  const request = {
    command: 'merge', key: options.planKey, taskId: options.taskId, pr: options.pr,
    planSession: options.planSession, planGeneration: options.planGeneration,
  }
  const pre = withWriteStore(dbPath, (db) => preflightMerge(db, options, request))
  if (pre.kind === 'result') {
    if (options.idempotencyKey) return persistMergeReplay(dbPath, options, request, pre.result)
    return pre.result
  }
  if (pre.kind === 'intent') return resumeMergeWithIntent(dbPath, options, request, pre.intent)
  const initial = readPr(options.gh, options.pr)
  if (isMergedPr(initial)) {
    const mergedAtMs = typeof initial.mergedAt === 'string' ? Date.parse(initial.mergedAt) : Number.NaN
    const checked = checkMergedPrData(initial, options, pre.head, { checkReview: true, mergedAtMs })
    return registerMerge(dbPath, options, request, {
      head: pre.head, mergeCommit: checked.mergeCommit, fromIntent: false, reviews: initial.reviews, mergedAtMs,
    })
  }
  const open = checkOpenPrData(initial, options, pre.head)
  const intent = writeIntent(dbPath, options, null, pre.head, open.evidence)
  return runMergeAndReread(dbPath, options, request, pre.head, intent)
}
function isPrObject(prData) { return prData !== null && typeof prData === 'object' && !Array.isArray(prData) }
function expectedMergePr(prData, options, intent) {
  const base = prData.baseRefName
  return isMergedPr(prData) && prData.headRefOid === intent.head && typeof base === 'string' && base.startsWith(`plan/${options.planKey}-`)
}
function inspectPrForAbandon(options, intent) {
  const read = tryReadPr(options.gh, intent.pr)
  if (!read.ok || !isPrObject(read.data)) return 'unknown'
  if (expectedMergePr(read.data, options, intent)) throw new PlanWriteError('merge_already_merged', `PR #${intent.pr} 已按意向合并，请重跑 merge 完成登记`, { taskId: options.taskId, pr: intent.pr, head: intent.head, mergeCommit: mergeCommitOf(read.data) })
  return typeof read.data.state === 'string' && read.data.state !== '' ? read.data.state : 'unknown'
}
/** Delete an expired merge intent with a reason; never calls gh pr merge. */
export function abandonMerge(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  const reason = requireWriteText(options.reason, 'options.reason', 'reason')
  requirePlanLeaseCredentials(options, dbPath)
  if (typeof options.gh !== 'function') throw new PlanWriteError('invalid_request', 'merge abandon 需要 gh 执行函数')
  const request = {
    command: 'merge.abandon', key: options.planKey, taskId: options.taskId, reason,
    planSession: options.planSession, planGeneration: options.planGeneration,
  }
  const idempotencyKey = options.idempotencyKey ?? null
  const pre = withWriteStore(dbPath, (db) => {
    const replay = replayIdempotentResult(db, { command: 'merge.abandon', request, idempotencyKey })
    if (replay !== null) return { kind: 'result', result: replay }
    assertIdempotencyKeyNotReserved(db, 'merge.abandon', request, idempotencyKey)
    assertPlanSnapshotCurrent(db, options.planKey, options.snapshot, options.snapshotFailure ?? null)
    requirePlanMergeLease(db, options)
    const intent = readIntent(db, options.taskId)
    if (intent === undefined) {
      throw new PlanWriteError('merge_intent_not_found', `任务 ${options.taskId} 没有合并意向`, { taskId: options.taskId })
    }
    if (!intentExpiredAt(nowIso(options.clock), intent)) rejectActiveIntent(options, intent)
    return { kind: 'intent', intent }
  })
  if (pre.kind === 'result') return pre.result
  const prState = inspectPrForAbandon(options, pre.intent)
  return withWriteStore(dbPath, (db) => runWriteCommand(
    db,
    {
      command: 'merge.abandon', request, clock: options.clock, idempotencyKey,
      lease: planLeaseOption(options.planSession, options.planGeneration),
    },
    (now) => {
      const current = readIntent(db, options.taskId)
      if (current === undefined) {
        throw new PlanWriteError('merge_intent_not_found', `任务 ${options.taskId} 没有合并意向`, { taskId: options.taskId })
      }
      if (current.intent_id !== pre.intent.intent_id) {
        throw mergeInProgressError(options, current, `任务 ${options.taskId} 的合并意向已被其他调用替换`)
      }
      if (!intentExpiredAt(now, current)) rejectActiveIntent(options, current, now)
      db.prepare('DELETE FROM merge_intents WHERE task_id = ? AND intent_id = ?').run(options.taskId, current.intent_id)
      return {
        ok: true, command: 'merge.abandon', key: options.planKey, taskId: options.taskId,
        reason, intent: intentView(current), prState,
      }
    },
  ))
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
