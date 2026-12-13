/**
 * cowork_task_report 的处理：主题会话上报 → 事件 + 回给主题的结果 + 是否唤醒 master。纯函数；
 * 写事件、唤醒 master 由调用方执行。规则以 tests/domains/plan/task-report.test.mjs 为准。
 *
 * 一、拒绝（按此顺序检查，命中即抛 TaskReportError，不写事件、不消耗 id）：
 *    body_too_long（body 超过 MESSAGE_BODY_MAX_CHARS）→ unknown_task（task 为 null）→
 *    task_not_active（任务状态不是 dispatched / running / blocked / suspect）→
 *    not_assigned（该任务没有 state 为 dispatched 或 running 的 assignment，或它的 topicId ≠ caller.topicId）→
 *    missing_handoff（kind = done 而没有 handoff）。
 *
 * 二、事件（projectId、actor = 'topic'、at = now），按顺序：
 *    1. message.posted：msgId = newMsgId()，from = { role: 'topic', topicId, sessionId }（取 caller），to = { role: 'master' }，
 *       kind = report.kind（blocked 记为 'blocker'），taskId，planRev = report.planRev，body，refs = report.refs ?? []，
 *       createdAt = now；priority / needsReply / dedupeKey 按表：
 *         progress → low / false / `progress:<taskId>`；done → normal / false / null；
 *         blocked、question、conflict → high / true / null；replan-request → normal / true / null。
 *       P8（1.8.0，模块 task-report-p8）：kind = done 时载荷另带 handoff = report.handoff；其他 kind 不带这个字段。
 *    2. assignment.progress { assignmentId, at: now, sessionTokens }。P8（1.8.0）：kind = progress 且 report.progress 是有限数时
 *       载荷另带 progress = 夹到 [0, 1] 的值；否则不带这个字段。
 *    3. 唤醒：任务 dispatched → running（cause first_turn）；suspect → running（status_answered）；
 *       blocked 且 kind 为 progress 或 done → running（answered）。
 *    4. 按 kind：
 *       - done：先复核 handoff，问题按顺序收集：
 *           写任务（inScope 非空）且 head 为 null → `缺少 HEAD`；
 *           每个不在 inScope 内的 changedPaths（pathWithin；只读任务的任何改动都算）→ `越界改动：<path>`；
 *           每条 exitCode ≠ 0 的命令 → `命令失败：<command>（<exitCode>）`。
 *         没有问题：running → reported（reported_done）；reviewPolicy = none 时再 reported → done（accepted）
 *           并 assignment.released { reason: 'done' }；否则 reported → in_review（review_requested）。
 *         有问题：running → suspect（reported_done，note = 问题用「；」连接），并加收件箱条目（kind alert，标签「复核未过」，
 *           正文 = 每个问题一行「- 问题」，空一行，再接 report.body）。
 *       - blocked、conflict：状态不是 blocked 时 → blocked（blocker）。blocked 另加收件箱条目（kind blocker，标签「受阻」，正文 = body）。
 *       - progress、question、replan-request：不改状态。
 * 三、收件箱条目：itemId = newInboxItemId()，priority high，title = `<taskId> <标签>：<body 第一行去首尾空白后截到 40 码点>`，
 *    planId = task.planId，taskId，msgId，createdAt = now，resolvedAt = null；
 *    actions：blocker = [answer「回复」主操作, cancel「取消任务」]；alert = [accept「仍然接受」主操作, revise「退回修改」]。
 * 四、结果：{ ok: true, msgId, disposition, inboxItemId, taskStatus = 处理后的任务状态 }；
 *    disposition：写了收件箱 → inbox；question、conflict、replan-request → woke_master；其余 recorded。
 *    wakeMaster = disposition 为 woke_master。
 */
import {
  MESSAGE_BODY_MAX_CHARS,
  type Assignment,
  type CoworkTaskReportParams,
  type CoworkTaskReportResult,
  type InboxAction,
  type InboxItemId,
  type IsoTime,
  type Message,
  type MessageId,
  type MessageKind,
  type MessagePriority,
  type NewDomainEvent,
  type ProjectId,
  type SessionId,
  type Task,
  type TaskHandoff,
  type TaskId,
  type TaskStatus,
  type TaskTransitionCause,
  type TopicId,
} from '../../protocol/index.js'
import { TaskReportError } from './errors.js'
import { pathWithin } from './paths.js'

export interface TaskReportInput {
  readonly projectId: ProjectId
  readonly now: IsoTime
  readonly report: CoworkTaskReportParams
  readonly caller: { readonly topicId: TopicId; readonly sessionId: SessionId }
  /** report.taskId 对应的任务；不存在为 null。 */
  readonly task: Task | null
  /** 该任务的全部 assignment（含已释放）。 */
  readonly assignments: readonly Assignment[]
  /** 上报时会话的累计 token 用量；拿不到为 null。 */
  readonly sessionTokens: number | null
  readonly newMsgId: () => MessageId
  readonly newInboxItemId: () => InboxItemId
}

export interface TaskReportOutcome {
  readonly events: readonly NewDomainEvent[]
  readonly result: CoworkTaskReportResult
  readonly wakeMaster: boolean
}

/** 能上报的任务状态。 */
const REPORTABLE_STATUSES: readonly TaskStatus[] = ['dispatched', 'running', 'blocked', 'suspect']

/** 收件箱标题里正文片段的码点上限。 */
const TITLE_SNIPPET_MAX_CODEPOINTS = 40

interface MessageFlags {
  readonly priority: MessagePriority
  readonly needsReply: boolean
  readonly dedupeKey: string | null
}

function messageFlags(kind: CoworkTaskReportParams['kind'], taskId: string): MessageFlags {
  if (kind === 'progress') return { priority: 'low', needsReply: false, dedupeKey: `progress:${taskId}` }
  if (kind === 'done') return { priority: 'normal', needsReply: false, dedupeKey: null }
  if (kind === 'replan-request') return { priority: 'normal', needsReply: true, dedupeKey: null }
  return { priority: 'high', needsReply: true, dedupeKey: null }
}

/** 该任务在 caller 主题上的活跃 assignment；没有或无主题匹配时为 undefined。 */
function findActiveAssignment(
  assignments: readonly Assignment[],
  taskId: string,
  topicId: TopicId,
): Assignment | undefined {
  return assignments.find(
    (assignment) =>
      assignment.taskId === taskId
      && (assignment.state === 'dispatched' || assignment.state === 'running')
      && assignment.topicId === topicId,
  )
}

interface AcceptedReport {
  readonly task: Task
  readonly assignment: Assignment
}

/** 一、拒绝：顺序固定，且不消耗任何 id。 */
function validateReport(input: TaskReportInput): AcceptedReport {
  const { report, task, caller } = input
  if (report.body.length > MESSAGE_BODY_MAX_CHARS) {
    throw new TaskReportError('body_too_long', `上报正文超过 ${MESSAGE_BODY_MAX_CHARS} 字符`)
  }
  if (task === null) {
    throw new TaskReportError('unknown_task', `任务不存在：${report.taskId}`)
  }
  if (!REPORTABLE_STATUSES.includes(task.status)) {
    throw new TaskReportError('task_not_active', `任务 ${task.taskId} 的状态 ${task.status} 不接受上报`)
  }
  const assignment = findActiveAssignment(input.assignments, task.taskId, caller.topicId)
  if (assignment === undefined) {
    throw new TaskReportError('not_assigned', `任务 ${task.taskId} 没有派给主题 ${caller.topicId}`)
  }
  if (report.kind === 'done' && report.handoff === undefined) {
    throw new TaskReportError('missing_handoff', 'done 上报必须带 handoff')
  }
  return { task, assignment }
}

interface ReportTransitionState {
  status: TaskStatus
}

type ReportTransition = (to: TaskStatus, cause: TaskTransitionCause, note?: string | null) => void

/** 状态转换闭包：每次都从当前状态出发，事件按调用顺序追加。 */
function createReportTransition(
  input: TaskReportInput,
  taskId: TaskId,
  events: NewDomainEvent[],
  state: ReportTransitionState,
): ReportTransition {
  return (to, cause, note = null) => {
    events.push({
      at: input.now,
      projectId: input.projectId,
      type: 'task.status_changed',
      actor: 'topic',
      payload: { taskId, from: state.status, to, cause, note },
    })
    state.status = to
  }
}

function createReportMessage(input: TaskReportInput, task: Task, msgId: MessageId): Message {
  const { report, caller, now } = input
  const messageKind: MessageKind = report.kind === 'blocked' ? 'blocker' : report.kind
  const flags = messageFlags(report.kind, task.taskId)
  return {
    msgId,
    from: { role: 'topic', topicId: caller.topicId, sessionId: caller.sessionId },
    to: { role: 'master' },
    kind: messageKind,
    taskId: task.taskId,
    planRev: report.planRev,
    priority: flags.priority,
    needsReply: flags.needsReply,
    body: report.body,
    refs: report.refs ?? [],
    dedupeKey: flags.dedupeKey,
    createdAt: now,
  }
}

function createMessagePostedEvent(input: TaskReportInput, message: Message): NewDomainEvent {
  const { report, now, projectId } = input
  return {
    at: now,
    projectId,
    type: 'message.posted',
    actor: 'topic',
    payload: report.kind === 'done' && report.handoff !== undefined
      ? { message, handoff: report.handoff }
      : { message },
  }
}

function reportProgress(report: CoworkTaskReportParams): number | undefined {
  return report.kind === 'progress'
    && report.progress !== undefined
    && Number.isFinite(report.progress)
    ? Math.min(1, Math.max(0, report.progress))
    : undefined
}

function createProgressEvent(input: TaskReportInput, assignment: Assignment): NewDomainEvent {
  const progress = reportProgress(input.report)
  return {
    at: input.now,
    projectId: input.projectId,
    type: 'assignment.progress',
    actor: 'topic',
    payload: progress === undefined
      ? { assignmentId: assignment.assignmentId, at: input.now, sessionTokens: input.sessionTokens }
      : { assignmentId: assignment.assignmentId, at: input.now, sessionTokens: input.sessionTokens, progress },
  }
}

function applyInitialTransition(
  state: ReportTransitionState,
  kind: CoworkTaskReportParams['kind'],
  transition: ReportTransition,
): void {
  if (state.status === 'dispatched') transition('running', 'first_turn')
  else if (state.status === 'suspect') transition('running', 'status_answered')
  else if (state.status === 'blocked' && (kind === 'progress' || kind === 'done')) {
    transition('running', 'answered')
  }
}

function handoffProblems(task: Task, handoff: TaskHandoff): string[] {
  const problems: string[] = []
  if (task.contract.inScope.length > 0 && handoff.head === null) problems.push('缺少 HEAD')
  for (const path of handoff.changedPaths) {
    if (!pathWithin(path, task.contract.inScope)) problems.push(`越界改动：${path}`)
  }
  for (const command of handoff.commands) {
    if (command.exitCode !== 0) problems.push(`命令失败：${command.command}（${command.exitCode}）`)
  }
  return problems
}

function completeReportedTask(
  input: TaskReportInput,
  task: Task,
  assignment: Assignment,
  events: NewDomainEvent[],
  transition: ReportTransition,
): void {
  if (task.contract.reviewPolicy !== 'none') {
    transition('in_review', 'review_requested')
    return
  }
  transition('done', 'accepted')
  events.push({
    at: input.now,
    projectId: input.projectId,
    type: 'assignment.released',
    actor: 'topic',
    payload: { assignmentId: assignment.assignmentId, reason: 'done' },
  })
}

interface InboxDraft {
  readonly kind: 'alert' | 'blocker'
  readonly title: string
  readonly body: string
  readonly actions: readonly InboxAction[]
}

function handleDoneReport(
  input: TaskReportInput,
  task: Task,
  assignment: Assignment,
  events: NewDomainEvent[],
  transition: ReportTransition,
): InboxDraft | null {
  const handoff = input.report.handoff
  if (handoff === undefined) throw new TaskReportError('missing_handoff', 'done 上报必须带 handoff')
  const problems = handoffProblems(task, handoff)
  if (problems.length === 0) {
    transition('reported', 'reported_done')
    completeReportedTask(input, task, assignment, events, transition)
    return null
  }
  transition('suspect', 'reported_done', problems.join('；'))
  return {
    kind: 'alert',
    title: '复核未过',
    body: `${problems.map((problem) => `- ${problem}`).join('\n')}\n\n${input.report.body}`,
    actions: [
      { actionId: 'accept', label: '仍然接受', primary: true },
      { actionId: 'revise', label: '退回修改', primary: false },
    ],
  }
}

function handleBlockedOrConflictReport(
  input: TaskReportInput,
  state: ReportTransitionState,
  transition: ReportTransition,
): InboxDraft | null {
  const { kind, body } = input.report
  if (kind !== 'blocked' && kind !== 'conflict') return null
  if (state.status !== 'blocked') transition('blocked', 'blocker')
  if (kind !== 'blocked') return null
  return {
    kind: 'blocker',
    title: '受阻',
    body,
    actions: [
      { actionId: 'answer', label: '回复', primary: true },
      { actionId: 'cancel', label: '取消任务', primary: false },
    ],
  }
}

function appendInboxItem(
  input: TaskReportInput,
  task: Task,
  msgId: MessageId,
  inbox: InboxDraft | null,
  events: NewDomainEvent[],
): InboxItemId | null {
  if (inbox === null) return null
  const inboxItemId = input.newInboxItemId()
  const firstLine = input.report.body.split('\n')[0]?.trim() ?? ''
  const snippet = Array.from(firstLine).slice(0, TITLE_SNIPPET_MAX_CODEPOINTS).join('')
  events.push({
    at: input.now,
    projectId: input.projectId,
    type: 'inbox.item_added',
    actor: 'topic',
    payload: {
      item: {
        itemId: inboxItemId,
        kind: inbox.kind,
        priority: 'high',
        title: `${task.taskId} ${inbox.title}：${snippet}`,
        body: inbox.body,
        planId: task.planId,
        taskId: task.taskId,
        msgId,
        actions: inbox.actions,
        createdAt: input.now,
        resolvedAt: null,
      },
    },
  })
  return inboxItemId
}

function reportDisposition(
  kind: CoworkTaskReportParams['kind'],
  inboxItemId: InboxItemId | null,
): CoworkTaskReportResult['disposition'] {
  if (inboxItemId !== null) return 'inbox'
  if (kind === 'question' || kind === 'conflict' || kind === 'replan-request') return 'woke_master'
  return 'recorded'
}

export function handleTaskReport(input: TaskReportInput): TaskReportOutcome {
  const { report } = input
  const { task, assignment } = validateReport(input)

  // 二、事件。
  const events: NewDomainEvent[] = []
  const msgId = input.newMsgId()
  const state: ReportTransitionState = { status: task.status }
  const transition = createReportTransition(input, task.taskId, events, state)

  events.push(createMessagePostedEvent(input, createReportMessage(input, task, msgId)))
  events.push(createProgressEvent(input, assignment))
  applyInitialTransition(state, report.kind, transition)

  const inbox = report.kind === 'done'
    ? handleDoneReport(input, task, assignment, events, transition)
    : handleBlockedOrConflictReport(input, state, transition)

  // 三、收件箱条目。
  const inboxItemId = appendInboxItem(input, task, msgId, inbox, events)

  // 四、结果。
  const disposition = reportDisposition(report.kind, inboxItemId)

  return {
    events,
    result: { ok: true, msgId, disposition, inboxItemId, taskStatus: state.status },
    wakeMaster: disposition === 'woke_master',
  }
}
