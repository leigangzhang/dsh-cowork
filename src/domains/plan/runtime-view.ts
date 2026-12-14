/**
 * 主题与会话运行态（P8，协议 1.7.0，模块 runtime-view）：GET /runtime 与 SSE { type: 'runtime' } 的 RuntimeView。
 * 纯函数；输入是投影、主题目录的 list()、会话宿主的 listSessions() 和事件历史。规则以 tests/domains/plan/runtime-view.test.mjs 为准。
 *
 * runtimeView({ now, projection, topics, sessions, events })：at = now，seq = projection.seq。
 *
 * 一、每个 TopicProfile 一行（含 archived）。下面「在途」指 assignment 的 state ≠ released；「结束」指任务 done / cancelled。
 *  - featureIds：projection.features 里 topicId 等于本主题的，按 Map 顺序。
 *  - sessionId = topic.sessionId；session = sessions 里 sessionId 相同的那条（没有为 undefined）。
 *  - currentTaskId：topicId 等于本主题的在途 assignment 里 reservedAt 最晚的那条的 taskId（同时刻取 Map 里靠后的）；
 *    没有时取 featureIds 的任务（按 projection.tasks 顺序）里第一个未结束的；都没有为 null。
 *  - sessionState，按顺序命中即停：
 *    1. sessionId 为 null → none；
 *    2. topic.archived、session 为 undefined、或 session.archived → archived；
 *    3. session.pendingApprovalSince 非 null → awaiting_approval；
 *    4. currentTaskId 的任务状态是 suspect 且本主题有在途 assignment → unresponsive；
 *    5. session.running → running；否则 idle。
 *  - sessionStateSince：awaiting_approval = pendingApprovalSince；unresponsive = currentTaskId 最近一条
 *    task.status_changed（to = suspect）的 at；running / idle = 本会话最近一条 session.observed 且其 running 与 session.running
 *    相同的 at（没有为 null）；none / archived 为 null。
 *  - group，按顺序命中即停：topic.archived → resolved；currentTaskId 的任务状态是 blocked → blocked；本主题有在途 assignment
 *    → running；currentTaskId 非 null → queued；featureIds 非空且这些 Feature 的任务都已结束 → resolved；否则 idle。
 *  - resumeCount：assignment.dispatched 事件里 topicId 等于本主题且 route = rotate 的条数。
 *  - summary：message.posted 事件里 message.from 是 { role: 'topic', topicId: 本主题 } 的最后一条（按 seq），取 body 去首尾空白后
 *    的第一行再去首尾空白；超过 60 码点时取前 59 码点加「…」。没有为空串。
 *  - contextTokens、contextWindow：session 的；没有 session 为 null。
 *  - pendingInbox：projection.inbox 里 resolvedAt 为 null、taskId 属于 featureIds 的任务的条数。
 *  - title、archived 取 topic。
 *
 * 二、topics 排序：按 TOPIC_GROUPS 顺序；组内 sessionStateSince 降序（null 在后）；再按 topicId 升序。
 *
 * 三、health：在途且 dispatchedAt、sessionId 都非 null 的 assignment 的 sessionId 去重 = inFlight；其中任务状态是 suspect 的
 *  会话数 = suspect（同一会话有一条就算）；normal = inFlight − suspect。awaitingApproval = sessions 里未 archived 且
 *  pendingApprovalSince 非 null 的条数；oldestApprovalSince = 它们 pendingApprovalSince 的最小值，没有为 null。
 *
 * 四、maxContext：topics 里 contextTokens、contextWindow 都非 null 且 contextWindow > 0 的，取 contextTokens / contextWindow
 *  最大的（同比值取 topicId 小的）→ { topicId, tokens, window }；没有为 null。rotations：全部 route = rotate 的
 *  assignment.dispatched 条数。
 *
 * 五、runtimeChanged(prev, next)：prev 为 null 时 true；否则比较除 at、seq 以外的全部字段（深比较），不同为 true。
 *  插件在每个看门狗 tick 后算一次，runtimeChanged 为 true 才推 SSE。
 */
import type { ObservedSession } from './ports.js'
import {
  TOPIC_GROUPS,
  type DomainEvent,
  type IsoTime,
  type RuntimeView,
  type SessionState,
  type Task,
  type TaskId,
  type TopicGroup,
  type TopicProfile,
  type TopicView,
} from '../../protocol/index.js'
import type { Projection } from './plan-projection.js'

export interface RuntimeViewInput {
  readonly now: IsoTime
  readonly projection: Pick<Projection, 'seq' | 'features' | 'tasks' | 'assignments' | 'inbox'>
  readonly topics: readonly TopicProfile[]
  readonly sessions: readonly ObservedSession[]
  readonly events: readonly DomainEvent[]
}

const SUMMARY_MAX_CODE_POINTS = 60
const ENDED_TASK_STATUSES: readonly Task['status'][] = ['done', 'cancelled']

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function timeOf(value: IsoTime): number {
  return Date.parse(value)
}

function truncateSummary(body: string): string {
  const firstLine = body.trim().split('\n')[0]?.trim() ?? ''
  const codePoints = Array.from(firstLine)
  if (codePoints.length <= SUMMARY_MAX_CODE_POINTS) return firstLine
  return `${codePoints.slice(0, SUMMARY_MAX_CODE_POINTS - 1).join('')}…`
}

/** 按 seq 取最后一条满足条件的事件。 */
function lastEvent(
  events: readonly DomainEvent[],
  predicate: (event: DomainEvent) => boolean,
): DomainEvent | null {
  let latest: DomainEvent | null = null
  for (const event of events) {
    if (!predicate(event)) continue
    if (latest === null || event.seq > latest.seq) latest = event
  }
  return latest
}

interface TopicComputation {
  readonly view: TopicView
  readonly hasInFlightAssignment: boolean
}

interface TopicFeatureContext {
  readonly featureIds: readonly string[]
  readonly featureIdSet: ReadonlySet<string>
  readonly taskIdsOfFeatures: ReadonlySet<TaskId>
}

interface InFlightAssignment {
  readonly taskId: TaskId
  readonly reservedAt: IsoTime
}

interface SessionStateResult {
  readonly state: SessionState
  readonly since: IsoTime | null
}

function collectTopicFeatures(
  topic: TopicProfile,
  projection: RuntimeViewInput['projection'],
): TopicFeatureContext {
  const featureIds: string[] = []
  for (const feature of projection.features.values()) {
    if (feature.topicId === topic.topicId) featureIds.push(feature.featureId)
  }
  const featureIdSet = new Set(featureIds)

  const taskIdsOfFeatures = new Set<TaskId>()
  for (const task of projection.tasks.values()) {
    if (featureIdSet.has(task.featureId)) taskIdsOfFeatures.add(task.taskId)
  }
  return { featureIds, featureIdSet, taskIdsOfFeatures }
}

/** 本主题 reservedAt 最晚的在途 assignment；同一时刻取 Map 里靠后的。 */
function findInFlightAssignment(
  topicId: string,
  assignments: RuntimeViewInput['projection']['assignments'],
): InFlightAssignment | null {
  let inFlight: InFlightAssignment | null = null
  for (const assignment of assignments.values()) {
    if (assignment.topicId !== topicId) continue
    if (assignment.state === 'released') continue
    if (inFlight === null || timeOf(assignment.reservedAt) >= timeOf(inFlight.reservedAt)) {
      inFlight = { taskId: assignment.taskId, reservedAt: assignment.reservedAt }
    }
  }
  return inFlight
}

/** 本主题第一个未结束的任务（按 projection.tasks 顺序）。 */
function firstUnendedTaskId(
  tasks: RuntimeViewInput['projection']['tasks'],
  featureIdSet: ReadonlySet<string>,
): TaskId | null {
  for (const task of tasks.values()) {
    if (!featureIdSet.has(task.featureId)) continue
    if (ENDED_TASK_STATUSES.includes(task.status)) continue
    return task.taskId
  }
  return null
}

function resolveCurrentTaskId(
  inFlight: InFlightAssignment | null,
  tasks: RuntimeViewInput['projection']['tasks'],
  featureIdSet: ReadonlySet<string>,
): TaskId | null {
  if (inFlight !== null) return inFlight.taskId
  return firstUnendedTaskId(tasks, featureIdSet)
}

function resolveSessionState(
  topic: TopicProfile,
  sessionId: string | null,
  session: ObservedSession | undefined,
  currentTask: Task | undefined,
  currentTaskId: TaskId | null,
  hasInFlightAssignment: boolean,
  events: readonly DomainEvent[],
): SessionStateResult {
  if (sessionId === null) return { state: 'none', since: null }
  if (topic.archived || session === undefined || session.archived) {
    return { state: 'archived', since: null }
  }
  if (session.pendingApprovalSince !== null) {
    return { state: 'awaiting_approval', since: session.pendingApprovalSince }
  }
  if (currentTask?.status === 'suspect' && hasInFlightAssignment) {
    const changed = lastEvent(
      events,
      (event) => event.type === 'task.status_changed'
        && event.payload.taskId === currentTaskId
        && event.payload.to === 'suspect',
    )
    return { state: 'unresponsive', since: changed?.at ?? null }
  }
  const observed = lastEvent(
    events,
    (event) => event.type === 'session.observed'
      && event.payload.sessionId === sessionId
      && event.payload.running === session.running,
  )
  return { state: session.running ? 'running' : 'idle', since: observed?.at ?? null }
}

function allTopicTasksEnded(
  taskIdsOfFeatures: ReadonlySet<TaskId>,
  tasks: RuntimeViewInput['projection']['tasks'],
): boolean {
  for (const taskId of taskIdsOfFeatures) {
    const task = tasks.get(taskId)
    if (task === undefined || !ENDED_TASK_STATUSES.includes(task.status)) return false
  }
  return true
}

function resolveTopicGroup(
  topic: TopicProfile,
  currentTask: Task | undefined,
  currentTaskId: TaskId | null,
  hasInFlightAssignment: boolean,
  featureContext: TopicFeatureContext,
  tasks: RuntimeViewInput['projection']['tasks'],
): TopicGroup {
  if (topic.archived) return 'resolved'
  if (currentTask?.status === 'blocked') return 'blocked'
  if (hasInFlightAssignment) return 'running'
  if (currentTaskId !== null) return 'queued'
  if (featureContext.featureIds.length > 0 && allTopicTasksEnded(featureContext.taskIdsOfFeatures, tasks)) {
    return 'resolved'
  }
  return 'idle'
}

type TopicMessageEvent = Extract<DomainEvent, { type: 'message.posted' }>

/** 本主题最近一条上行消息（message.from = { role: 'topic', topicId }）的一行摘要。 */
function topicSummary(events: readonly DomainEvent[], topicId: string): string {
  let latest: TopicMessageEvent | null = null
  for (const event of events) {
    if (event.type !== 'message.posted') continue
    if (event.payload.message.from.role !== 'topic') continue
    if (event.payload.message.from.topicId !== topicId) continue
    if (latest === null || event.seq > latest.seq) latest = event
  }
  return latest === null ? '' : truncateSummary(latest.payload.message.body)
}

function countPendingInbox(
  inbox: RuntimeViewInput['projection']['inbox'],
  taskIdsOfFeatures: ReadonlySet<TaskId>,
): number {
  let pending = 0
  for (const item of inbox.values()) {
    if (item.resolvedAt !== null) continue
    if (item.taskId === null || !taskIdsOfFeatures.has(item.taskId)) continue
    pending++
  }
  return pending
}

function computeTopic(
  topic: TopicProfile,
  input: RuntimeViewInput,
  sessionsById: ReadonlyMap<string, ObservedSession>,
  events: readonly DomainEvent[],
): TopicComputation {
  const { projection } = input
  const featureContext = collectTopicFeatures(topic, projection)
  const inFlight = findInFlightAssignment(topic.topicId, projection.assignments)
  const hasInFlightAssignment = inFlight !== null
  const currentTaskId = resolveCurrentTaskId(inFlight, projection.tasks, featureContext.featureIdSet)
  const currentTask = currentTaskId === null ? undefined : projection.tasks.get(currentTaskId)

  const sessionId = topic.sessionId
  const session = sessionId === null ? undefined : sessionsById.get(sessionId)
  const state = resolveSessionState(
    topic,
    sessionId,
    session,
    currentTask,
    currentTaskId,
    hasInFlightAssignment,
    events,
  )

  return {
    view: {
      topicId: topic.topicId,
      title: topic.title,
      sessionId,
      sessionState: state.state,
      sessionStateSince: state.since,
      group: resolveTopicGroup(
        topic,
        currentTask,
        currentTaskId,
        hasInFlightAssignment,
        featureContext,
        projection.tasks,
      ),
      currentTaskId,
      featureIds: featureContext.featureIds,
      resumeCount: countRotations(events, topic.topicId),
      summary: topicSummary(events, topic.topicId),
      contextTokens: session?.contextTokens ?? null,
      contextWindow: session?.contextWindow ?? null,
      pendingInbox: countPendingInbox(projection.inbox, featureContext.taskIdsOfFeatures),
      archived: topic.archived,
    },
    hasInFlightAssignment,
  }
}

const GROUP_RANK = new Map<TopicGroup, number>(TOPIC_GROUPS.map((group, index) => [group, index]))

function compareTopics(left: TopicView, right: TopicView): number {
  const byGroup = (GROUP_RANK.get(left.group) ?? TOPIC_GROUPS.length)
    - (GROUP_RANK.get(right.group) ?? TOPIC_GROUPS.length)
  if (byGroup !== 0) return byGroup
  const leftSince = left.sessionStateSince === null ? Number.NEGATIVE_INFINITY : timeOf(left.sessionStateSince)
  const rightSince = right.sessionStateSince === null ? Number.NEGATIVE_INFINITY : timeOf(right.sessionStateSince)
  if (leftSince !== rightSince) return rightSince - leftSince
  return compareText(left.topicId, right.topicId)
}

interface InFlightHealth {
  readonly inFlight: number
  readonly suspect: number
}

function computeInFlightHealth(projection: RuntimeViewInput['projection']): InFlightHealth {
  const taskById = new Map(projection.tasks)
  const suspectBySession = new Map<string, boolean>()
  for (const assignment of projection.assignments.values()) {
    if (assignment.state === 'released') continue
    if (assignment.dispatchedAt === null || assignment.sessionId === null) continue
    const task = taskById.get(assignment.taskId)
    const suspect = (suspectBySession.get(assignment.sessionId) ?? false) || task?.status === 'suspect'
    suspectBySession.set(assignment.sessionId, suspect)
  }
  let suspect = 0
  for (const isSuspect of suspectBySession.values()) {
    if (isSuspect) suspect++
  }
  return { inFlight: suspectBySession.size, suspect }
}

interface ApprovalHealth {
  readonly awaitingApproval: number
  readonly oldestApprovalSince: IsoTime | null
}

function computeApprovalHealth(sessions: readonly ObservedSession[]): ApprovalHealth {
  let awaitingApproval = 0
  let oldestApprovalSince: IsoTime | null = null
  for (const session of sessions) {
    if (session.archived || session.pendingApprovalSince === null) continue
    awaitingApproval++
    if (oldestApprovalSince === null || timeOf(session.pendingApprovalSince) < timeOf(oldestApprovalSince)) {
      oldestApprovalSince = session.pendingApprovalSince
    }
  }
  return { awaitingApproval, oldestApprovalSince }
}

function computeMaxContext(rows: readonly TopicView[]): RuntimeView['maxContext'] {
  let maxContext: RuntimeView['maxContext'] = null
  for (const topic of rows) {
    if (topic.contextTokens === null || topic.contextWindow === null) continue
    if (topic.contextWindow <= 0) continue
    if (maxContext === null) {
      maxContext = { topicId: topic.topicId, tokens: topic.contextTokens, window: topic.contextWindow }
      continue
    }
    const ratio = topic.contextTokens / topic.contextWindow
    const bestRatio = maxContext.tokens / maxContext.window
    if (ratio > bestRatio || (ratio === bestRatio && compareText(topic.topicId, maxContext.topicId) < 0)) {
      maxContext = { topicId: topic.topicId, tokens: topic.contextTokens, window: topic.contextWindow }
    }
  }
  return maxContext
}

export function runtimeView(input: RuntimeViewInput): RuntimeView {
  const { now, projection, topics, sessions, events } = input
  const sessionsById = new Map(sessions.map((session) => [session.sessionId, session]))
  const computed = topics.map((topic) => computeTopic(topic, input, sessionsById, events))
  const rows = computed.map(({ view }) => view).sort(compareTopics)
  const inFlightHealth = computeInFlightHealth(projection)
  const approvalHealth = computeApprovalHealth(sessions)

  return {
    at: now,
    seq: projection.seq,
    topics: rows,
    health: {
      inFlight: inFlightHealth.inFlight,
      normal: inFlightHealth.inFlight - inFlightHealth.suspect,
      suspect: inFlightHealth.suspect,
      awaitingApproval: approvalHealth.awaitingApproval,
      oldestApprovalSince: approvalHealth.oldestApprovalSince,
    },
    maxContext: computeMaxContext(rows),
    rotations: countRotations(events),
  }
}

function countRotations(events: readonly DomainEvent[], topicId?: string): number {
  let rotations = 0
  for (const event of events) {
    if (event.type !== 'assignment.dispatched') continue
    if (event.payload.route !== 'rotate') continue
    if (topicId !== undefined && event.payload.topicId !== topicId) continue
    rotations++
  }
  return rotations
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    if (left.length !== right.length) return false
    return left.every((item, index) => deepEqual(item, right[index]))
  }
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
  const rightKeys = Object.keys(rightRecord)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every((key) => Object.hasOwn(rightRecord, key) && deepEqual(leftRecord[key], rightRecord[key]))
}

export function runtimeChanged(prev: RuntimeView | null, next: RuntimeView): boolean {
  if (prev === null) return true
  return !(
    deepEqual(prev.topics, next.topics)
    && deepEqual(prev.health, next.health)
    && deepEqual(prev.maxContext, next.maxContext)
    && prev.rotations === next.rotations
  )
}
