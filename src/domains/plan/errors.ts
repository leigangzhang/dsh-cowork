/** 核心代码的错误类型。 */

/** 不在 TASK_TRANSITIONS 表里的状态转换。 */
export class IllegalTransitionError extends Error {
  readonly from: string
  readonly to: string
  constructor(from: string, to: string) {
    super(`非法的任务状态转换：${from} → ${to}`)
    this.name = 'IllegalTransitionError'
    this.from = from
    this.to = to
  }
}

/** 事件日志与当前投影对不上：引用了不存在的对象、seq 不递增、状态 from 不符或转换非法。 */
export class ProjectionError extends Error {
  readonly seq: number
  constructor(seq: number, detail: string) {
    super(`事件 #${seq} 无法折叠进投影：${detail}`)
    this.name = 'ProjectionError'
    this.seq = seq
  }
}

/** 命令被拒：计划不存在、状态转换不允许等。命令被拒时不追加任何事件。 */
export class PlanCommandError extends Error {
  readonly code: 'unknown_plan' | 'illegal_status'
  constructor(code: 'unknown_plan' | 'illegal_status', detail: string) {
    super(detail)
    this.name = 'PlanCommandError'
    this.code = code
  }
}

export type TaskReportErrorCode = 'body_too_long' | 'unknown_task' | 'task_not_active' | 'not_assigned' | 'missing_handoff'

/** cowork_task_report 被拒：不写任何事件，错误原样回给主题会话。 */
export class TaskReportError extends Error {
  readonly code: TaskReportErrorCode
  constructor(code: TaskReportErrorCode, detail: string) {
    super(detail)
    this.name = 'TaskReportError'
    this.code = code
  }
}

export type BusErrorCode = 'topic_to_topic'

/** 消息总线拒绝的消息：主题之间不互发消息。 */
export class BusError extends Error {
  readonly code: BusErrorCode
  constructor(code: BusErrorCode, detail: string) {
    super(detail)
    this.name = 'BusError'
    this.code = code
  }
}

export type InboxResolveErrorCode = 'unknown_item' | 'already_resolved' | 'unknown_action' | 'note_required' | 'illegal_state' | 'approval_gone'

/** 收件箱操作被拒：不写任何事件。 */
export class InboxResolveError extends Error {
  readonly code: InboxResolveErrorCode
  constructor(code: InboxResolveErrorCode, detail: string) {
    super(detail)
    this.name = 'InboxResolveError'
    this.code = code
  }
}
