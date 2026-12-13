/**
 * 任务状态机：主路径 pending → ready → reserved → dispatched → running → reported →
 * in_review → merge_ready → done；评审 needs_revision 从 in_review 回到 running。
 *
 * 异常处置（blocked / suspect / replanning / cancelled）可以从任何活跃状态进入；
 * 处置完回到 ready 重新调度。两处在文稿之外的补充：
 * - blocked、suspect 可以直接回到 running（同一会话回了话、继续干），不必重新调度；
 * - reported 可以直接 done（只读任务或 reviewPolicy=none 的验收）。
 */
import type { TaskStatus } from './model.js'

/** 活跃状态：任务占着或即将占着会话。 */
export const TASK_ACTIVE_STATUSES = [
  'reserved',
  'dispatched',
  'running',
  'reported',
  'in_review',
  'merge_ready',
] as const satisfies readonly TaskStatus[]

/** 终态。 */
export const TASK_TERMINAL_STATUSES = ['done', 'cancelled'] as const satisfies readonly TaskStatus[]

/** 允许的转换：from → 可以去的状态。表外的转换一律拒绝。 */
export const TASK_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = Object.freeze({
  pending: ['ready', 'replanning', 'cancelled'],
  ready: ['reserved', 'pending', 'blocked', 'replanning', 'cancelled'],
  reserved: ['dispatched', 'ready', 'cancelled'],
  dispatched: ['running', 'ready', 'suspect', 'blocked', 'cancelled'],
  running: ['reported', 'suspect', 'blocked', 'replanning', 'cancelled'],
  reported: ['in_review', 'merge_ready', 'done', 'running', 'suspect', 'blocked', 'cancelled'],
  in_review: ['merge_ready', 'running', 'blocked', 'suspect', 'cancelled'],
  merge_ready: ['done', 'blocked', 'cancelled'],
  done: [],
  blocked: ['ready', 'running', 'replanning', 'cancelled'],
  suspect: ['ready', 'running', 'replanning', 'cancelled'],
  replanning: ['ready', 'pending', 'cancelled'],
  cancelled: [],
})

/** 转换原因：写进 task.status_changed 事件，供活动流和复盘使用。 */
export const TASK_TRANSITION_CAUSES = [
  'deps_met',
  'deps_reopened',
  'scheduled',
  'dispatch_failed',
  'delivered',
  'first_turn',
  'reported_done',
  'review_requested',
  'review_pass',
  'needs_revision',
  'merged',
  'accepted',
  'blocker',
  'answered',
  'lease_expired',
  'status_answered',
  'session_lost',
  'replan',
  'patch_applied',
  'cancelled',
  /** 用户在收件箱选「重新派发」（P2）。 */
  'requeued',
] as const
export type TaskTransitionCause = (typeof TASK_TRANSITION_CAUSES)[number]
