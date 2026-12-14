/**
 * 计划时间线（P8，协议 1.7.0，模块 plan-timeline）：甘特的区间、截止与轮换刻度，运行总览的 token 时间线与按主题时间线；
 * 以及会话观测事件 session.observed 和改截止时间的命令。规则以 tests/domains/plan/plan-timeline.test.mjs 为准。
 *
 * 一、会话观测（session.observed）
 *  - latestSessionObservations(events)：type 为 session.observed 的事件按 seq，每个 sessionId 留最后一条的载荷 → Map。
 *  - sessionObservedPayloads(latest, sessions)：sessions 里未 archived 的，按输入顺序；latest 里没有这个会话、或 running、
 *    pendingApprovalSince 与 latest 那条不同的，给出 { sessionId, running, pendingApprovalSince, lastEventAt }。
 *    lastEventAt 变化本身不算变化。
 *  - createSessionObserver({ projectId, ports }).observe()：宿主在每个看门狗 tick 调一次（和 reconcile 并列，不改对账）。
 *    sessions = ports.sessions.listSessions()，events = ports.events.read()；payloads 非空时一次 append 这些 session.observed
 *    （actor 'watchdog'，at = clock.now()，按 payloads 顺序）并逐条推送；返回写入的条数。
 *
 * 二、planTimeline({ now, plan, features, tasks, assignments, events, window })：只看本计划的 features、tasks，和 taskId
 *  属于这些任务的 assignments。下面「a 的窗口」= [a.dispatchedAt, a.releasedAt)，releasedAt 为 null 时右端开放；
 *  dispatchedAt 为 null 的 assignment 不参与。事件都按 seq 顺序扫，时间比较用 Date.parse。
 *  - deadline = plan.deadline ?? null；tokenBudget = plan.budgets.tokens；planId = plan.planId；at = now。
 *  - blocked：每个任务扫 task.status_changed：to = blocked 时开一段（from = 事件 at，topicId = 该任务最后一条 assignment 的
 *    topicId，没有为 null）；之后第一条 from = blocked 的事件收尾（to = 事件 at）；扫完还开着的 to = null。
 *  - awaiting_approval：每个 assignment a（sessionId 非 null），看 sessionId 相同、at 在 a 的窗口内的 session.observed：
 *    pendingApprovalSince 由 null 变非 null 时开一段（from = max(pendingApprovalSince, a.dispatchedAt)）；变回 null 时
 *    收尾（to = 事件 at）。窗口结束时还开着：a 已释放 → to = releasedAt，否则 to = null。taskId = a.taskId，topicId = a.topicId。
 *  - idle_unreported：同一个 a，在窗口内按 seq 合并扫两种事件：session.observed（同 sessionId）与 assignment.progress
 *    （assignmentId = a）。observed.running = false 且没有开着的段时开一段（from = 事件 at）；observed.running = true 或
 *    assignment.progress 收尾（to = 事件 at）。窗口结束处理同上。
 *  - spans 排序：from 升序，再 taskId 升序，再 TIMELINE_SPAN_KINDS 顺序。
 *  - rotations：assignment.dispatched 里 route = rotate、assignmentId 属于本计划的 → { at: 事件 at, taskId, topicId, sessionId }，按 seq。
 *  - token 桶：bucketMinutes = window.bucketMinutes ?? 5，非正数或非有限值也用 5（它来自路由查询参数）；to = window.to ?? now；from = window.from ?? 本计划 assignments 最早的
 *    dispatchedAt，没有则 now − 60 分钟。桶 k 覆盖 [from + k·b, from + (k+1)·b)，k 从 0 起直到桶起点 ≥ to（to ≤ from 时没有桶）。
 *    每个 assignment 的读数序列：assignment.dispatched 的 sessionTokens（非 null 时）、之后每条 assignment.progress 的
 *    sessionTokens（非 null 时），按 seq。相邻两次读数的增量 max(0, 后 − 前) 记到后一次读数事件的 at 所在的桶；
 *    落在 [from, to) 之外的丢弃。第一次读数本身不计。
 *  - lanes：按 features 顺序取非 null 的 topicId（去重）。每个主题：
 *    1. 本主题（a.topicId）的每个 a，按 reservedAt 升序：从 dispatchedAt 起是 running；窗口内同 sessionId 的 session.observed
 *       每当 running 与当前段不同就收尾当前段并开新段（running → 'running'，false → 'idle'）；窗口结束时收尾（同上）。
 *    2. 加上 spans 里 topicId 等于本主题的 blocked 与 awaiting_approval 段（kind 照搬）。
 *    segments 按 from 升序，再按 LANE_SEGMENT_KINDS 顺序。
 *  - mergeQueue（1.8.0）：本计划 status = merge_ready 的任务，按各自最后一条 to = merge_ready 的 task.status_changed 的 seq 升序；
 *    没有这条事件的排在最后，按 taskId 升序。
 *
 * 三、createDeadlineCommand({ projectId, ports, store }).setDeadline(planId, deadline) = POST /plans/:planId/deadline：
 *  - 计划不存在 → 抛 PlanCommandError('unknown_plan')；计划 done / cancelled → { ok: false, rev: plan.rev }；
 *    deadline 非 null 且 Date.parse 为 NaN → { ok: false, rev: plan.rev }；
 *  - deadline 规范化为 new Date(deadline).toISOString()；与 plan.deadline ?? null 相同 → { ok: true, rev: plan.rev }，不写事件；
 *  - 否则 append plan.deadline_changed { planId, rev: rev + 1, deadline }（actor 'user'，at = now）并推送 → { ok: true, rev: rev + 1 }。
 *
 * 四、导入：plan-store 的 importPlan（规划器提交也经它建计划）在 draft.deadline 非 null 时给 Plan 带上规范化的 deadline，
 *  否则不带这个字段（见 plan-store.ts 第 2 步）。
 */
import {
  LANE_SEGMENT_KINDS,
  TIMELINE_SPAN_KINDS,
  type Assignment,
  type AssignmentId,
  type DomainEvent,
  type EventPayloads,
  type Feature,
  type IsoTime,
  type LaneSegment,
  type NewDomainEvent,
  type Plan,
  type PlanId,
  type PlanTimeline,
  type ProjectId,
  type RotationMark,
  type SessionId,
  type Task,
  type TaskId,
  type TimelineSpan,
  type TopicLane,
} from '../../protocol/index.js'
import type { ObservedSession, Ports } from './ports.js'
import { PlanCommandError } from './errors.js'
import type { PlanStore } from './plan-store.js'

export type SessionObservation = EventPayloads['session.observed']

const MILLISECONDS_PER_MINUTE = 60_000
const DEFAULT_TOKEN_BUCKET_MINUTES = 5
const DEFAULT_TIMELINE_MINUTES = 60

const SPAN_KIND_RANK = new Map(TIMELINE_SPAN_KINDS.map((kind, index) => [kind, index]))
const LANE_KIND_RANK = new Map(LANE_SEGMENT_KINDS.map((kind, index) => [kind, index]))

function timeOf(value: IsoTime): number {
  return Date.parse(value)
}

function isoAt(milliseconds: number): IsoTime {
  return new Date(milliseconds).toISOString()
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function latestSessionObservations(events: readonly DomainEvent[]): Map<SessionId, SessionObservation> {
  const latest = new Map<SessionId, SessionObservation>()
  const ordered = [...events].sort((left, right) => left.seq - right.seq)
  for (const event of ordered) {
    if (event.type !== 'session.observed') continue
    latest.set(event.payload.sessionId, event.payload)
  }
  return latest
}

export function sessionObservedPayloads(
  latest: ReadonlyMap<SessionId, SessionObservation>,
  sessions: readonly ObservedSession[],
): readonly SessionObservation[] {
  const payloads: SessionObservation[] = []
  for (const session of sessions) {
    if (session.archived) continue
    const previous = latest.get(session.sessionId)
    if (
      previous !== undefined
      && previous.running === session.running
      && previous.pendingApprovalSince === session.pendingApprovalSince
    ) {
      continue
    }
    payloads.push({
      sessionId: session.sessionId,
      running: session.running,
      pendingApprovalSince: session.pendingApprovalSince,
      lastEventAt: session.lastEventAt,
    })
  }
  return payloads
}

export interface SessionObserver {
  observe(): Promise<number>
}

export function createSessionObserver(deps: { readonly projectId: ProjectId; readonly ports: Ports }): SessionObserver {
  return {
    observe: async () => {
      const sessions = await deps.ports.sessions.listSessions()
      const events = await deps.ports.events.read()
      const payloads = sessionObservedPayloads(latestSessionObservations(events), sessions)
      if (payloads.length === 0) return 0
      const at = deps.ports.clock.now()
      const pending: NewDomainEvent[] = payloads.map((payload) => ({
        at,
        projectId: deps.projectId,
        type: 'session.observed',
        actor: 'watchdog',
        payload,
      }))
      const written = await deps.ports.events.append(pending)
      for (const event of written) deps.ports.publisher.publish(deps.projectId, { type: 'event', event })
      return written.length
    },
  }
}

export interface TimelineWindow {
  readonly from?: IsoTime
  readonly to?: IsoTime
  readonly bucketMinutes?: number
}

export interface PlanTimelineInput {
  readonly now: IsoTime
  readonly plan: Plan
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly events: readonly DomainEvent[]
  readonly window?: TimelineWindow
}

function compareSpans(left: TimelineSpan, right: TimelineSpan): number {
  const byFrom = timeOf(left.from) - timeOf(right.from)
  if (byFrom !== 0) return byFrom
  const byTask = compareText(left.taskId, right.taskId)
  if (byTask !== 0) return byTask
  return (SPAN_KIND_RANK.get(left.kind) ?? TIMELINE_SPAN_KINDS.length)
    - (SPAN_KIND_RANK.get(right.kind) ?? TIMELINE_SPAN_KINDS.length)
}

function compareLaneSegments(left: LaneSegment, right: LaneSegment): number {
  const byFrom = timeOf(left.from) - timeOf(right.from)
  if (byFrom !== 0) return byFrom
  return (LANE_KIND_RANK.get(left.kind) ?? LANE_SEGMENT_KINDS.length)
    - (LANE_KIND_RANK.get(right.kind) ?? LANE_SEGMENT_KINDS.length)
}

export function planTimeline(input: PlanTimelineInput): PlanTimeline {
  const { now, plan } = input
  const planId = plan.planId
  const context = selectPlanTimelineData(input)
  const spans = collectTimelineSpans(context)
  spans.sort(compareSpans)
  const rotations = collectRotations(context)
  const { bucketMinutes, tokenBuckets } = buildTokenTimeline(context, input.window, now)
  const topicIds = timelineTopicIds(context.features)
  const lanes = buildLanes(topicIds, context.assignments, spans, context.orderedEvents)

  return {
    planId,
    at: now,
    deadline: plan.deadline ?? null,
    spans,
    rotations,
    tokenBucketMinutes: bucketMinutes,
    tokenBuckets,
    tokenBudget: plan.budgets.tokens,
    lanes,
    mergeQueue: mergeQueue(context.tasks, context.orderedEvents),
  }
}

interface PlanTimelineContext {
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly assignmentIds: ReadonlySet<AssignmentId>
  readonly assignmentById: ReadonlyMap<AssignmentId, Assignment>
  readonly orderedEvents: readonly DomainEvent[]
  readonly lastAssignmentByTask: ReadonlyMap<TaskId, Assignment>
}

/** 本计划的 feature / task / assignment 与按 seq 排序的事件，后续各阶段共用。 */
function selectPlanTimelineData(input: PlanTimelineInput): PlanTimelineContext {
  const planId = input.plan.planId
  const features = input.features.filter((feature) => feature.planId === planId)
  const tasks = input.tasks.filter((task) => task.planId === planId)
  const taskIds = new Set<TaskId>(tasks.map((task) => task.taskId))
  const assignments = input.assignments.filter((assignment) => taskIds.has(assignment.taskId))
  const assignmentIds = new Set<AssignmentId>(assignments.map((assignment) => assignment.assignmentId))
  const assignmentById = new Map<AssignmentId, Assignment>(
    assignments.map((assignment) => [assignment.assignmentId, assignment]),
  )
  const orderedEvents = [...input.events].sort((left, right) => left.seq - right.seq)
  const lastAssignmentByTask = new Map<TaskId, Assignment>()
  for (const assignment of assignments) lastAssignmentByTask.set(assignment.taskId, assignment)
  return { features, tasks, assignments, assignmentIds, assignmentById, orderedEvents, lastAssignmentByTask }
}

function collectTimelineSpans(context: PlanTimelineContext): TimelineSpan[] {
  const spans: TimelineSpan[] = []
  appendBlockedSpans(spans, context.tasks, context.orderedEvents, context.lastAssignmentByTask)
  appendAssignmentActivitySpans(spans, context.assignments, context.orderedEvents)
  return spans
}

function appendBlockedSpans(
  spans: TimelineSpan[],
  tasks: readonly Task[],
  orderedEvents: readonly DomainEvent[],
  lastAssignmentByTask: ReadonlyMap<TaskId, Assignment>,
): void {
  for (const task of tasks) {
    const topicId = lastAssignmentByTask.get(task.taskId)?.topicId ?? null
    appendBlockedSpansForTask(spans, task.taskId, topicId, orderedEvents)
  }
}

/** blocked：任务状态进入 blocked 到下一次离开 blocked。 */
function appendBlockedSpansForTask(
  spans: TimelineSpan[],
  taskId: TaskId,
  topicId: TimelineSpan['topicId'],
  orderedEvents: readonly DomainEvent[],
): void {
  let openFrom: IsoTime | null = null
  for (const event of orderedEvents) {
    if (event.type !== 'task.status_changed' || event.payload.taskId !== taskId) continue
    if (event.payload.to === 'blocked') {
      if (openFrom === null) openFrom = event.at
    } else if (event.payload.from === 'blocked' && openFrom !== null) {
      spans.push({ kind: 'blocked', taskId, topicId, from: openFrom, to: event.at })
      openFrom = null
    }
  }
  if (openFrom !== null) {
    spans.push({ kind: 'blocked', taskId, topicId, from: openFrom, to: null })
  }
}

/** 等审批与空闲未上报：都按 assignment 的派发窗口扫会话观测。 */
function appendAssignmentActivitySpans(
  spans: TimelineSpan[],
  assignments: readonly Assignment[],
  orderedEvents: readonly DomainEvent[],
): void {
  for (const assignment of assignments) {
    if (assignment.sessionId === null || assignment.dispatchedAt === null) continue
    const start = timeOf(assignment.dispatchedAt)
    const end = assignment.releasedAt === null ? Number.POSITIVE_INFINITY : timeOf(assignment.releasedAt)
    appendApprovalSpans(spans, assignment, orderedEvents, start, end)
    appendIdleSpans(spans, assignment, orderedEvents, start, end)
  }
}

function appendApprovalSpans(
  spans: TimelineSpan[],
  assignment: Assignment,
  orderedEvents: readonly DomainEvent[],
  start: number,
  end: number,
): void {
  let previousApproval: IsoTime | null = null
  let approvalFrom: IsoTime | null = null
  for (const event of orderedEvents) {
    if (event.type !== 'session.observed' || event.payload.sessionId !== assignment.sessionId) continue
    if (!isWithinWindow(event.at, start, end)) continue
    const approval = event.payload.pendingApprovalSince
    const wasApproving = previousApproval !== null
    if (!wasApproving && approval !== null) {
      approvalFrom = isoAt(Math.max(timeOf(approval), start))
    } else if (wasApproving && approval === null && approvalFrom !== null) {
      spans.push({
        kind: 'awaiting_approval',
        taskId: assignment.taskId,
        topicId: assignment.topicId,
        from: approvalFrom,
        to: event.at,
      })
      approvalFrom = null
    }
    previousApproval = approval
  }
  if (approvalFrom !== null) {
    spans.push({
      kind: 'awaiting_approval',
      taskId: assignment.taskId,
      topicId: assignment.topicId,
      from: approvalFrom,
      to: assignment.releasedAt,
    })
  }
}

function appendIdleSpans(
  spans: TimelineSpan[],
  assignment: Assignment,
  orderedEvents: readonly DomainEvent[],
  start: number,
  end: number,
): void {
  let idleFrom: IsoTime | null = null
  for (const event of orderedEvents) {
    if (!isIdleEventForAssignment(event, assignment) || !isWithinWindow(event.at, start, end)) continue
    if (idleFrom === null) {
      if (isIdleStart(event)) idleFrom = event.at
      continue
    }
    if (!isIdleEnd(event)) continue
    spans.push({
      kind: 'idle_unreported',
      taskId: assignment.taskId,
      topicId: assignment.topicId,
      from: idleFrom,
      to: event.at,
    })
    idleFrom = null
  }
  if (idleFrom !== null) {
    spans.push({
      kind: 'idle_unreported',
      taskId: assignment.taskId,
      topicId: assignment.topicId,
      from: idleFrom,
      to: assignment.releasedAt,
    })
  }
}

function isIdleEventForAssignment(event: DomainEvent, assignment: Assignment): boolean {
  if (event.type === 'session.observed') return event.payload.sessionId === assignment.sessionId
  return event.type === 'assignment.progress' && event.payload.assignmentId === assignment.assignmentId
}

function isIdleStart(event: DomainEvent): boolean {
  return event.type === 'session.observed' && !event.payload.running
}

function isIdleEnd(event: DomainEvent): boolean {
  if (event.type === 'assignment.progress') return true
  return event.type === 'session.observed' && event.payload.running
}

function isWithinWindow(at: IsoTime, start: number, end: number): boolean {
  const time = timeOf(at)
  return time >= start && time < end
}

function collectRotations(context: PlanTimelineContext): RotationMark[] {
  const rotations: RotationMark[] = []
  for (const event of context.orderedEvents) {
    if (event.type !== 'assignment.dispatched' || event.payload.route !== 'rotate') continue
    const assignment = context.assignmentById.get(event.payload.assignmentId)
    if (assignment === undefined) continue
    rotations.push({
      at: event.at,
      taskId: assignment.taskId,
      topicId: event.payload.topicId,
      sessionId: event.payload.sessionId,
    })
  }
  return rotations
}

interface MutableTokenBucket {
  readonly from: IsoTime
  tokens: number
}

interface TokenTimeline {
  readonly bucketMinutes: number
  readonly tokenBuckets: MutableTokenBucket[]
}

function buildTokenTimeline(
  context: PlanTimelineContext,
  window: TimelineWindow | undefined,
  now: IsoTime,
): TokenTimeline {
  const requested = Number(window?.bucketMinutes) // 缺省为 NaN，和非法值一起落到默认值
  const bucketMinutes = Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_TOKEN_BUCKET_MINUTES
  const bucketMilliseconds = bucketMinutes * MILLISECONDS_PER_MINUTE
  const to = window?.to ?? now
  const from = window?.from ?? firstDispatchedAt(context.assignments) ?? defaultTimelineStart(now)
  const fromTime = timeOf(from)
  const toTime = timeOf(to)

  const tokenBuckets: MutableTokenBucket[] = []
  for (let index = 0; fromTime + index * bucketMilliseconds < toTime; index++) {
    tokenBuckets.push({ from: isoAt(fromTime + index * bucketMilliseconds), tokens: 0 })
  }
  appendTokenDeltas(tokenBuckets, context, fromTime, toTime, bucketMilliseconds)
  return { bucketMinutes, tokenBuckets }
}

function firstDispatchedAt(assignments: readonly Assignment[]): IsoTime | null {
  const dispatchedTimes = assignments
    .map((assignment) => assignment.dispatchedAt)
    .filter((value): value is IsoTime => value !== null)
    .map(timeOf)
  if (dispatchedTimes.length === 0) return null
  return isoAt(Math.min(...dispatchedTimes))
}

function defaultTimelineStart(now: IsoTime): IsoTime {
  return isoAt(timeOf(now) - DEFAULT_TIMELINE_MINUTES * MILLISECONDS_PER_MINUTE)
}

function appendTokenDeltas(
  tokenBuckets: MutableTokenBucket[],
  context: PlanTimelineContext,
  fromTime: number,
  toTime: number,
  bucketMilliseconds: number,
): void {
  const readings = new Map<AssignmentId, number>()
  for (const event of context.orderedEvents) {
    const reading = tokenReadingOf(event)
    if (reading === null) continue
    if (!context.assignmentIds.has(reading.assignmentId) || reading.tokens === null) continue
    const previous = readings.get(reading.assignmentId)
    readings.set(reading.assignmentId, reading.tokens)
    if (previous === undefined) continue
    const delta = Math.max(0, reading.tokens - previous)
    if (delta === 0) continue
    const at = timeOf(event.at)
    if (at < fromTime || at >= toTime) continue
    const bucket = tokenBuckets[Math.floor((at - fromTime) / bucketMilliseconds)]
    if (bucket !== undefined) bucket.tokens += delta
  }
}

function tokenReadingOf(event: DomainEvent): { readonly assignmentId: AssignmentId; readonly tokens: number | null } | null {
  if (event.type === 'assignment.dispatched' || event.type === 'assignment.progress') {
    return { assignmentId: event.payload.assignmentId, tokens: event.payload.sessionTokens }
  }
  return null
}

function timelineTopicIds(features: readonly Feature[]): string[] {
  const topicIds: string[] = []
  const seenTopics = new Set<string>()
  for (const feature of features) {
    if (feature.topicId === null || seenTopics.has(feature.topicId)) continue
    seenTopics.add(feature.topicId)
    topicIds.push(feature.topicId)
  }
  return topicIds
}

function buildLanes(
  topicIds: readonly string[],
  assignments: readonly Assignment[],
  spans: readonly TimelineSpan[],
  orderedEvents: readonly DomainEvent[],
): TopicLane[] {
  return topicIds.map((topicId) => buildTopicLane(topicId, assignments, spans, orderedEvents))
}

function buildTopicLane(
  topicId: string,
  assignments: readonly Assignment[],
  spans: readonly TimelineSpan[],
  orderedEvents: readonly DomainEvent[],
): TopicLane {
  const segments: LaneSegment[] = []
  const topicAssignments = assignments
    .filter((assignment) => assignment.topicId === topicId && assignment.dispatchedAt !== null)
    .sort((left, right) => timeOf(left.reservedAt) - timeOf(right.reservedAt))

  for (const assignment of topicAssignments) {
    if (assignment.dispatchedAt === null) continue
    appendAssignmentLaneSegments(segments, assignment, assignment.dispatchedAt, orderedEvents)
  }

  appendSpanLaneSegments(segments, spans, topicId)
  segments.sort(compareLaneSegments)
  return { topicId, segments }
}

function appendAssignmentLaneSegments(
  segments: LaneSegment[],
  assignment: Assignment,
  dispatchedAt: IsoTime,
  orderedEvents: readonly DomainEvent[],
): void {
  const start = timeOf(dispatchedAt)
  const end = assignment.releasedAt === null ? Number.POSITIVE_INFINITY : timeOf(assignment.releasedAt)
  let kind: LaneSegment['kind'] = 'running'
  let segmentFrom = dispatchedAt
  const sessionId = assignment.sessionId
  if (sessionId !== null) {
    for (const event of orderedEvents) {
      const next = laneStateOf(event, sessionId, start, end)
      if (next === null || next === kind) continue
      segments.push({ kind, from: segmentFrom, to: event.at })
      kind = next
      segmentFrom = event.at
    }
  }
  segments.push({ kind, from: segmentFrom, to: assignment.releasedAt })
}

function laneStateOf(
  event: DomainEvent,
  sessionId: SessionId,
  start: number,
  end: number,
): LaneSegment['kind'] | null {
  if (event.type !== 'session.observed' || event.payload.sessionId !== sessionId) return null
  const at = timeOf(event.at)
  if (at < start || at >= end) return null
  return event.payload.running ? 'running' : 'idle'
}

function appendSpanLaneSegments(segments: LaneSegment[], spans: readonly TimelineSpan[], topicId: string): void {
  for (const span of spans) {
    if (span.topicId !== topicId) continue
    if (span.kind !== 'blocked' && span.kind !== 'awaiting_approval') continue
    segments.push({ kind: span.kind, from: span.from, to: span.to })
  }
}

/** 第二节 mergeQueue：merge_ready 的任务按最后一次进入 merge_ready 的 seq；没有这条事件的排最后，按 taskId。 */
function mergeQueue(tasks: readonly Task[], orderedEvents: readonly DomainEvent[]): readonly TaskId[] {
  const ready = new Set(tasks.filter((task) => task.status === 'merge_ready').map((task) => task.taskId))
  const enteredAt = new Map<TaskId, number>()
  for (const event of orderedEvents) {
    if (event.type === 'task.status_changed' && event.payload.to === 'merge_ready' && ready.has(event.payload.taskId)) {
      enteredAt.set(event.payload.taskId, event.seq)
    }
  }
  return [...ready].sort((left, right) => {
    const l = enteredAt.get(left)
    const r = enteredAt.get(right)
    if (l !== undefined && r !== undefined) return l - r
    if (l !== undefined) return -1
    if (r !== undefined) return 1
    return compareText(left, right)
  })
}

export interface DeadlineDeps {
  readonly projectId: ProjectId
  readonly ports: Ports
  readonly store: PlanStore
}

export interface DeadlineCommand {
  setDeadline(planId: PlanId, deadline: string | null): Promise<{ readonly ok: boolean; readonly rev: number }>
}

export function createDeadlineCommand(deps: DeadlineDeps): DeadlineCommand {
  return {
    setDeadline: async (planId, deadline) => {
      const snapshot = await deps.store.snapshot()
      const plan = snapshot.plans.get(planId)
      if (plan === undefined) {
        throw new PlanCommandError('unknown_plan', `计划不存在：${planId}`)
      }
      if (plan.status === 'done' || plan.status === 'cancelled') {
        return { ok: false, rev: plan.rev }
      }
      if (deadline !== null && Number.isNaN(Date.parse(deadline))) {
        return { ok: false, rev: plan.rev }
      }
      const normalized = deadline === null ? null : new Date(deadline).toISOString()
      if ((plan.deadline ?? null) === normalized) {
        return { ok: true, rev: plan.rev }
      }
      const event: NewDomainEvent = {
        at: deps.ports.clock.now(),
        projectId: deps.projectId,
        type: 'plan.deadline_changed',
        actor: 'user',
        payload: { planId, rev: plan.rev + 1, deadline: normalized },
      }
      const written = await deps.ports.events.append([event])
      for (const item of written) deps.ports.publisher.publish(deps.projectId, { type: 'event', event: item })
      return { ok: true, rev: plan.rev + 1 }
    },
  }
}
