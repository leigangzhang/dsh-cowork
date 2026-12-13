/**
 * 调度器：一轮调度 = 收集 ready 集 → 过滤硬约束 → 排序 → 预留。纯函数，同一项目串行调用。
 *
 * 规则（tests/domains/plan/scheduler.test.mjs 的表格用例是规则的可执行版本，以用例为准）：
 *
 * 1. 只看计划 status=active 的任务；其他计划里 pending / ready 的任务记 `plan_inactive`。
 * 2. 候选 = status 为 pending 或 ready 的任务，其他状态的任务不出现在输出里。依赖不满足记
 *    `deps_unmet`（ready 任务的依赖被重新打开时也一样）；pending 任务依赖满足就晋升（进
 *    `promotions`），本轮按 ready 继续参与。
 *    依赖满足 = dependsOn 里每个任务 status=done，且所属 Feature 的每个依赖 Feature
 *    满足「status=done，或它的未取消任务至少一个且全部 done」。
 * 3. 对 ready 任务依次检查，命中第一条即记为跳过原因：
 *    `gate_pending`（gate=pending，或 risk=high 且 gate≠passed）→
 *    `blackout`（now 落在任一 blackoutWindows 内，按 utcOffsetMinutes 换算本地时间，左闭右开，可跨午夜）。
 * 4. 剩下的任务排序：关键路径长度降序 → 计划 priority 降序 → readySince 升序（本轮晋升的按 now）→
 *    taskId 升序。关键路径长度 = 1 + 依赖它的未完成任务（直接依赖，或所在 Feature 依赖它的 Feature）
 *    的最大关键路径长度。
 * 5. 按序逐个预留，检查（命中即跳过）：
 *    `feature_serial`（同一 Feature 有任务处于活跃状态，或本轮已预留）→
 *    `path_locked`（inScope 与未释放 assignment 的 lockedPaths 或本轮已预留的写集合相交；只读任务免检）→
 *    `no_slot`（未释放 assignment 数 + 本轮预留数 ≥ maxActiveTopics）。
 * 6. 输出：promotions 按 taskId 升序；reservations 按预留顺序；skipped 按 taskId 升序。
 */
import type {
  Assignment,
  Feature,
  FeatureId,
  IsoTime,
  Plan,
  RepoPath,
  RunParams,
  Task,
  TaskId,
  TopicId,
} from '../../protocol/index.js'
import { scopesOverlap } from './paths.js'

export interface SchedulerInput {
  readonly now: IsoTime
  readonly params: Pick<RunParams, 'maxActiveTopics' | 'blackoutWindows' | 'utcOffsetMinutes'>
  readonly plans: readonly Plan[]
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
}

const SKIP_REASONS = [
  'plan_inactive',
  'deps_unmet',
  'gate_pending',
  'blackout',
  'feature_serial',
  'path_locked',
  'no_slot',
] as const
export type SkipReason = (typeof SKIP_REASONS)[number]

export interface Reservation {
  readonly taskId: TaskId
  readonly featureId: FeatureId
  /** Feature 已绑定的主题；未绑定为 null，由路由器决定。 */
  readonly topicId: TopicId | null
  readonly lockedPaths: readonly RepoPath[]
}

export interface SchedulerDecision {
  readonly promotions: readonly TaskId[]
  readonly reservations: readonly Reservation[]
  readonly skipped: readonly { readonly taskId: TaskId; readonly reason: SkipReason }[]
}

const ACTIVE_TASK_STATUSES: ReadonlySet<Task['status']> = new Set([
  'reserved',
  'dispatched',
  'running',
  'reported',
  'in_review',
  'merge_ready',
])

const MINUTES_PER_DAY = 1440

/** 字符串比较，不依赖本地化设置，保证输出顺序确定。 */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** `HH:MM` 换成一天内的分钟数。 */
function clockMinutes(text: string): number {
  const [hours, minutes] = text.split(':')
  return Number(hours) * 60 + Number(minutes)
}

/** now 按运行参数的时区换算成本地时间后，是否落在任一禁开时段内（左闭右开，可跨午夜）。 */
function isBlackout(
  now: IsoTime,
  windows: RunParams['blackoutWindows'],
  utcOffsetMinutes: number,
): boolean {
  const epochMs = Date.parse(now)
  if (Number.isNaN(epochMs)) return false
  const shifted = Math.floor(epochMs / 60_000) + utcOffsetMinutes
  const localMinutes = ((shifted % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY
  return windows.some(({ from, to }) => {
    const start = clockMinutes(from)
    const end = clockMinutes(to)
    // 左闭右开区间 [start, end)；起止相同是空区间。
    if (start === end) return false
    return start < end
      ? localMinutes >= start && localMinutes < end
      : localMinutes >= start || localMinutes < end
  })
}

/** 未完成 = 既不是 done 也不是 cancelled。 */
function isUnfinished(task: Task): boolean {
  return task.status !== 'done' && task.status !== 'cancelled'
}

/**
 * 每个任务的关键路径长度：1 + 所有未完成下游任务（直接依赖本任务的，或所在 Feature
 * 依赖本任务所属 Feature 的）里最大的关键路径长度。
 */
function criticalPathLengths(
  tasks: readonly Task[],
  featureById: ReadonlyMap<FeatureId, Feature>,
  tasksByFeature: ReadonlyMap<FeatureId, readonly Task[]>,
): ReadonlyMap<TaskId, number> {
  const downstream = new Map<TaskId, Task[]>()
  const addDownstream = (upstreamId: TaskId, task: Task): void => {
    const list = downstream.get(upstreamId)
    if (list === undefined) downstream.set(upstreamId, [task])
    else list.push(task)
  }

  for (const task of tasks) {
    if (!isUnfinished(task)) continue
    for (const dependencyId of task.dependsOn) addDownstream(dependencyId, task)
    const feature = featureById.get(task.featureId)
    if (feature === undefined) continue
    for (const dependencyFeatureId of feature.dependsOn) {
      for (const upstream of tasksByFeature.get(dependencyFeatureId) ?? []) {
        addDownstream(upstream.taskId, task)
      }
    }
  }

  const memo = new Map<TaskId, number>()
  const visiting = new Set<TaskId>()
  const length = (taskId: TaskId): number => {
    const cached = memo.get(taskId)
    if (cached !== undefined) return cached
    // 依赖成环时按叶子处理，避免无限递归；计划校验会先拒绝环。
    if (visiting.has(taskId)) return 1
    visiting.add(taskId)
    let longest = 1
    for (const next of downstream.get(taskId) ?? []) {
      longest = Math.max(longest, 1 + length(next.taskId))
    }
    visiting.delete(taskId)
    memo.set(taskId, longest)
    return longest
  }

  const lengths = new Map<TaskId, number>()
  for (const task of tasks) lengths.set(task.taskId, length(task.taskId))
  return lengths
}

interface SchedulerIndex {
  readonly planById: ReadonlyMap<Plan['planId'], Plan>
  readonly featureById: ReadonlyMap<FeatureId, Feature>
  readonly taskById: ReadonlyMap<TaskId, Task>
  readonly tasksByFeature: ReadonlyMap<FeatureId, readonly Task[]>
}

interface ReadyTask {
  readonly task: Task
  readonly readyAt: IsoTime
}

interface SkippedTask {
  readonly taskId: TaskId
  readonly reason: SkipReason
}

function indexSchedulerInput(input: SchedulerInput): SchedulerIndex {
  const planById = new Map(input.plans.map((plan) => [plan.planId, plan]))
  const featureById = new Map(input.features.map((feature) => [feature.featureId, feature]))
  const taskById = new Map(input.tasks.map((task) => [task.taskId, task]))
  const tasksByFeature = new Map<FeatureId, Task[]>()
  for (const task of input.tasks) {
    const list = tasksByFeature.get(task.featureId)
    if (list === undefined) tasksByFeature.set(task.featureId, [task])
    else list.push(task)
  }
  return { planById, featureById, taskById, tasksByFeature }
}

function isFeatureSatisfied(featureId: FeatureId, index: SchedulerIndex): boolean {
  const feature = index.featureById.get(featureId)
  if (feature === undefined) return false
  if (feature.status === 'done') return true
  const liveTasks = (index.tasksByFeature.get(featureId) ?? []).filter((task) => task.status !== 'cancelled')
  return liveTasks.length > 0 && liveTasks.every((task) => task.status === 'done')
}

function dependenciesMet(task: Task, index: SchedulerIndex): boolean {
  if (!task.dependsOn.every((dependencyId) => index.taskById.get(dependencyId)?.status === 'done')) return false
  const feature = index.featureById.get(task.featureId)
  return feature === undefined || feature.dependsOn.every((featureId) => isFeatureSatisfied(featureId, index))
}

/** 收集本轮可参与调度的任务；依赖不满足的记 deps_unmet，pending 且满足的记晋升。 */
function collectReadyTasks(input: SchedulerInput, index: SchedulerIndex): {
  readonly promotions: TaskId[]
  readonly ready: ReadyTask[]
  readonly skipped: SkippedTask[]
} {
  const promotions: TaskId[] = []
  const skipped: SkippedTask[] = []
  const ready: ReadyTask[] = []

  for (const task of input.tasks) {
    if (task.status !== 'pending' && task.status !== 'ready') continue
    if (index.planById.get(task.planId)?.status !== 'active') {
      skipped.push({ taskId: task.taskId, reason: 'plan_inactive' })
      continue
    }
    if (!dependenciesMet(task, index)) {
      skipped.push({ taskId: task.taskId, reason: 'deps_unmet' })
      continue
    }
    if (task.status === 'pending') {
      // 晋升只记事实；后面即使是禁开时段也照常晋升（用例「禁开时段内不预留，但照常晋升」）。
      promotions.push(task.taskId)
      ready.push({ task, readyAt: input.now })
    } else {
      ready.push({ task, readyAt: task.readySince ?? input.now })
    }
  }

  return { promotions, ready, skipped }
}

function isGatePending(task: Task): boolean {
  return task.gate === 'pending' || (task.contract.risk === 'high' && task.gate !== 'passed')
}

/** 人工门与禁开时段都只在预留前过滤，不影响上面的晋升。 */
function filterCandidates(
  ready: readonly ReadyTask[],
  blackout: boolean,
  skipped: SkippedTask[],
): ReadyTask[] {
  const candidates: ReadyTask[] = []
  for (const entry of ready) {
    if (isGatePending(entry.task)) {
      skipped.push({ taskId: entry.task.taskId, reason: 'gate_pending' })
      continue
    }
    if (blackout) {
      skipped.push({ taskId: entry.task.taskId, reason: 'blackout' })
      continue
    }
    candidates.push(entry)
  }
  return candidates
}

function planPriority(task: Task, planById: ReadonlyMap<Plan['planId'], Plan>): number {
  return planById.get(task.planId)?.priority ?? 0
}

function compareCandidates(
  left: ReadyTask,
  right: ReadyTask,
  criticalPaths: ReadonlyMap<TaskId, number>,
  planById: ReadonlyMap<Plan['planId'], Plan>,
): number {
  return (criticalPaths.get(right.task.taskId) ?? 1) - (criticalPaths.get(left.task.taskId) ?? 1) ||
    planPriority(right.task, planById) - planPriority(left.task, planById) ||
    Date.parse(left.readyAt) - Date.parse(right.readyAt) ||
    compareText(left.task.taskId, right.task.taskId)
}

function sortCandidates(
  candidates: ReadyTask[],
  criticalPaths: ReadonlyMap<TaskId, number>,
  planById: ReadonlyMap<Plan['planId'], Plan>,
): void {
  candidates.sort((left, right) => compareCandidates(left, right, criticalPaths, planById))
}

function busyFeatureIds(tasks: readonly Task[]): Set<FeatureId> {
  const busy = new Set<FeatureId>()
  for (const task of tasks) {
    if (ACTIVE_TASK_STATUSES.has(task.status)) busy.add(task.featureId)
  }
  return busy
}

/** 按排序逐个预留；feature_serial → path_locked → no_slot，命中即跳过。 */
function reserveCandidates(
  candidates: readonly ReadyTask[],
  input: SchedulerInput,
  index: SchedulerIndex,
  skipped: SkippedTask[],
): Reservation[] {
  const activeAssignments = input.assignments.filter((assignment) => assignment.state !== 'released')
  const lockedPaths: RepoPath[] = activeAssignments.flatMap((assignment) => [...assignment.lockedPaths])
  const busyFeatures = busyFeatureIds(input.tasks)

  const reservations: Reservation[] = []
  const reservedFeatures = new Set<FeatureId>()
  const reservedPaths: RepoPath[] = []

  for (const { task } of candidates) {
    if (busyFeatures.has(task.featureId) || reservedFeatures.has(task.featureId)) {
      skipped.push({ taskId: task.taskId, reason: 'feature_serial' })
      continue
    }
    const scope = task.contract.inScope
    if (scope.length > 0 && scopesOverlap(scope, [...lockedPaths, ...reservedPaths])) {
      skipped.push({ taskId: task.taskId, reason: 'path_locked' })
      continue
    }
    if (activeAssignments.length + reservations.length >= input.params.maxActiveTopics) {
      skipped.push({ taskId: task.taskId, reason: 'no_slot' })
      continue
    }
    reservations.push({
      taskId: task.taskId,
      featureId: task.featureId,
      topicId: index.featureById.get(task.featureId)?.topicId ?? null,
      lockedPaths: [...scope],
    })
    reservedFeatures.add(task.featureId)
    reservedPaths.push(...scope)
  }

  return reservations
}

export function scheduleRound(input: SchedulerInput): SchedulerDecision {
  const index = indexSchedulerInput(input)
  const { promotions, ready, skipped } = collectReadyTasks(input, index)

  const blackout = isBlackout(input.now, input.params.blackoutWindows, input.params.utcOffsetMinutes)
  const candidates = filterCandidates(ready, blackout, skipped)

  const criticalPaths = criticalPathLengths(input.tasks, index.featureById, index.tasksByFeature)
  sortCandidates(candidates, criticalPaths, index.planById)
  const reservations = reserveCandidates(candidates, input, index, skipped)

  return {
    promotions: [...promotions].sort(compareText),
    reservations,
    skipped: [...skipped].sort((left, right) => compareText(left.taskId, right.taskId)),
  }
}
