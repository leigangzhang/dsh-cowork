/**
 * 计划可视化与运行观测（P3）：列表、甘特、DAG 的数据，以及计划 / 任务的观测值。全部是纯函数，输入是投影快照
 * （面板的本地投影或 GET /snapshot），不读事件日志；唯一的例外是 suspensionsFrom。规则以
 * tests/domains/plan/plan-observe.test.mjs（模块 plan-observe）和 tests/domains/plan/active-time.test.mjs（模块 active-time）为准。
 *
 * 一、活跃时间（模块 active-time）
 *  - suspensionsFrom(events)：type 为 host.suspended 的事件，按 seq 升序取 { from, to }；to ≤ from 的丢弃。
 *  - activeMinutes(from, to, suspensions)：[from, to) 的分钟数，减去与各 suspension 的重叠；suspension 之间
 *    互相重叠的部分只扣一次。to ≤ from 时为 0。不取整。
 *
 * 二、前驱（taskPredecessors，模块 plan-observe）：输入同一计划的 features、tasks（按计划顺序）。每个任务的前驱依次是：
 *  1. task.dependsOn 里存在于 tasks 的任务，via 'task'，按 dependsOn 顺序；
 *  2. 第 1 步里没有同 Feature 的任务时（任务是所属 Feature 的入口）：所属 Feature 的 dependsOn 里每个 Feature D
 *     （按顺序；D 不在 features 里的跳过），D 的末端任务 = D 的任务里没有被 D 内其他任务依赖的，按 tasks 顺序，via 'feature'；
 *     已在列表里的不重复。所属 Feature 不在 features 里时没有这一步。
 *  返回 Map，按 tasks 顺序每个任务一项（没有前驱为空数组）。
 *
 * 三、dagLayout({ features, tasks })：
 *  - edges：按 tasks 顺序、每个任务按前驱顺序，{ from: 前驱 taskId, to: taskId, via }。
 *  - layer：没有前驱为 0；否则 1 + 各前驱 layer 的最大值。
 *  - order：同一 layer 内按（所属 Feature 在 features 里的下标，任务在 tasks 里的下标）升序从 0 编号；Feature 不在 features
 *    里的排在该层最后。
 *  - nodes 按 tasks 顺序；layers = 最大 layer + 1，没有任务为 0。假设无环（plan-validate 已拒绝环）。
 *
 * 四、单个任务的观测（observePlan 的 tasks 一项）：该任务的 assignments = taskId 相同的，按 reservedAt 升序（同时刻保持输入顺序）。
 *  - dispatchedAt：其中最早的非 null dispatchedAt；没有为 null。
 *  - finishedAt：任务状态为 done 或 cancelled 时，最晚的非 null releasedAt；否则（或没有）为 null。
 *  - sessionId、topicId、lastProgressAt：最后一条 assignment 的；没有 assignment 为 null。
 *  - activeMinutes：每条 dispatchedAt 非 null 的 assignment 取 activeMinutes(dispatchedAt, releasedAt ?? now, suspensions)
 *    求和；没有这样的 assignment 为 null。轮换、重新派发之间的空档不计。
 *  - tokens：每条 tokensAtStart、tokensAtEnd 都非 null 的 assignment 取 max(0, end − start) 求和；没有这样的为 null。
 *  - estimateTokens = contract.estimate.tokens；estimateMinutes = taskEstimateMinutes(contract.estimate)（P8，1.8.0）；taskId、featureId、title、status、attempts 取任务的。
 *
 * 五、observePlan({ now, plan, features, tasks, assignments, suspensions })：只看 planId 等于 plan.planId 的 features、tasks，
 *  和 taskId 属于这些任务的 assignments。
 *  - tasks：每个任务一条（第四节），按 tasks 顺序。
 *  - counts：total；waiting = pending、ready；active = reserved、dispatched、running；review = reported、in_review、merge_ready；
 *    attention = blocked、suspect、replanning；done；cancelled。
 *  - tokensUsed：各任务 tokens 之和（null 计 0）。tokensEstimated：非 cancelled 任务的 estimateTokens 之和。
 *  - startedAt：各任务 dispatchedAt 的最早值；没有为 null。
 *  - activeMinutes：startedAt 为 null 时为 null；否则 activeMinutes(startedAt, end, suspensions)。计划 status 为 done 或 cancelled
 *    时 end = 各任务 finishedAt 的最晚值（都为 null 则 now），否则 end = now。
 *
 * 六、ganttLayout({ now, features, tasks, assignments })（模块 plan-observe）：每个任务一行，按 tasks 顺序。
 *  dispatchedAt、finishedAt 同第四节；dur = taskEstimateMinutes(contract.estimate) 分钟（P8 起规划器给了 minutes 就用它）。
 *  - done：bar = { kind: 'done', start: dispatchedAt, end: finishedAt ?? dispatchedAt }；dispatchedAt 为 null 时 bar = null。
 *  - cancelled：dispatchedAt 非 null 时 { kind: 'cancelled', start: dispatchedAt, end: finishedAt ?? dispatchedAt }，否则 null。
 *  - 其他状态、dispatchedAt 非 null：{ kind: 'active', start: dispatchedAt, end: now }。
 *  - 其他状态、没派发过：{ kind: 'estimated', start: s, end: s + dur }，s = max(now, 各前驱（第二节）的 expectedEnd)。
 *  - expectedEnd（每行都给）：done / cancelled = bar.end，bar 为 null 时为 null（作为前驱时不约束）；
 *    active = max(now, dispatchedAt + dur)；estimated = bar.end。
 *  - from：所有 bar.start 的最小值；to：所有 bar.end 和非 null expectedEnd 的最大值；没有任何 bar 时 from = to = now。
 *  已知简化：不模拟并发槽位和 Feature 内串行，只按依赖估位。时间都输出 ISO（toISOString）。
 */
import type {
  HostSuspension,
  Assignment,
  DomainEvent,
  Feature,
  FeatureId,
  IsoTime,
  Plan,
  SessionId,
  Task,
  TaskId,
  TaskEstimate,
  TaskStatus,
  TopicId,
} from '../../protocol/index.js'
import { SIZE_ESTIMATE_MINUTES } from '../../protocol/defaults.js'

const MINUTE_MS = 60_000

// ---------------------------------------------------------------------------
// 一、活跃时间
// ---------------------------------------------------------------------------

/** 宿主没有跑 tick 的一段时间（睡眠或卡住），左闭右开。 */
/** 同协议的 HostSuspension（P7 起面板投影里也有）。 */
export type Suspension = HostSuspension

export function suspensionsFrom(events: readonly DomainEvent[]): Suspension[] {
  const suspensions: Suspension[] = []
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) {
    if (event.type !== 'host.suspended') continue
    if (Date.parse(event.payload.to) <= Date.parse(event.payload.from)) continue
    suspensions.push({ from: event.payload.from, to: event.payload.to })
  }
  return suspensions
}

export function activeMinutes(from: IsoTime, to: IsoTime, suspensions: readonly Suspension[]): number {
  const start = Date.parse(from)
  const end = Date.parse(to)
  if (end <= start) return 0

  // 先把每段睡眠裁到区间内，再合并重叠区间，保证同一段时间只扣一次。
  const overlaps = suspensions
    .map((suspension) => ({
      start: Math.max(start, Date.parse(suspension.from)),
      end: Math.min(end, Date.parse(suspension.to)),
    }))
    .filter((overlap) => overlap.end > overlap.start)
    .sort((left, right) => left.start - right.start)

  let suspended = 0
  let mergedStart = Number.NEGATIVE_INFINITY
  let mergedEnd = Number.NEGATIVE_INFINITY
  for (const overlap of overlaps) {
    if (overlap.start > mergedEnd) {
      if (mergedEnd > mergedStart) suspended += mergedEnd - mergedStart
      mergedStart = overlap.start
      mergedEnd = overlap.end
    } else if (overlap.end > mergedEnd) {
      mergedEnd = overlap.end
    }
  }
  if (mergedEnd > mergedStart) suspended += mergedEnd - mergedStart
  return (end - start - suspended) / MINUTE_MS
}

// ---------------------------------------------------------------------------
// 二、前驱；三、DAG
// ---------------------------------------------------------------------------

export interface Predecessor {
  readonly taskId: TaskId
  /** task：任务自己的 dependsOn；feature：经所属 Feature 的依赖接到上游 Feature 的末端任务。 */
  readonly via: 'task' | 'feature'
}

export interface PlanShape {
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
}

/** 记录每个 Feature 内部被同 Feature 任务依赖的任务，用于算末端任务。 */
function collectDependedWithinFeature(
  tasks: readonly Task[],
  tasksById: ReadonlyMap<TaskId, Task>,
): Map<FeatureId, Set<TaskId>> {
  const dependedWithinFeature = new Map<FeatureId, Set<TaskId>>()
  for (const task of tasks) {
    const depended = dependedWithinFeature.get(task.featureId) ?? new Set<TaskId>()
    for (const dependency of task.dependsOn) {
      const upstream = tasksById.get(dependency)
      if (upstream !== undefined && upstream.featureId === task.featureId) depended.add(dependency)
    }
    dependedWithinFeature.set(task.featureId, depended)
  }
  return dependedWithinFeature
}

/** Feature 的末端任务：本 Feature 的任务里，没有被同 Feature 的其他任务依赖的，按任务顺序。 */
function featureEndpointTasks(
  features: readonly Feature[],
  tasks: readonly Task[],
  dependedWithinFeature: ReadonlyMap<FeatureId, ReadonlySet<TaskId>>,
): Map<FeatureId, TaskId[]> {
  const endpointsByFeature = new Map<FeatureId, TaskId[]>()
  for (const feature of features) endpointsByFeature.set(feature.featureId, [])
  for (const task of tasks) {
    const endpoints = endpointsByFeature.get(task.featureId)
    if (endpoints === undefined) continue
    if (dependedWithinFeature.get(task.featureId)?.has(task.taskId) === true) continue
    endpoints.push(task.taskId)
  }
  return endpointsByFeature
}

/** 任务是所属 Feature 的入口时，上游 Feature 的末端任务（未去重）。 */
function featureEntryPredecessors(
  task: Task,
  featuresById: ReadonlyMap<FeatureId, Feature>,
  endpointsByFeature: ReadonlyMap<FeatureId, readonly TaskId[]>,
): Predecessor[] {
  const feature = featuresById.get(task.featureId)
  if (feature === undefined) return []
  const list: Predecessor[] = []
  for (const upstreamId of feature.dependsOn) {
    if (!featuresById.has(upstreamId)) continue
    for (const endpoint of endpointsByFeature.get(upstreamId) ?? []) {
      list.push({ taskId: endpoint, via: 'feature' })
    }
  }
  return list
}

/** 任务自己的 dependsOn 里存在于 tasks 的前驱，按 dependsOn 顺序。 */
function taskDependencyPredecessors(
  task: Task,
  tasksById: ReadonlyMap<TaskId, Task>,
): Predecessor[] {
  return task.dependsOn
    .filter((dependency) => tasksById.has(dependency))
    .map((dependency) => ({ taskId: dependency, via: 'task' as const }))
}

export function taskPredecessors(input: PlanShape): Map<TaskId, readonly Predecessor[]> {
  const { features, tasks } = input
  const tasksById = new Map(tasks.map((task) => [task.taskId, task]))
  const featuresById = new Map(features.map((feature) => [feature.featureId, feature]))
  const endpointsByFeature = featureEndpointTasks(
    features,
    tasks,
    collectDependedWithinFeature(tasks, tasksById),
  )

  const predecessors = new Map<TaskId, readonly Predecessor[]>()
  for (const task of tasks) {
    const list = taskDependencyPredecessors(task, tasksById)
    const seen = new Set(list.map((predecessor) => predecessor.taskId))

    // 没有同 Feature 的任务前驱时，本任务是 Feature 入口，接上游 Feature 的末端任务。
    const hasSameFeaturePredecessor = list.some(
      (predecessor) => tasksById.get(predecessor.taskId)?.featureId === task.featureId,
    )
    if (!hasSameFeaturePredecessor) {
      for (const predecessor of featureEntryPredecessors(task, featuresById, endpointsByFeature)) {
        if (seen.has(predecessor.taskId)) continue
        list.push(predecessor)
        seen.add(predecessor.taskId)
      }
    }
    predecessors.set(task.taskId, list)
  }
  return predecessors
}

export interface DagNode {
  readonly taskId: TaskId
  readonly featureId: FeatureId
  readonly layer: number
  readonly order: number
}

export interface DagEdge {
  readonly from: TaskId
  readonly to: TaskId
  readonly via: Predecessor['via']
}

export interface DagLayout {
  readonly nodes: readonly DagNode[]
  readonly edges: readonly DagEdge[]
  readonly layers: number
}

export function dagLayout(input: PlanShape): DagLayout {
  const { features, tasks } = input
  const predecessors = taskPredecessors(input)

  const layersByTaskId = new Map<TaskId, number>()
  const layerOf = (taskId: TaskId): number => {
    const cached = layersByTaskId.get(taskId)
    if (cached !== undefined) return cached
    let layer = 0
    for (const predecessor of predecessors.get(taskId) ?? []) {
      layer = Math.max(layer, layerOf(predecessor.taskId) + 1)
    }
    layersByTaskId.set(taskId, layer)
    return layer
  }

  const featureOrder = new Map(features.map((feature, index) => [feature.featureId, index]))
  const featureIdByTaskId = new Map(tasks.map((task) => [task.taskId, task.featureId]))
  const taskOrder = new Map(tasks.map((task, index) => [task.taskId, index]))
  const byLayer = new Map<number, TaskId[]>()
  for (const task of tasks) {
    const layer = layerOf(task.taskId)
    const group = byLayer.get(layer) ?? []
    group.push(task.taskId)
    byLayer.set(layer, group)
  }

  /** 同层排序：先 Feature 下标，未知 Feature 排最后；再任务下标。 */
  const featureIndex = (taskId: TaskId): number =>
    featureOrder.get(featureIdByTaskId.get(taskId) ?? '') ?? features.length
  const orderByTaskId = new Map<TaskId, number>()
  for (const group of byLayer.values()) {
    group.sort((left, right) =>
      featureIndex(left) - featureIndex(right) || (taskOrder.get(left) ?? 0) - (taskOrder.get(right) ?? 0),
    )
    group.forEach((taskId, index) => orderByTaskId.set(taskId, index))
  }

  const nodes: DagNode[] = tasks.map((task) => ({
    taskId: task.taskId,
    featureId: task.featureId,
    layer: layerOf(task.taskId),
    order: orderByTaskId.get(task.taskId) ?? 0,
  }))
  const edges: DagEdge[] = []
  for (const task of tasks) {
    for (const predecessor of predecessors.get(task.taskId) ?? []) {
      edges.push({ from: predecessor.taskId, to: task.taskId, via: predecessor.via })
    }
  }

  let layers = 0
  for (const node of nodes) layers = Math.max(layers, node.layer + 1)
  return { nodes, edges, layers }
}

// ---------------------------------------------------------------------------
// 四、五、运行观测
// ---------------------------------------------------------------------------

export interface TaskObservation {
  readonly taskId: TaskId
  readonly featureId: FeatureId
  readonly title: string
  readonly status: TaskStatus
  readonly attempts: number
  readonly sessionId: SessionId | null
  readonly topicId: TopicId | null
  readonly dispatchedAt: IsoTime | null
  readonly finishedAt: IsoTime | null
  readonly lastProgressAt: IsoTime | null
  readonly activeMinutes: number | null
  readonly tokens: number | null
  readonly estimateTokens: number
  /** P8（1.8.0）：分钟估时，见 taskEstimateMinutes。 */
  readonly estimateMinutes: number
}

/** P8（1.8.0）：任务的分钟估时 = estimate.minutes（有值时）?? SIZE_ESTIMATE_MINUTES[size]。 */
export function taskEstimateMinutes(estimate: TaskEstimate): number {
  return estimate.minutes ?? SIZE_ESTIMATE_MINUTES[estimate.size]
}

export interface PlanCounts {
  readonly total: number
  readonly waiting: number
  readonly active: number
  readonly review: number
  readonly attention: number
  readonly done: number
  readonly cancelled: number
}

export interface PlanObservation {
  readonly planId: Plan['planId']
  readonly counts: PlanCounts
  readonly tokensUsed: number
  readonly tokensEstimated: number
  readonly startedAt: IsoTime | null
  readonly activeMinutes: number | null
  readonly tasks: readonly TaskObservation[]
}

export interface ObservePlanInput {
  readonly now: IsoTime
  readonly plan: Plan
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly suspensions: readonly Suspension[]
}

interface TaskTiming {
  readonly assignments: readonly Assignment[]
  readonly dispatchedAt: IsoTime | null
  readonly finishedAt: IsoTime | null
  readonly last: Assignment | null
}

/** 第四节：任务的 assignment 按 reservedAt 升序（同时刻保持输入顺序），以及最早派发 / 最晚完成时间。 */
function taskTiming(task: Task, assignments: readonly Assignment[]): TaskTiming {
  const own = assignments
    .filter((assignment) => assignment.taskId === task.taskId)
    .sort((left, right) => Date.parse(left.reservedAt) - Date.parse(right.reservedAt))

  let dispatchedAt: IsoTime | null = null
  let finishedAt: IsoTime | null = null
  const finished = task.status === 'done' || task.status === 'cancelled'
  for (const assignment of own) {
    if (
      assignment.dispatchedAt !== null
      && (dispatchedAt === null || Date.parse(assignment.dispatchedAt) < Date.parse(dispatchedAt))
    ) {
      dispatchedAt = assignment.dispatchedAt
    }
    if (
      finished && assignment.releasedAt !== null
      && (finishedAt === null || Date.parse(assignment.releasedAt) > Date.parse(finishedAt))
    ) {
      finishedAt = assignment.releasedAt
    }
  }
  return { assignments: own, dispatchedAt, finishedAt, last: own.at(-1) ?? null }
}

type TaskCountKey = Exclude<keyof PlanCounts, 'total'>
type MutablePlanCounts = { -readonly [K in keyof PlanCounts]: number }

/** 任务状态到 counts 分组的映射；每个状态恰好落在一组。 */
const COUNT_KEY_BY_STATUS: Record<TaskStatus, TaskCountKey> = {
  pending: 'waiting',
  ready: 'waiting',
  reserved: 'active',
  dispatched: 'active',
  running: 'active',
  reported: 'review',
  in_review: 'review',
  merge_ready: 'review',
  blocked: 'attention',
  suspect: 'attention',
  replanning: 'attention',
  done: 'done',
  cancelled: 'cancelled',
}

function countTaskStatus(counts: MutablePlanCounts, status: TaskStatus): void {
  counts[COUNT_KEY_BY_STATUS[status]] += 1
}

/** 第四节：各 assignment 的活跃分钟之和；没有派发过的 assignment 时为 null。 */
function assignmentsActiveMinutes(
  assignments: readonly Assignment[],
  now: IsoTime,
  suspensions: readonly Suspension[],
): number | null {
  let total: number | null = null
  for (const assignment of assignments) {
    if (assignment.dispatchedAt === null) continue
    total = (total ?? 0) + activeMinutes(assignment.dispatchedAt, assignment.releasedAt ?? now, suspensions)
  }
  return total
}

/** 第四节：tokensAtStart / tokensAtEnd 都齐全的 assignment 的 token 差之和；没有这样的为 null。 */
function assignmentsTokens(assignments: readonly Assignment[]): number | null {
  let total: number | null = null
  for (const assignment of assignments) {
    if (assignment.tokensAtStart === null || assignment.tokensAtEnd === null) continue
    total = (total ?? 0) + Math.max(0, assignment.tokensAtEnd - assignment.tokensAtStart)
  }
  return total
}

function earliestTime(current: IsoTime | null, candidate: IsoTime | null): IsoTime | null {
  if (current === null) return candidate
  if (candidate === null) return current
  return Date.parse(candidate) < Date.parse(current) ? candidate : current
}

/** done / cancelled 计划：各任务最晚的 finishedAt；都没有时用 now。 */
function latestFinishedAt(observations: readonly TaskObservation[], now: IsoTime): IsoTime {
  let latest: IsoTime | null = null
  for (const observation of observations) {
    if (observation.finishedAt === null) continue
    if (latest === null || Date.parse(observation.finishedAt) > Date.parse(latest)) {
      latest = observation.finishedAt
    }
  }
  return latest ?? now
}

export function observePlan(input: ObservePlanInput): PlanObservation {
  const planId = input.plan.planId
  const tasks = input.tasks.filter((task) => task.planId === planId)
  const taskIds = new Set(tasks.map((task) => task.taskId))
  const assignments = input.assignments.filter((assignment) => taskIds.has(assignment.taskId))

  const counts: MutablePlanCounts = {
    total: tasks.length,
    waiting: 0,
    active: 0,
    review: 0,
    attention: 0,
    done: 0,
    cancelled: 0,
  }
  let tokensUsed = 0
  let tokensEstimated = 0
  let startedAt: IsoTime | null = null

  const observedTasks: TaskObservation[] = tasks.map((task) => {
    const timing = taskTiming(task, assignments)
    const active = assignmentsActiveMinutes(timing.assignments, input.now, input.suspensions)
    const tokens = assignmentsTokens(timing.assignments)

    countTaskStatus(counts, task.status)
    tokensUsed += tokens ?? 0
    if (task.status !== 'cancelled') tokensEstimated += task.contract.estimate.tokens
    startedAt = earliestTime(startedAt, timing.dispatchedAt)

    return {
      taskId: task.taskId,
      featureId: task.featureId,
      title: task.title,
      status: task.status,
      attempts: task.attempts,
      sessionId: timing.last?.sessionId ?? null,
      topicId: timing.last?.topicId ?? null,
      dispatchedAt: timing.dispatchedAt,
      finishedAt: timing.finishedAt,
      lastProgressAt: timing.last?.lastProgressAt ?? null,
      activeMinutes: active,
      tokens,
      estimateTokens: task.contract.estimate.tokens,
      estimateMinutes: taskEstimateMinutes(task.contract.estimate),
    }
  })

  let activeMinutesTotal: number | null = null
  if (startedAt !== null) {
    const end =
      input.plan.status === 'done' || input.plan.status === 'cancelled'
        ? latestFinishedAt(observedTasks, input.now)
        : input.now
    activeMinutesTotal = activeMinutes(startedAt, end, input.suspensions)
  }

  return {
    planId,
    counts,
    tokensUsed,
    tokensEstimated,
    startedAt,
    activeMinutes: activeMinutesTotal,
    tasks: observedTasks,
  }
}

// ---------------------------------------------------------------------------
// 六、甘特
// ---------------------------------------------------------------------------

export interface GanttBar {
  readonly kind: 'done' | 'cancelled' | 'active' | 'estimated'
  readonly start: IsoTime
  readonly end: IsoTime
}

export interface GanttRow {
  readonly taskId: TaskId
  readonly featureId: FeatureId
  readonly title: string
  readonly status: TaskStatus
  readonly bar: GanttBar | null
  readonly expectedEnd: IsoTime | null
}

export interface GanttLayout {
  readonly from: IsoTime
  readonly to: IsoTime
  readonly rows: readonly GanttRow[]
}

export interface GanttInput extends PlanShape {
  readonly now: IsoTime
  readonly assignments: readonly Assignment[]
}

function isoFromMs(ms: number): IsoTime {
  return new Date(ms).toISOString()
}

interface GanttComputed {
  readonly bar: GanttBar | null
  readonly expectedEnd: IsoTime | null
}

interface GanttContext {
  readonly now: IsoTime
  readonly assignments: readonly Assignment[]
  readonly predecessors: ReadonlyMap<TaskId, readonly Predecessor[]>
  readonly tasksById: ReadonlyMap<TaskId, Task>
  readonly computedByTaskId: Map<TaskId, GanttComputed>
}

type GanttComputer = (task: Task) => GanttComputed

function taskDurationMs(task: Task): number {
  return taskEstimateMinutes(task.contract.estimate) * MINUTE_MS
}

function completedTaskComputation(status: 'done' | 'cancelled', timing: TaskTiming): GanttComputed {
  const start = timing.dispatchedAt
  const end = start === null ? null : timing.finishedAt ?? start
  return {
    bar: start === null || end === null ? null : { kind: status, start, end },
    expectedEnd: end,
  }
}

function activeTaskComputation(dispatchedAt: IsoTime, task: Task, now: IsoTime): GanttComputed {
  return {
    bar: { kind: 'active', start: dispatchedAt, end: now },
    expectedEnd: isoFromMs(Math.max(Date.parse(now), Date.parse(dispatchedAt) + taskDurationMs(task))),
  }
}

/** 没派发过：从现在和各前驱的 expectedEnd 里取最晚，再加估时。 */
function estimatedTaskComputation(context: GanttContext, task: Task, compute: GanttComputer): GanttComputed {
  let start = Date.parse(context.now)
  for (const predecessor of context.predecessors.get(task.taskId) ?? []) {
    const upstream = context.tasksById.get(predecessor.taskId)
    if (upstream === undefined) continue
    const upstreamEnd = compute(upstream).expectedEnd
    if (upstreamEnd !== null) start = Math.max(start, Date.parse(upstreamEnd))
  }
  const end = start + taskDurationMs(task)
  return {
    bar: { kind: 'estimated', start: isoFromMs(start), end: isoFromMs(end) },
    expectedEnd: isoFromMs(end),
  }
}

function computeGanttTask(context: GanttContext, task: Task, compute: GanttComputer): GanttComputed {
  const timing = taskTiming(task, context.assignments)
  if (task.status === 'done' || task.status === 'cancelled') return completedTaskComputation(task.status, timing)
  if (timing.dispatchedAt !== null) return activeTaskComputation(timing.dispatchedAt, task, context.now)
  return estimatedTaskComputation(context, task, compute)
}

function minTime(current: number | null, candidate: IsoTime): number {
  const parsed = Date.parse(candidate)
  return current === null ? parsed : Math.min(current, parsed)
}

function maxTime(current: number | null, candidate: IsoTime): number {
  const parsed = Date.parse(candidate)
  return current === null ? parsed : Math.max(current, parsed)
}

/** 所有 bar.start 的最小值、bar.end 与 expectedEnd 的最大值；没有任何 bar 时 from = to = now。 */
function ganttBounds(rows: readonly GanttRow[], now: IsoTime): Pick<GanttLayout, 'from' | 'to'> {
  let from: number | null = null
  let to: number | null = null
  for (const row of rows) {
    if (row.bar !== null) {
      from = minTime(from, row.bar.start)
      to = maxTime(to, row.bar.end)
    }
    if (row.expectedEnd !== null) to = maxTime(to, row.expectedEnd)
  }

  if (from === null || to === null) return { from: now, to: now }
  return { from: isoFromMs(from), to: isoFromMs(to) }
}

export function ganttLayout(input: GanttInput): GanttLayout {
  const context: GanttContext = {
    now: input.now,
    assignments: input.assignments,
    predecessors: taskPredecessors(input),
    tasksById: new Map(input.tasks.map((task) => [task.taskId, task])),
    computedByTaskId: new Map<TaskId, GanttComputed>(),
  }

  // 估位依赖前驱的 expectedEnd，按需要递归算（任务顺序不一定是拓扑序）。
  const compute: GanttComputer = (task) => {
    const cached = context.computedByTaskId.get(task.taskId)
    if (cached !== undefined) return cached
    const result = computeGanttTask(context, task, compute)
    context.computedByTaskId.set(task.taskId, result)
    return result
  }

  const rows: GanttRow[] = input.tasks.map((task) => {
    const result = compute(task)
    return {
      taskId: task.taskId,
      featureId: task.featureId,
      title: task.title,
      status: task.status,
      bar: result.bar,
      expectedEnd: result.expectedEnd,
    }
  })

  return { ...ganttBounds(rows, input.now), rows }
}
