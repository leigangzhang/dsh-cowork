/**
 * Merge registration and reopen commands. Merge check and PR verification run
 * without a database write lock and call the injectable gh executor with an
 * argument array; only the final registration transaction writes events,
 * leases, merges rows and downstream ready transitions.
 */
import './loader.mjs'
import { parseReviewMarker } from '../../scripts/ci/review-verdict.mjs'
import { isLowerHexSha } from './format.mjs'
import { nowIso } from './lease.mjs'
import { ACTOR, appendReadyEventsInTransaction, statusEvent } from './ready.mjs'
import { appendEventsInTransaction } from './store.mjs'
import {
  ensurePlanTaskWrite, latestSubmission, planLeaseOption, projectIdOf, readTaskRow, requireGeneration,
} from './workflow.mjs'
import {
  assertNoOpenGates, assertPlanSnapshotCurrent, ensureTaskTarget, latestActiveAssignment, PlanWriteError,
  readLeaseRow, replayIdempotentResult, requireHeldLease, requireOptionalIdempotencyKey, requireSessionText,
  requireWriteText, runWriteCommand, withWriteStore,
} from './write.mjs'
const PR_VIEW_FIELDS = 'state,isDraft,mergeStateStatus,baseRefName,headRefOid,mergedAt,mergeCommit,reviews'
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
function latestMarkedReview(reviews, headSha) {
  if (!Array.isArray(reviews)) return null
  const entries = []
  reviews.forEach((review, index) => {
    if (review === null || typeof review !== 'object') return
    const commitId = reviewCommitId(review)
    if (commitId !== headSha) return
    try {
      const marker = parseReviewMarker({ state: review.state, commitId, body: review.body ?? '', headSha })
      const at = typeof review.submittedAt === 'string' ? Date.parse(review.submittedAt) : 0
      entries.push({ marker, at: Number.isNaN(at) ? 0 : at, index })
    } catch {
      // A review without a valid marker is not a verdict for this head.
    }
  })
  if (entries.length === 0) return null
  entries.sort((left, right) => left.at - right.at || left.index - right.index)
  return entries.at(-1).marker
}
function mergeCommitOf(prData) { return typeof prData.mergeCommit === 'string' ? prData.mergeCommit : prData.mergeCommit?.oid ?? null }
function isMergedPr(prData) { return String(prData.state ?? '').toUpperCase() === 'MERGED' || typeof prData.mergedAt === 'string' && prData.mergedAt !== '' }
function assertOpenPr(prData, pr) {
  if (String(prData.state ?? '').toUpperCase() !== 'OPEN') throw new PlanWriteError('pr_not_open', `PR #${pr} 未处于 open 状态`, { state: prData.state ?? null })
  if (prData.isDraft === true) throw new PlanWriteError('pr_draft', `PR #${pr} 仍是 draft`)
  if (prData.mergeStateStatus !== 'CLEAN') throw new PlanWriteError('pr_not_clean', `PR #${pr} mergeStateStatus 为 ${String(prData.mergeStateStatus ?? 'null')}，需要 CLEAN`)
}
function assertPrBaseAndHead(prData, options, expectedHead) {
  const base = prData.baseRefName
  if (typeof base !== 'string' || !base.startsWith(`plan/${options.planKey}-`)) throw new PlanWriteError('pr_base_mismatch', `PR #${options.pr} base 分支 ${String(base)} 不是 plan/${options.planKey}-*`)
  if (prData.headRefOid !== expectedHead) throw new PlanWriteError('pr_head_mismatch', `PR #${options.pr} head ${String(prData.headRefOid)} 与最近提交 ${expectedHead} 不一致`, { expected: expectedHead, actual: prData.headRefOid ?? null })
}
function assertPassingReview(prData, options, expectedHead) {
  const marker = latestMarkedReview(prData.reviews, expectedHead)
  if (marker === null) throw new PlanWriteError('pr_review_missing', `PR #${options.pr} 在 head ${expectedHead} 上没有带 review-verdict marker 的评审`)
  if (marker.verdict !== 'pass') throw new PlanWriteError('pr_review_not_pass', `PR #${options.pr} 最新评审结论是 ${marker.verdict}`, { verdict: marker.verdict })
}
function checkPrData(prData, options, expectedHead, requireOpen) {
  if (prData === null || typeof prData !== 'object') throw new PlanWriteError('pr_invalid', 'PR 数据无效')
  const merged = isMergedPr(prData)
  if (!merged && requireOpen) assertOpenPr(prData, options.pr)
  assertPrBaseAndHead(prData, options, expectedHead)
  assertPassingReview(prData, options, expectedHead)
  const mergeCommit = mergeCommitOf(prData)
  if (merged && !isLowerHexSha(mergeCommit)) {
    throw new PlanWriteError('merge_commit_missing', `PR #${options.pr} 已合并但 merge commit 无效`, { mergeCommit: mergeCommit ?? null })
  }
  return { merged, mergeCommit }
}
function readMergeRow(db, taskId) {
  return db.prepare(`
    SELECT task_id, submission_seq, pr, head, merge_commit, merged_at, merged_event_seq
    FROM merges WHERE task_id = ?
  `).get(taskId)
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
function preflightMerge(db, options, request) {
  const replay = replayIdempotentResult(db, {
    command: 'merge', request, idempotencyKey: options.idempotencyKey ?? null,
  })
  if (replay !== null) return { kind: 'result', result: replay }
  assertPlanSnapshotCurrent(db, options.planKey, options.snapshot, options.snapshotFailure ?? null)
  requireHeldLease(db, {
    leaseKey: 'plan', session: options.planSession, generation: options.planGeneration,
    now: nowIso(options.clock), code: 'plan_lease_not_held', message: 'Plan 租约持有者凭据无效或已过期',
  })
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
        return mergeResult(options.planKey, row)
      }
      const task = ensurePlanTaskWrite(db, options, now)
      if (task.status !== 'merge_ready') throw taskNotMergeReady(options, task.status)
      assertNoOpenGates(db, options.taskId)
      const submission = requireRegistrationSubmission(db, options, info.head)
      const active = requireActiveAssignment(db, options, task.status)
      return persistMerge(db, options, info, submission, active, now)
    },
  ))
}
function mergeArgsFor(pr, head) { return ['pr', 'merge', String(pr), '--merge', '--match-head-commit', head] }
function assertPlanLeaseOutside(dbPath, options) {
  withWriteStore(dbPath, (db) => requireHeldLease(db, {
    leaseKey: 'plan', session: options.planSession, generation: options.planGeneration,
    now: nowIso(options.clock), code: 'plan_lease_not_held', message: 'Plan 租约持有者凭据无效或已过期',
  }))
}
function rereadMerged(reread, merged, options, head) {
  if (!reread.ok) {
    const code = merged.ok ? 'gh_failed' : merged.code
    const message = merged.ok ? `合并后读取 PR #${options.pr} 失败: ${reread.message}` : `合并 PR #${options.pr} 失败: ${merged.message}`
    throw externalError(code, message)
  }
  const after = checkPrData(reread.data, options, head, false)
  if (after.merged) return after
  if (merged.ok) throw externalError('merge_not_confirmed', `PR #${options.pr} 合并命令成功但未处于已合并状态`)
  throw externalError(merged.code, `合并 PR #${options.pr} 失败: ${merged.message}`)
}
function performGhMerge(dbPath, options, head) {
  assertPlanLeaseOutside(dbPath, options)
  const merged = invokeGh(options.gh, mergeArgsFor(options.pr, head))
  return rereadMerged(tryReadPr(options.gh, options.pr), merged, options, head)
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
  const request = {
    command: 'merge', key: options.planKey, taskId: options.taskId, pr: options.pr,
    planSession: options.planSession, planGeneration: options.planGeneration,
  }
  const pre = withWriteStore(dbPath, (db) => preflightMerge(db, options, request))
  if (pre.kind === 'result') return pre.result
  const checked = checkPrData(readPr(options.gh, options.pr), options, pre.head, true)
  const info = checked.merged ? checked : performGhMerge(dbPath, options, pre.head)
  return registerMerge(dbPath, options, request, { head: pre.head, mergeCommit: info.mergeCommit })
}
/** Reopen an in_review or merge_ready Task to running through blocked. */
export function reopenTask(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  const reason = requireWriteText(options.reason, 'options.reason', 'reason')
  requireSessionText(options.planSession, 'options.planSession', 'plan session')
  requireGeneration(options.planGeneration)
  requireOptionalIdempotencyKey(options.idempotencyKey)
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
