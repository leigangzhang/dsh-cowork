/**
 * 计划草稿的确定性校验。纯函数；规则以 tests/domains/plan/plan-validate.test.mjs 的用例为准。
 *
 * 问题按 {@link PLAN_ISSUE_ORDER} 的顺序输出；同一类问题按 taskIds 的第一个元素升序（空列表排最前）。
 * 每条问题的 taskIds 自身升序。message 是给人看的，不在用例里比较。
 *
 * | code | 级别 | 规则 | taskIds |
 * |---|---|---|---|
 * | duplicate_id | error | featureId 或 taskId 在草稿里出现多于一次；每个重复的 id 一条 | 重复的 taskId；Feature 重复时为 [] |
 * | unknown_feature | error | 任务的 featureId 不在 features 里 | [该任务] |
 * | unknown_dependency | error | 任务 dependsOn 的 taskId 不存在（每个任务一条）；Feature dependsOn 的 featureId 不存在（每个 Feature 一条） | [该任务]；Feature 为 [] |
 * | cycle | error | 任务依赖图有环。图的边：任务 dependsOn；以及 Feature 依赖展开——Feature X 依赖 Y，则 X 的每个任务依赖 Y 的每个任务。不存在的端点忽略。整份计划只出一条 | 所有处在环上的任务（含自依赖） |
 * | glob_in_scope | error | 任务的 inScope 或 outOfScope 含 `*`、`?`、`[`、`]`（每个任务一条）；Feature 的 ownedScope 含 glob（每个 Feature 一条） | [该任务]；Feature 为 [] |
 * | too_many_tasks | error | 任务数 > PLAN_MAX_TASKS | [] |
 * | path_missing | warning | 任务 inScope 里有路径既不存在、其父目录也不存在（以 `/` 结尾的目录路径只看自己；含 glob 的路径不查）。根目录下的文件父目录视为存在。每个任务一条 | [该任务] |
 * | scope_overlap | warning | 两个任务可能并行（不同 Feature，且在依赖图里互不可达）而 inScope 相交（只读任务不算）。每对一条 | [两个任务] |
 * | high_risk_gate | warning | risk=high 的任务会强制人工门。每个任务一条 | [该任务] |
 *
 * 有 error 时拒绝入库；只有 warning 时入库，scope_overlap 的两方由调度器的路径锁自然串行。
 */
import {
  PLAN_MAX_TASKS,
  type PlanDraft,
  type PlanIssue,
  type RepoPath,
  type TaskDraft,
  type TaskId,
} from '../../protocol/index.js'
import { hasGlob, scopesOverlap } from './paths.js'

export const PLAN_ISSUE_ORDER: readonly PlanIssue['code'][] = [
  'duplicate_id',
  'unknown_feature',
  'unknown_dependency',
  'cycle',
  'glob_in_scope',
  'too_many_tasks',
  'path_missing',
  'scope_overlap',
  'high_risk_gate',
]

export interface ValidationContext {
  /** 仓库里是否存在该路径；目录以 `/` 结尾传入。 */
  readonly pathExists: (path: RepoPath) => boolean
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sortedTaskIds(ids: readonly TaskId[]): TaskId[] {
  return [...new Set(ids)].sort(compareText)
}

/** 同类问题按 taskIds 首元素升序（空列表最前），再用完整列表保证顺序确定。 */
function compareIssues(left: PlanIssue, right: PlanIssue): number {
  const leftFirst = left.taskIds[0] ?? ''
  const rightFirst = right.taskIds[0] ?? ''
  if (leftFirst !== rightFirst) return compareText(leftFirst, rightFirst)
  const length = Math.min(left.taskIds.length, right.taskIds.length)
  for (let index = 0; index < length; index++) {
    const compared = compareText(left.taskIds[index] as string, right.taskIds[index] as string)
    if (compared !== 0) return compared
  }
  return left.taskIds.length - right.taskIds.length
}

function makeIssue(
  code: PlanIssue['code'],
  message: string,
  taskIds: readonly TaskId[] = [],
): PlanIssue {
  const severity = code === 'path_missing' || code === 'scope_overlap' || code === 'high_risk_gate'
    ? 'warning'
    : 'error'
  return { severity, code, message, taskIds: sortedTaskIds(taskIds) }
}

function pushIssue(
  buckets: Map<PlanIssue['code'], PlanIssue[]>,
  code: PlanIssue['code'],
  message: string,
  taskIds: readonly TaskId[] = [],
): void {
  const bucket = buckets.get(code)
  if (bucket === undefined) buckets.set(code, [makeIssue(code, message, taskIds)])
  else bucket.push(makeIssue(code, message, taskIds))
}

/** 路径或它的父目录是否存在；根目录下的文件名把父目录视为存在。 */
function pathPresent(path: RepoPath, context: ValidationContext): boolean {
  if (path.endsWith('/')) return context.pathExists(path)
  const slash = path.lastIndexOf('/')
  if (slash < 0) return true
  return context.pathExists(`${path.slice(0, slash)}/`)
}

function groupTasksByFeature(tasks: readonly TaskDraft[]): ReadonlyMap<string, readonly TaskDraft[]> {
  const tasksByFeature = new Map<string, TaskDraft[]>()
  for (const task of tasks) {
    const list = tasksByFeature.get(task.featureId)
    if (list === undefined) tasksByFeature.set(task.featureId, [task])
    else list.push(task)
  }
  return tasksByFeature
}

function linkTaskDependencies(
  tasks: readonly TaskDraft[],
  taskIds: ReadonlySet<TaskId>,
  addEdge: (from: TaskId, to: TaskId) => void,
): void {
  for (const task of tasks) {
    for (const dependencyId of task.dependsOn) {
      if (taskIds.has(dependencyId)) addEdge(task.taskId, dependencyId)
    }
  }
}

function linkFeatureDependencies(
  features: readonly PlanDraft['features'][number][],
  tasksByFeature: ReadonlyMap<string, readonly TaskDraft[]>,
  addEdge: (from: TaskId, to: TaskId) => void,
): void {
  for (const feature of features) {
    const dependents = tasksByFeature.get(feature.featureId) ?? []
    for (const dependencyFeatureId of feature.dependsOn) {
      const dependencies = tasksByFeature.get(dependencyFeatureId) ?? []
      for (const dependent of dependents) {
        for (const dependency of dependencies) addEdge(dependent.taskId, dependency.taskId)
      }
    }
  }
}

/** 任务依赖图：任务 dependsOn，加上 Feature 依赖展开后的任务→任务边。缺失端点忽略。 */
function buildDependencyGraph(draft: PlanDraft): ReadonlyMap<TaskId, ReadonlySet<TaskId>> {
  const taskIds = new Set(draft.tasks.map((task) => task.taskId))
  const edges = new Map<TaskId, Set<TaskId>>()
  const addEdge = (from: TaskId, to: TaskId): void => {
    const targets = edges.get(from)
    if (targets === undefined) edges.set(from, new Set([to]))
    else targets.add(to)
  }

  linkTaskDependencies(draft.tasks, taskIds, addEdge)
  linkFeatureDependencies(draft.features, groupTasksByFeature(draft.tasks), addEdge)
  return edges
}

/** 从每个任务出发能到达的任务集合（成环时包含自身）。 */
function reachability(
  edges: ReadonlyMap<TaskId, ReadonlySet<TaskId>>,
): ReadonlyMap<TaskId, ReadonlySet<TaskId>> {
  const reachable = new Map<TaskId, ReadonlySet<TaskId>>()
  for (const start of edges.keys()) {
    const seen = new Set<TaskId>()
    const stack = [...(edges.get(start) ?? [])]
    while (stack.length > 0) {
      const current = stack.pop() as TaskId
      if (seen.has(current)) continue
      seen.add(current)
      for (const next of edges.get(current) ?? []) {
        if (!seen.has(next)) stack.push(next)
      }
    }
    reachable.set(start, seen)
  }
  return reachable
}

type IssueBuckets = Map<PlanIssue['code'], PlanIssue[]>

function checkDuplicateIds(draft: PlanDraft, buckets: IssueBuckets): void {
  const featureCounts = new Map<string, number>()
  for (const feature of draft.features) {
    featureCounts.set(feature.featureId, (featureCounts.get(feature.featureId) ?? 0) + 1)
  }
  for (const [featureId, count] of featureCounts) {
    if (count > 1) pushIssue(buckets, 'duplicate_id', `Feature id 重复 ${count} 次：${featureId}`)
  }
  const taskCounts = new Map<string, number>()
  for (const task of draft.tasks) {
    taskCounts.set(task.taskId, (taskCounts.get(task.taskId) ?? 0) + 1)
  }
  for (const [taskId, count] of taskCounts) {
    if (count > 1) pushIssue(buckets, 'duplicate_id', `任务 id 重复 ${count} 次：${taskId}`, [taskId])
  }
}

function checkUnknownReferences(draft: PlanDraft, buckets: IssueBuckets): void {
  const featureIds = new Set(draft.features.map((feature) => feature.featureId))
  const taskIds = new Set(draft.tasks.map((task) => task.taskId))

  for (const task of draft.tasks) {
    if (!featureIds.has(task.featureId)) {
      pushIssue(buckets, 'unknown_feature', `任务 ${task.taskId} 指向不存在的 Feature：${task.featureId}`, [task.taskId])
    }
  }
  for (const task of draft.tasks) {
    const unknown = task.dependsOn.filter((dependencyId) => !taskIds.has(dependencyId))
    if (unknown.length > 0) {
      pushIssue(buckets, 'unknown_dependency', `任务 ${task.taskId} 依赖不存在的任务：${unknown.join('、')}`, [task.taskId])
    }
  }
  for (const feature of draft.features) {
    const unknown = feature.dependsOn.filter((dependencyId) => !featureIds.has(dependencyId))
    if (unknown.length > 0) {
      pushIssue(buckets, 'unknown_dependency', `Feature ${feature.featureId} 依赖不存在的 Feature：${unknown.join('、')}`)
    }
  }
}

function checkCycles(
  taskIds: ReadonlySet<TaskId>,
  reachable: ReadonlyMap<TaskId, ReadonlySet<TaskId>>,
  buckets: IssueBuckets,
): void {
  const cyclic = [...taskIds].filter((taskId) => reachable.get(taskId)?.has(taskId) === true).sort(compareText)
  if (cyclic.length > 0) {
    pushIssue(buckets, 'cycle', `任务依赖成环：${cyclic.join('、')}`, cyclic)
  }
}

function checkGlobs(draft: PlanDraft, buckets: IssueBuckets): void {
  for (const task of draft.tasks) {
    if (task.contract.inScope.some(hasGlob) || task.contract.outOfScope.some(hasGlob)) {
      pushIssue(buckets, 'glob_in_scope', `任务 ${task.taskId} 的写集合含 glob`, [task.taskId])
    }
  }
  for (const feature of draft.features) {
    if (feature.ownedScope.some(hasGlob)) {
      pushIssue(buckets, 'glob_in_scope', `Feature ${feature.featureId} 的 ownedScope 含 glob`)
    }
  }
}

function checkPathExistence(draft: PlanDraft, context: ValidationContext, buckets: IssueBuckets): void {
  for (const task of draft.tasks) {
    const missing = task.contract.inScope.filter((path) => !hasGlob(path) && !pathPresent(path, context))
    if (missing.length > 0) {
      pushIssue(buckets, 'path_missing', `任务 ${task.taskId} 的 inScope 路径不存在：${missing.join('、')}`, [task.taskId])
    }
  }
}

function overlapCandidate(leftTask: TaskDraft, rightTask: TaskDraft): boolean {
  if (leftTask.featureId === rightTask.featureId) return false
  if (leftTask.contract.inScope.length === 0 || rightTask.contract.inScope.length === 0) return false
  return scopesOverlap(leftTask.contract.inScope, rightTask.contract.inScope)
}

function reachableEitherWay(
  leftTask: TaskDraft,
  rightTask: TaskDraft,
  reachable: ReadonlyMap<TaskId, ReadonlySet<TaskId>>,
): boolean {
  const leftReachesRight = reachable.get(leftTask.taskId)?.has(rightTask.taskId) === true
  const rightReachesLeft = reachable.get(rightTask.taskId)?.has(leftTask.taskId) === true
  return leftReachesRight || rightReachesLeft
}

function checkScopeOverlaps(
  draft: PlanDraft,
  reachable: ReadonlyMap<TaskId, ReadonlySet<TaskId>>,
  buckets: IssueBuckets,
): void {
  for (let left = 0; left < draft.tasks.length; left++) {
    const leftTask = draft.tasks[left] as TaskDraft
    for (let right = left + 1; right < draft.tasks.length; right++) {
      const rightTask = draft.tasks[right] as TaskDraft
      if (!overlapCandidate(leftTask, rightTask)) continue
      if (reachableEitherWay(leftTask, rightTask, reachable)) continue
      pushIssue(
        buckets,
        'scope_overlap',
        `任务 ${leftTask.taskId} 与 ${rightTask.taskId} 可能并行且写集合相交`,
        [leftTask.taskId, rightTask.taskId],
      )
    }
  }
}

function checkHighRisk(draft: PlanDraft, buckets: IssueBuckets): void {
  for (const task of draft.tasks) {
    if (task.contract.risk === 'high') {
      pushIssue(buckets, 'high_risk_gate', `高敏感任务 ${task.taskId} 需要人工门`, [task.taskId])
    }
  }
}

function orderedIssues(buckets: IssueBuckets): PlanIssue[] {
  const issues: PlanIssue[] = []
  for (const code of PLAN_ISSUE_ORDER) {
    const bucket = buckets.get(code)
    if (bucket === undefined) continue
    issues.push(...[...bucket].sort(compareIssues))
  }
  return issues
}

export function validatePlanDraft(draft: PlanDraft, context: ValidationContext): readonly PlanIssue[] {
  const buckets: IssueBuckets = new Map()

  checkDuplicateIds(draft, buckets)
  checkUnknownReferences(draft, buckets)

  const taskIds = new Set(draft.tasks.map((task) => task.taskId))
  const reachable = reachability(buildDependencyGraph(draft))
  checkCycles(taskIds, reachable, buckets)
  checkGlobs(draft, buckets)

  if (draft.tasks.length > PLAN_MAX_TASKS) {
    pushIssue(buckets, 'too_many_tasks', `任务数 ${draft.tasks.length} 超过上限 ${PLAN_MAX_TASKS}`)
  }

  checkPathExistence(draft, context, buckets)
  checkScopeOverlaps(draft, reachable, buckets)
  checkHighRisk(draft, buckets)
  return orderedIssues(buckets)
}
