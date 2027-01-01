/**
 * Workflow write commands (`dispatch`, `done`, `review`).
 *
 * Each command runs inside the shared `runWriteCommand` transaction: the clock
 * is read once under the write lock, idempotency is checked before leases,
 * lease fencing and Plan-scope snapshot checks guard the write, events/state
 * are updated through the store, submission/review rows are appended, and the
 * shared pre-commit row checks read back the written lease, command log, and
 * workflow tables. Task-scope commands never inspect the snapshot.
 */
import './loader.mjs'
import { DEFAULT_RUN_PARAMS, SIZE_ESTIMATE_MINUTES } from '../../src/protocol/index.ts'
import { isLowerHexSha } from './format.mjs'
import { matchTargetTask, parseBranch } from './check.mjs'
import { defaultTtlMinutes, isHttpsUrl, isLeaseExpired } from './lease.mjs'
import { ACTOR, statusEvent, unfinishedDependencies } from './ready.mjs'
import { appendEventsInTransaction } from './store.mjs'
import { convertScopePath } from './snapshot.mjs'
import {
  assertNoOpenGates, ensurePlanTarget, ensureTaskTarget, latestActiveAssignment, leaseInsert, leaseTakeover, leaseTtlOf,
  PlanWriteError, readLeaseRow, requireExistingStore, requireOptionalIdempotencyKey, requireSessionText,
  requireWriteText, runWriteCommand, takeoverExpiry, withWriteStore, writeResult,
} from './write.mjs'
const TASK_LEASE_PREFIX = 'task:'
const SHA_FIELDS = ['head', 'base']
export function requireGeneration(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new PlanWriteError('invalid_request', 'options.generation: generation must be a positive integer')
  }
  return value
}
export function planLeaseOption(planSession, planGeneration) {
  return {
    leaseKey: 'plan', session: planSession, generation: planGeneration,
    ttlMinutes: defaultTtlMinutes('plan'), explicitTtl: false, code: 'plan_lease_not_held',
  }
}
export function requirePlanLeaseCredentials(options, dbPath) {
  requireSessionText(options.planSession, 'options.planSession', 'plan session')
  requireGeneration(options.planGeneration)
  requireOptionalIdempotencyKey(options.idempotencyKey)
  requireExistingStore(dbPath)
}
export function readTaskRow(db, taskId) {
  const row = db.prepare(`
    SELECT task_id, plan_id, title, status, attempts, document_id FROM task_state WHERE task_id = ?
  `).get(taskId)
  if (row === undefined) throw new PlanWriteError('task_not_found', `task_state 中没有任务 ${taskId}`)
  return row
}
export function projectIdOf(db) {
  const row = db.prepare('SELECT project_id FROM plan_state ORDER BY plan_id LIMIT 1').get()
  if (row === undefined) throw new PlanWriteError('task_not_found', '运行数据库没有计划状态')
  return row.project_id
}
export function snapshotTaskOf(snapshot, taskId) {
  const task = snapshot?.tasks?.find((entry) => entry.key === taskId)
  if (task === undefined) throw new PlanWriteError('task_not_found', `快照中没有任务 ${taskId}`)
  return task
}
export function latestSubmission(db, taskId) {
  return db.prepare(`
    SELECT seq, assignment_id, head, base, session_id FROM submissions WHERE task_id = ?
    ORDER BY seq DESC LIMIT 1
  `).get(taskId)
}
export function ensurePlanTaskWrite(db, options, now) {
  ensurePlanTarget(db, options.planKey, options.snapshot, options.snapshotFailure ?? null, now)
  ensureTaskTarget(db, options.planKey, options.taskId)
  return readTaskRow(db, options.taskId)
}
function requireSha(value, label) {
  if (!isLowerHexSha(value)) throw new PlanWriteError('invalid_sha', `${label} 必须是 40 位小写 hex`)
  return value
}
function assertDispatchPreconditions(db, snapshotTask) {
  const unfinished = unfinishedDependencies(db, snapshotTask)
  if (unfinished.length > 0) {
    const names = unfinished.map((entry) => `${entry.taskId}(${entry.status})`).join(', ')
    throw new PlanWriteError('dependencies_unfinished', `依赖尚未完成: ${names}`, { unfinished })
  }
  if (snapshotTask.sensitivity === 'high' && snapshotTask.approval?.decision !== 'approved') {
    throw new PlanWriteError('approval_required', `高敏感任务 ${snapshotTask.key} 需要批准的 approval`)
  }
  assertNoOpenGates(db, snapshotTask.key)
}
function dispatchMode(task) {
  if (task.status === 'pending' || task.status === 'ready') return 'fresh'
  if (task.status === 'dispatched' || task.status === 'running') return 'requeue'
  throw new PlanWriteError('invalid_transition', `任务 ${task.task_id} 当前状态 ${task.status} 不能派发`, { status: task.status })
}
function assertTaskLeaseInactive(db, taskId, now) {
  const leaseKey = `${TASK_LEASE_PREFIX}${taskId}`
  const existing = readLeaseRow(db, leaseKey)
  if (existing === undefined || existing.released_at !== null || isLeaseExpired(existing, now)) return existing
  throw new PlanWriteError(
    'task_lease_active',
    `任务 ${taskId} 的租约仍有效，不能重新派发`,
    { leaseKey, holderSession: existing.holder_session, expiresAt: existing.expires_at, generation: existing.generation },
  )
}
function grantTaskLease(db, existing, { taskId, session, ttlMinutes, explicitTtl, now }) {
  const leaseKey = `${TASK_LEASE_PREFIX}${taskId}`
  const expiresAt = takeoverExpiry(existing, session, explicitTtl, now, ttlMinutes)
  if (existing === undefined) return leaseInsert(db, leaseKey, session, now, expiresAt)
  return leaseTakeover(db, leaseKey, session, existing.generation + 1, now, expiresAt)
}
function assignmentDeadlines() {
  return {
    ...DEFAULT_RUN_PARAMS.deadlines,
    startToDoneMinutes: SIZE_ESTIMATE_MINUTES.S * 2,
  }
}
function reservedAssignment({ assignmentId, taskId, snapshotTask, leaseUntil, now, task }) {
  return {
    assignmentId,
    taskId,
    topicId: taskId,
    sessionId: null,
    documentId: task.document_id,
    state: 'reserved',
    lockedPaths: snapshotTask.scope.map(convertScopePath),
    reservedAt: now,
    dispatchedAt: null,
    startedAt: null,
    leaseUntil,
    deadlines: assignmentDeadlines(),
    lastProgressAt: null,
    stalls: 0,
    resets: 0,
    tokensAtStart: null,
    tokensAtEnd: null,
    releasedAt: null,
  }
}
function requeueEvents(db, task, projectId, now) {
  const events = []
  const active = latestActiveAssignment(db, task.task_id)
  if (active !== undefined) {
    events.push({
      at: now, projectId, type: 'assignment.released', actor: ACTOR,
      payload: { assignmentId: active.assignment_id, reason: 'requeued' },
    })
  }
  events.push(statusEvent(now, projectId, task.task_id, task.status, 'suspect', 'lease_expired'))
  events.push(statusEvent(now, projectId, task.task_id, 'suspect', 'ready', 'requeued'))
  return events
}
function isTaskBranch(branch, planKey) {
  const parsed = parseBranch(branch)
  // parseBranch 已限制字符和路径层级，Git 还禁止连续点、尾点和 .lock 后缀。
  return parsed?.kind === 'task' && parsed.key === planKey &&
    !branch.includes('..') && !branch.endsWith('.') && !branch.endsWith('.lock')
}
function assertDispatchBranch({ branch, planKey, taskId, snapshot }) {
  if (branch === undefined) return
  if (!isTaskBranch(branch, planKey)) {
    throw new PlanWriteError('invalid_branch', '--branch 必须是当前 Plan 的合法 Task 分支')
  }
  const { matches } = matchTargetTask(snapshot.tasks, planKey, branch)
  if (matches.length !== 1 || matches[0].key !== taskId) {
    throw new PlanWriteError('invalid_branch', '--branch 必须唯一匹配 --task 指定的任务')
  }
}
function dispatchEvents({ db, task, snapshotTask, session, branch, assignmentId, leaseUntil, now }) {
  const projectId = projectIdOf(db)
  const events = []
  if (task.status === 'pending') {
    events.push(statusEvent(now, projectId, task.task_id, 'pending', 'ready', 'deps_met'))
  }
  if (task.status === 'dispatched' || task.status === 'running') {
    events.push(...requeueEvents(db, task, projectId, now))
  }
  events.push(statusEvent(now, projectId, task.task_id, 'ready', 'reserved', 'scheduled'))
  const assignment = reservedAssignment({ assignmentId, taskId: task.task_id, snapshotTask, leaseUntil, now, task })
  events.push({ at: now, projectId, type: 'assignment.reserved', actor: ACTOR, payload: { assignment } })
  events.push(statusEvent(now, projectId, task.task_id, 'reserved', 'dispatched', 'delivered'))
  events.push({
    at: now, projectId, type: 'assignment.dispatched', actor: ACTOR,
    payload: {
      assignmentId, topicId: task.task_id, sessionId: session, route: 'create', sessionTokens: null,
      ...(branch === undefined ? {} : { branch }),
    },
  })
  return events
}
/** Dispatch a Task to an execution session and grant its Task lease (Plan holder only). */
export function dispatchTask(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  requireSessionText(options.session, 'options.session', 'session')
  requireSessionText(options.planSession, 'options.planSession', 'plan session')
  requireGeneration(options.planGeneration)
  requireOptionalIdempotencyKey(options.idempotencyKey)
  const ttlMinutes = leaseTtlOf({ scope: 'task' }, options.ttlMinutes)
  const explicitTtl = options.ttlMinutes !== null && options.ttlMinutes !== undefined
  return withWriteStore(dbPath, (db) => {
    const request = {
      command: 'dispatch', key: options.planKey, taskId: options.taskId, session: options.session,
      ...(options.branch === undefined ? {} : { branch: options.branch }),
      planSession: options.planSession, planGeneration: options.planGeneration, ttlMinutes: options.ttlMinutes ?? null,
    }
    const lease = planLeaseOption(options.planSession, options.planGeneration)
    return runWriteCommand(
      db,
      { command: 'dispatch', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null, lease },
      (now) => {
        const task = ensurePlanTaskWrite(db, options, now)
        const snapshotTask = snapshotTaskOf(options.snapshot, options.taskId)
        assertDispatchBranch(options)
        assertDispatchPreconditions(db, snapshotTask)
        dispatchMode(task)
        const existing = assertTaskLeaseInactive(db, options.taskId, now)
        const leaseRow = grantTaskLease(db, existing, {
          taskId: options.taskId, session: options.session, ttlMinutes, explicitTtl, now,
        })
        const assignmentId = `${options.taskId}#${task.attempts + 1}`
        const events = dispatchEvents({
          db, task, snapshotTask, session: options.session, branch: options.branch,
          assignmentId, leaseUntil: leaseRow.expires_at, now,
        })
        appendEventsInTransaction(db, events)
        const extra = { taskId: options.taskId, assignmentId, generation: leaseRow.generation }
        return writeResult('dispatch', options.planKey, { scope: 'plan' }, extra, leaseRow, now)
      },
    )
  })
}
function assertSubmittable(db, task, head) {
  if (task.status === 'in_review' || task.status === 'merge_ready' || task.status === 'done') {
    throw new PlanWriteError('already_submitted', `任务 ${task.task_id} 已提交，当前状态 ${task.status}`, { status: task.status })
  }
  if (task.status !== 'dispatched' && task.status !== 'running') {
    throw new PlanWriteError('invalid_transition', `任务 ${task.task_id} 当前状态 ${task.status} 不能交 done`, { status: task.status })
  }
  const sameHead = db.prepare('SELECT 1 AS found FROM submissions WHERE task_id = ? AND head = ? LIMIT 1').get(task.task_id, head)
  if (sameHead !== undefined) throw new PlanWriteError('head_unchanged', `任务 ${task.task_id} 已经提交过 head ${head}`, { head })
}
function doneEvents(task, assignmentId, projectId, now) {
  const events = []
  if (task.status === 'dispatched') {
    events.push(statusEvent(now, projectId, task.task_id, 'dispatched', 'running', 'first_turn'))
    events.push({
      at: now, projectId, type: 'assignment.progress', actor: ACTOR,
      payload: { assignmentId, at: now, sessionTokens: null },
    })
  }
  events.push(statusEvent(now, projectId, task.task_id, 'running', 'reported', 'reported_done'))
  events.push(statusEvent(now, projectId, task.task_id, 'reported', 'in_review', 'review_requested'))
  return events
}
/** Submit a done result from the Task lease holder and record its submission row. */
export function submitDone(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  requireSessionText(options.session, 'options.session', 'session')
  requireGeneration(options.generation)
  for (const field of SHA_FIELDS) requireSha(options[field], `options.${field}`)
  if (options.head === options.base) throw new PlanWriteError('invalid_sha', 'head 与 base 不能相同')
  requireOptionalIdempotencyKey(options.idempotencyKey)
  return withWriteStore(dbPath, (db) => {
    const request = {
      command: 'done', key: options.planKey, taskId: options.taskId, session: options.session,
      generation: options.generation, head: options.head, base: options.base,
    }
    const leaseKey = `${TASK_LEASE_PREFIX}${options.taskId}`
    const lease = { leaseKey, session: options.session, generation: options.generation, ttlMinutes: defaultTtlMinutes('task') }
    return runWriteCommand(
      db,
      { command: 'done', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null, lease },
      (now) => {
        ensureTaskTarget(db, options.planKey, options.taskId)
        const task = readTaskRow(db, options.taskId)
        assertSubmittable(db, task, options.head)
        const assignment = latestActiveAssignment(db, options.taskId)
        if (assignment === undefined) {
          throw new PlanWriteError('invalid_transition', `任务 ${options.taskId} 没有进行中的指派`, { status: task.status })
        }
        if (assignment.session_id !== options.session) {
          throw new PlanWriteError(
            'assignment_session_mismatch',
            `任务 ${options.taskId} 活跃指派 ${assignment.assignment_id} 的执行会话是 ${assignment.session_id ?? '无'}，不是交付会话 ${options.session}`,
            { assignmentId: assignment.assignment_id, assignmentSession: assignment.session_id, session: options.session },
          )
        }
        const events = doneEvents(task, assignment.assignment_id, projectIdOf(db), now)
        const { events: appended } = appendEventsInTransaction(db, events)
        const reported = appended.find((event) => event.type === 'task.status_changed' && event.payload.to === 'reported')
        const seq = db.prepare('SELECT COUNT(*) AS count FROM submissions WHERE task_id = ?').get(options.taskId).count + 1
        db.prepare(`
          INSERT INTO submissions (task_id, seq, assignment_id, head, base, session_id, submitted_at, reported_event_seq)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(options.taskId, seq, assignment.assignment_id, options.head, options.base, options.session, now, reported.seq)
        return {
          ok: true, command: 'done', key: options.planKey, taskId: options.taskId,
          assignmentId: assignment.assignment_id, seq, head: options.head, base: options.base, status: 'in_review',
        }
      },
    )
  })
}
function reviewIndependence(db, taskId, reviewerSession) {
  const sessions = new Set(
    db.prepare('SELECT DISTINCT session_id FROM assignment_state WHERE task_id = ? AND session_id IS NOT NULL')
      .all(taskId).map((row) => row.session_id),
  )
  for (const row of db.prepare('SELECT DISTINCT session_id FROM submissions WHERE task_id = ?').all(taskId)) {
    sessions.add(row.session_id)
  }
  if (sessions.has(reviewerSession)) {
    throw new PlanWriteError('review_not_independent', `reviewer-session ${reviewerSession} 执行过该任务，不能评审自己`, { taskId })
  }
}
function assertReviewState(db, task, options) {
  if (task.status !== 'in_review') {
    throw new PlanWriteError('invalid_transition', `任务 ${task.task_id} 当前状态 ${task.status} 不能登记评审`, { status: task.status })
  }
  const submission = latestSubmission(db, task.task_id)
  if (submission === undefined) {
    throw new PlanWriteError(
      'submission_missing',
      `任务 ${task.task_id} 没有提交记录（可能是升级前已进入评审）；请用 reopen 退回后重新交付`,
      { taskId: task.task_id },
    )
  }
  if (submission.head !== options.head || submission.base !== options.base) {
    throw new PlanWriteError('review_head_mismatch', '评审的 head/base 与最近一次提交不一致', {
      expectedHead: submission.head, expectedBase: submission.base,
    })
  }
  return submission
}
function reviewEvents(db, taskId, submission, verdict, options, now) {
  const assignment = db.prepare('SELECT topic_id FROM assignment_state WHERE assignment_id = ?').get(submission.assignment_id)
  const projectId = projectIdOf(db)
  const events = [{
    at: now, projectId, type: 'review.recorded', actor: ACTOR,
    payload: {
      taskId, verdict, note: '', topicId: assignment?.topic_id ?? null, topicName: null, sessionId: submission.session_id,
    },
  }]
  if (verdict === 'pass') {
    events.push(statusEvent(now, projectId, taskId, 'in_review', 'merge_ready', 'review_pass'))
  } else {
    events.push(statusEvent(now, projectId, taskId, 'in_review', 'running', 'needs_revision'))
  }
  return events
}
/** Record a published review verdict for the Plan lease holder. */
export function recordReview(dbPath, options) {
  requireWriteText(options.planKey, 'options.planKey', 'plan key')
  requireWriteText(options.taskId, 'options.taskId', 'task id')
  requireSessionText(options.reviewerSession, 'options.reviewerSession', 'reviewer session')
  requireSessionText(options.planSession, 'options.planSession', 'plan session')
  requireGeneration(options.planGeneration)
  requireWriteText(options.model, 'options.model', 'model')
  for (const field of SHA_FIELDS) requireSha(options[field], `options.${field}`)
  if (options.verdict !== 'pass' && options.verdict !== 'needs_revision' && options.verdict !== 'reject') {
    throw new PlanWriteError('invalid_verdict', 'verdict 必须是 pass、needs_revision 或 reject')
  }
  const reviewUrl = options.reviewUrl ?? null
  if (reviewUrl !== null) {
    requireWriteText(reviewUrl, 'options.reviewUrl', 'review url')
    if (!isHttpsUrl(reviewUrl)) throw new PlanWriteError('invalid_review_url', '--review-url 必须是 https 地址')
  }
  requireOptionalIdempotencyKey(options.idempotencyKey)
  return withWriteStore(dbPath, (db) => {
    const request = {
      command: 'review', key: options.planKey, taskId: options.taskId, head: options.head, base: options.base,
      verdict: options.verdict, model: options.model, reviewerSession: options.reviewerSession,
      reviewUrl, planSession: options.planSession, planGeneration: options.planGeneration,
    }
    const lease = planLeaseOption(options.planSession, options.planGeneration)
    return runWriteCommand(
      db,
      { command: 'review', request, clock: options.clock, idempotencyKey: options.idempotencyKey ?? null, lease },
      (now) => {
        const task = ensurePlanTaskWrite(db, options, now)
        const submission = assertReviewState(db, task, options)
        if (options.verdict === 'reject') {
          throw new PlanWriteError('verdict_requires_user', 'reject 结论需要交给用户处理，不登记评审')
        }
        reviewIndependence(db, options.taskId, options.reviewerSession)
        const { events: appended } = appendEventsInTransaction(
          db, reviewEvents(db, options.taskId, submission, options.verdict, options, now),
        )
        const recorded = appended.find((event) => event.type === 'review.recorded')
        db.prepare(`
          INSERT INTO reviews (task_id, seq, verdict, model, reviewer_session, review_url, reviewed_at, recorded_event_seq)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(options.taskId, submission.seq, options.verdict, options.model, options.reviewerSession, reviewUrl, now, recorded.seq)
        return {
          ok: true, command: 'review', key: options.planKey, taskId: options.taskId, seq: submission.seq,
          verdict: options.verdict, head: options.head, base: options.base,
          status: options.verdict === 'pass' ? 'merge_ready' : 'running',
        }
      },
    )
  })
}
