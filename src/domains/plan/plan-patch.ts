/**
 * 补丁计算（P5，S6 动态重规划）：把规划器的 PlanPatch 作用在一份计划上，得出补丁后的结果、问题清单和是否需要批准。
 * 纯函数，不写事件；PlanStore.submitPatch / resolveProposal 据此写 plan.patched、plan.patch_proposed 等事件。
 * 规则以 tests/domains/plan/plan-patch.test.mjs 为准。
 *
 * planPatch(input, patch, ctx) → PatchOutcome
 *
 * 一、整份拒绝（按此顺序，命中即只返回这一条 error，result = null）：
 *    1. patch.planId ≠ input.plan.planId 或 patch.baseRev ≠ input.plan.rev → stale_rev（taskIds []）。
 *    2. input.plan.status 是 done 或 cancelled → plan_closed（taskIds []）。
 *
 * 二、逐个操作（按 ops 顺序作用在工作副本上；一个操作出错就跳过整个操作，记下 error，继续下一个）：
 *    「可编辑」= 任务当前（工作副本里）状态是 pending、ready 或 replanning。
 *    「新 id」检查：新增的 Feature / 任务 id 与本计划已有的（含已取消）、input.takenIds（项目里其他计划用过的）、
 *    以及本补丁前面已新增的重复 → duplicate_id（任务：taskIds [新 id]；Feature：[]），只跳过重复的那一个，其余照加。
 *
 * | op | 前置条件（不满足 → error，taskIds [目标任务]） | 作用 |
 * |---|---|---|
 * | add | 见「新 id」 | features 追加；tasks 按顺序追加为新任务（见第三节） |
 * | cancel | 每个 taskId 在本计划（unknown_task）；状态不是 done / cancelled（task_locked）。逐个检查，只跳过不满足的那个 | 任务记为取消 |
 * | split | taskId 在本计划（unknown_task）且可编辑（task_locked）；into 的 id 见「新 id」，有任一重复则整个操作跳过 | 原任务取消；into 按顺序作为新任务；其他任务 dependsOn 里的原任务替换为全部 into 的 id |
 * | merge | 每个 taskId 在本计划且可编辑（每个不满足的一条，任一不满足则整个操作跳过）；into 的 id 见「新 id」 | 原任务全部取消；into 作为新任务；其他任务 dependsOn 里的原任务替换为 into 的 id |
 * | reorder | taskId 在本计划且可编辑 | dependsOn 整体替换 |
 * | reassign | taskId 在本计划且可编辑 | featureId 替换（Feature 是否存在由第四节校验） |
 * | updateContract | taskId 在本计划且可编辑 | contract 浅合并（policiesRev 保持）；risk 变为 high 且 gate = none → gate pending；risk 变为 low 且 gate = pending → none；passed 不变 |
 *
 *    dependsOn 替换：只改未取消的任务；替换后去重，保留首次出现的位置；替换出来的 id 与任务自身相同的去掉。
 *
 * 三、新任务（add / split / merge 的 TaskDraft）：{ ...draft, planId, contract: { ...draft.contract, policiesRev: plan.policiesRev },
 *    status: 'pending', gate: risk = high ? 'pending' : 'none', attempts: 0, planRev: toRev, readySince: null, documentId: null }。
 *    新 Feature：{ ...draft, planId, topicId: draft.topicId ?? null, status: 'pending' }。
 *
 * 四、补丁后校验（所有操作之后）：
 *    1. 用补丁后计划拼一份草稿：features = 原有 + 新增；tasks = 未取消的任务（原有在前，按 input.tasks 顺序；新增在后，按创建顺序）。
 *       草稿任务的 dependsOn 先去掉指向本计划已取消任务的 id（这类依赖由第 2 步报 cancelled_dependency，不报 unknown_dependency）。
 *       跑 validatePlanDraft(草稿, ctx)。error 全部保留；warning 只保留 taskIds 含「新增或内容变化的任务」的。
 *       （duplicate_id 已在第二节查过，validatePlanDraft 不会再报。）
 *    2. cancelled_dependency：未取消且不是 done 的任务，dependsOn 里有本计划已取消的任务（补丁前就取消的也算），每个任务一条，taskIds [该任务]。
 *    3. 全部问题按 PATCH_ISSUE_ORDER 排序，同类按 taskIds 首元素升序（空列表在前），与 plan-validate 相同。
 *    有任一 error → result = null。
 *
 * 五、结果（无 error 时）：
 *    - toRev = plan.rev + 1。
 *    - features：新增的 Feature，按创建顺序（补丁不改已有 Feature）。
 *    - tasks：「新增或内容变化的任务」的补丁后快照，原有在前（input.tasks 顺序）、新增在后（创建顺序）。
 *      内容变化 = dependsOn、featureId、contract 或 gate 任一与补丁前不同（只被取消的不算）。
 *      原有任务的 status 保持补丁前的值，planRev = toRev。
 *    - transitions：按 input.tasks 顺序，然后新增任务（新增任务没有转换），每个任务至多一条，cause 一律 'patch_applied'：
 *        被取消 → { from: 补丁前状态, to: 'cancelled' }；
 *        补丁前为 replanning 且未取消 → to: 'pending'；
 *        补丁前为 ready、未取消，且补丁后它在 taskPredecessors（只算未取消的任务）里有任一前驱不是 done → to: 'pending'。
 *    - releases：被取消任务在 input.assignments 里 state ≠ released 的 assignment，按 input.assignments 顺序，reason 'cancelled'。
 *    - cancelledTaskIds：被取消的任务，按 input.tasks 顺序。
 *    - approvalReasons（按 PATCH_APPROVAL_REASONS 顺序；计划状态为 draft 时一律为空）：
 *        manual：plan.autonomy = manual；
 *        high_risk：autonomy ≠ auto，且有新增任务或 updateContract 的目标任务在补丁后 risk = high；
 *        cancels_active：autonomy ≠ auto，且有被取消的任务补丁前状态不是 pending / ready / replanning；
 *        replan_budget：input.replans ≥ plan.budgets.maxReplans（任何 autonomy）。
 *      needsApproval = approvalReasons 非空。
 */
import type {
  Assignment,
  AssignmentId,
  Feature,
  FeatureDraft,
  PatchApprovalReason,
  PatchOp,
  Plan,
  PlanDraft,
  PlanIssue,
  PlanPatch,
  Task,
  TaskDraft,
  TaskId,
  TaskStatus,
} from '../../protocol/index.js'
import { taskPredecessors } from './plan-observe.js'
import { validatePlanDraft, type ValidationContext } from './plan-validate.js'

/** 补丁问题的输出顺序。 */
const PATCH_ISSUE_ORDER: readonly PlanIssue['code'][] = [
  'stale_rev',
  'plan_closed',
  'unknown_task',
  'task_locked',
  'duplicate_id',
  'unknown_feature',
  'unknown_dependency',
  'cancelled_dependency',
  'cycle',
  'glob_in_scope',
  'too_many_tasks',
  'path_missing',
  'scope_overlap',
  'high_risk_gate',
]

export interface PatchInput {
  readonly plan: Plan
  /** 本计划的 Feature，按计划顺序。 */
  readonly features: readonly Feature[]
  /** 本计划的任务（含已取消、已完成），按计划顺序。 */
  readonly tasks: readonly Task[]
  /** 本计划任务的 assignment（含已释放）。 */
  readonly assignments: readonly Assignment[]
  /** 项目里其他计划已用的 featureId / taskId。 */
  readonly takenIds: ReadonlySet<string>
  /** 本计划已应用的补丁数（plan.patched 事件数）。 */
  readonly replans: number
}

export interface PatchTransition {
  readonly taskId: TaskId
  readonly from: TaskStatus
  readonly to: TaskStatus
  readonly cause: 'patch_applied'
}

export interface PatchResult {
  readonly toRev: number
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly transitions: readonly PatchTransition[]
  readonly releases: readonly { readonly assignmentId: AssignmentId; readonly reason: 'cancelled' }[]
  readonly cancelledTaskIds: readonly TaskId[]
  readonly approvalReasons: readonly PatchApprovalReason[]
  readonly needsApproval: boolean
}

export interface PatchOutcome {
  readonly issues: readonly PlanIssue[]
  /** 有 error 时为 null。 */
  readonly result: PatchResult | null
}

const EDITABLE_STATUSES: readonly TaskStatus[] = ['pending', 'ready', 'replanning']

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function makeIssue(
  code: PlanIssue['code'],
  message: string,
  taskIds: readonly TaskId[] = [],
): PlanIssue {
  const severity = code === 'path_missing' || code === 'scope_overlap' || code === 'high_risk_gate'
    ? 'warning'
    : 'error'
  return { severity, code, message, taskIds: [...new Set(taskIds)].sort(compareText) }
}

/** 与 plan-validate 相同：先按 PATCH_ISSUE_ORDER，同类按 taskIds 首元素升序（空列表在前）。 */
function compareIssues(left: PlanIssue, right: PlanIssue): number {
  const leftOrder = PATCH_ISSUE_ORDER.indexOf(left.code)
  const rightOrder = PATCH_ISSUE_ORDER.indexOf(right.code)
  if (leftOrder !== rightOrder) return leftOrder - rightOrder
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

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false
  const leftArray = Array.isArray(left)
  if (leftArray !== Array.isArray(right)) return false
  if (leftArray) {
    const a = left as readonly unknown[]
    const b = right as readonly unknown[]
    return a.length === b.length && a.every((value, index) => deepEqual(value, b[index]))
  }
  const a = left as Readonly<Record<string, unknown>>
  const b = right as Readonly<Record<string, unknown>>
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/** dependsOn 去重（保留首次出现位置），并去掉指向任务自身的 id。 */
function normalizeDependencies(ids: readonly TaskId[], selfId: TaskId): TaskId[] {
  const result: TaskId[] = []
  const seen = new Set<TaskId>()
  for (const id of ids) {
    if (id === selfId || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

/** 补丁计算的工作副本：操作按顺序改这里，最后统一校验并汇总结果。 */
interface PatchState {
  readonly input: PatchInput
  readonly plan: Plan
  readonly toRev: number
  readonly originalById: ReadonlyMap<TaskId, Task>
  readonly features: Feature[]
  readonly tasks: Task[]
  readonly taskIndex: Map<TaskId, number>
  readonly featureIds: Set<string>
  readonly taskIds: Set<TaskId>
  readonly newFeatures: Feature[]
  readonly newTaskIds: TaskId[]
  readonly changedOriginalIds: Set<TaskId>
  readonly newlyCancelled: Set<TaskId>
  readonly updateTargets: Set<TaskId>
  readonly issues: PlanIssue[]
}

type AddPatchOp = Extract<PatchOp, { readonly op: 'add' }>
type CancelPatchOp = Extract<PatchOp, { readonly op: 'cancel' }>
type SplitPatchOp = Extract<PatchOp, { readonly op: 'split' }>
type MergePatchOp = Extract<PatchOp, { readonly op: 'merge' }>
type ReorderPatchOp = Extract<PatchOp, { readonly op: 'reorder' }>
type ReassignPatchOp = Extract<PatchOp, { readonly op: 'reassign' }>
type UpdateContractPatchOp = Extract<PatchOp, { readonly op: 'updateContract' }>

function createPatchState(input: PatchInput): PatchState {
  const features: Feature[] = input.features.map((feature) => ({ ...feature }))
  const tasks: Task[] = input.tasks.map((task) => ({ ...task }))
  return {
    input,
    plan: input.plan,
    toRev: input.plan.rev + 1,
    originalById: new Map<TaskId, Task>(input.tasks.map((task) => [task.taskId, task])),
    features,
    tasks,
    taskIndex: new Map<TaskId, number>(tasks.map((task, index) => [task.taskId, index])),
    featureIds: new Set(features.map((feature) => feature.featureId)),
    taskIds: new Set(tasks.map((task) => task.taskId)),
    newFeatures: [],
    newTaskIds: [],
    changedOriginalIds: new Set(),
    newlyCancelled: new Set(),
    updateTargets: new Set(),
    issues: [],
  }
}

function isDuplicateFeatureId(state: PatchState, featureId: string): boolean {
  return state.featureIds.has(featureId) || state.input.takenIds.has(featureId)
}

function isDuplicateTaskId(state: PatchState, taskId: TaskId): boolean {
  return state.taskIds.has(taskId) || state.input.takenIds.has(taskId)
}

function createFeature(state: PatchState, draft: FeatureDraft): Feature {
  return {
    ...draft,
    planId: state.plan.planId,
    topicId: draft.topicId ?? null,
    status: 'pending',
  }
}

function createTask(state: PatchState, draft: TaskDraft): Task {
  return {
    ...draft,
    planId: state.plan.planId,
    contract: { ...draft.contract, policiesRev: state.plan.policiesRev },
    status: 'pending',
    gate: draft.contract.risk === 'high' ? 'pending' : 'none',
    attempts: 0,
    planRev: state.toRev,
    readySince: null,
    documentId: null,
  }
}

function appendFeature(state: PatchState, draft: FeatureDraft): Feature {
  const created = createFeature(state, draft)
  state.features.push(created)
  state.newFeatures.push(created)
  state.featureIds.add(created.featureId)
  return created
}

function appendTask(state: PatchState, draft: TaskDraft): Task {
  const created = createTask(state, draft)
  state.taskIndex.set(created.taskId, state.tasks.length)
  state.tasks.push(created)
  state.newTaskIds.push(created.taskId)
  state.taskIds.add(created.taskId)
  return created
}

function cancelTaskAt(state: PatchState, index: number): void {
  const task = state.tasks[index] as Task
  state.tasks[index] = { ...task, status: 'cancelled' }
  state.newlyCancelled.add(task.taskId)
}

function markChanged(state: PatchState, taskId: TaskId): void {
  if (state.originalById.has(taskId)) state.changedOriginalIds.add(taskId)
}

/** split / merge 后把其他未取消任务里的原任务依赖换成新任务。 */
function replaceDependencies(
  state: PatchState,
  replaced: ReadonlySet<TaskId>,
  replacement: readonly TaskId[],
): void {
  for (let index = 0; index < state.tasks.length; index++) {
    const task = state.tasks[index] as Task
    if (task.status === 'cancelled') continue
    if (!task.dependsOn.some((dependencyId) => replaced.has(dependencyId))) continue
    const next = normalizeDependencies(
      task.dependsOn.flatMap((dependencyId) => (replaced.has(dependencyId) ? replacement : [dependencyId])),
      task.taskId,
    )
    if (sameList(task.dependsOn, next)) continue
    state.tasks[index] = { ...task, dependsOn: next }
    markChanged(state, task.taskId)
  }
}

/** 本计划里存在且状态可编辑的任务下标；不满足时记一条问题并返回 undefined。 */
function findPatchableTaskIndex(state: PatchState, taskId: TaskId): number | undefined {
  const index = state.taskIndex.get(taskId)
  if (index === undefined) {
    state.issues.push(makeIssue('unknown_task', `任务不存在：${taskId}`, [taskId]))
    return undefined
  }
  const task = state.tasks[index] as Task
  if (!EDITABLE_STATUSES.includes(task.status)) {
    state.issues.push(makeIssue('task_locked', `任务状态不可编辑：${taskId}`, [taskId]))
    return undefined
  }
  return index
}

function applyAddOp(state: PatchState, op: AddPatchOp): void {
  for (const draft of op.features ?? []) {
    if (isDuplicateFeatureId(state, draft.featureId)) {
      state.issues.push(makeIssue('duplicate_id', `Feature id 已存在：${draft.featureId}`))
      continue
    }
    appendFeature(state, draft)
  }
  for (const draft of op.tasks) {
    if (isDuplicateTaskId(state, draft.taskId)) {
      state.issues.push(makeIssue('duplicate_id', `任务 id 已存在：${draft.taskId}`, [draft.taskId]))
      continue
    }
    appendTask(state, draft)
  }
}

function applyCancelOp(state: PatchState, op: CancelPatchOp): void {
  for (const taskId of op.taskIds) {
    const index = state.taskIndex.get(taskId)
    if (index === undefined) {
      state.issues.push(makeIssue('unknown_task', `任务不存在：${taskId}`, [taskId]))
      continue
    }
    const task = state.tasks[index] as Task
    if (task.status === 'done' || task.status === 'cancelled') {
      state.issues.push(makeIssue('task_locked', `任务已结束，不能取消：${taskId}`, [taskId]))
      continue
    }
    cancelTaskAt(state, index)
  }
}

function duplicateIntoIds(state: PatchState, into: readonly TaskDraft[]): TaskId[] {
  const seen = new Set<TaskId>()
  const duplicates: TaskId[] = []
  for (const draft of into) {
    if (isDuplicateTaskId(state, draft.taskId) || seen.has(draft.taskId)) duplicates.push(draft.taskId)
    seen.add(draft.taskId)
  }
  return duplicates
}

function applySplitOp(state: PatchState, op: SplitPatchOp): void {
  const index = findPatchableTaskIndex(state, op.taskId)
  if (index === undefined) return
  const duplicates = duplicateIntoIds(state, op.into)
  if (duplicates.length > 0) {
    for (const duplicateId of duplicates) {
      state.issues.push(makeIssue('duplicate_id', `任务 id 已存在：${duplicateId}`, [duplicateId]))
    }
    return
  }
  cancelTaskAt(state, index)
  const intoIds: TaskId[] = []
  for (const draft of op.into) intoIds.push(appendTask(state, draft).taskId)
  replaceDependencies(state, new Set([op.taskId]), intoIds)
}

function checkMergeTargets(state: PatchState, taskIds: readonly TaskId[]): boolean {
  let failed = false
  for (const taskId of taskIds) {
    const index = state.taskIndex.get(taskId)
    if (index === undefined) {
      state.issues.push(makeIssue('unknown_task', `任务不存在：${taskId}`, [taskId]))
      failed = true
      continue
    }
    const task = state.tasks[index] as Task
    if (!EDITABLE_STATUSES.includes(task.status)) {
      state.issues.push(makeIssue('task_locked', `任务状态不可编辑：${taskId}`, [taskId]))
      failed = true
    }
  }
  return failed
}

function applyMergeOp(state: PatchState, op: MergePatchOp): void {
  if (checkMergeTargets(state, op.taskIds)) return
  if (isDuplicateTaskId(state, op.into.taskId)) {
    state.issues.push(makeIssue('duplicate_id', `任务 id 已存在：${op.into.taskId}`, [op.into.taskId]))
    return
  }
  for (const taskId of op.taskIds) {
    const index = state.taskIndex.get(taskId)
    if (index !== undefined) cancelTaskAt(state, index)
  }
  appendTask(state, op.into)
  replaceDependencies(state, new Set(op.taskIds), [op.into.taskId])
}

function applyReorderOp(state: PatchState, op: ReorderPatchOp): void {
  const index = findPatchableTaskIndex(state, op.taskId)
  if (index === undefined) return
  const target = state.tasks[index] as Task
  const next = normalizeDependencies(op.dependsOn, op.taskId)
  if (sameList(target.dependsOn, next)) return
  state.tasks[index] = { ...target, dependsOn: next }
  markChanged(state, op.taskId)
}

function applyReassignOp(state: PatchState, op: ReassignPatchOp): void {
  const index = findPatchableTaskIndex(state, op.taskId)
  if (index === undefined) return
  const target = state.tasks[index] as Task
  if (target.featureId === op.featureId) return
  state.tasks[index] = { ...target, featureId: op.featureId }
  markChanged(state, op.taskId)
}

function applyUpdateContractOp(state: PatchState, op: UpdateContractPatchOp): void {
  const index = findPatchableTaskIndex(state, op.taskId)
  if (index === undefined) return
  const target = state.tasks[index] as Task
  const contract = { ...target.contract, ...op.contract }
  let gate = target.gate
  if (contract.risk === 'high' && gate === 'none') gate = 'pending'
  else if (contract.risk === 'low' && gate === 'pending') gate = 'none'
  state.updateTargets.add(op.taskId)
  if (!deepEqual(target.contract, contract) || gate !== target.gate) {
    state.tasks[index] = { ...target, contract, gate }
    markChanged(state, op.taskId)
  }
}

function applyPatchOp(state: PatchState, op: PatchOp): void {
  switch (op.op) {
    case 'add':
      applyAddOp(state, op)
      return
    case 'cancel':
      applyCancelOp(state, op)
      return
    case 'split':
      applySplitOp(state, op)
      return
    case 'merge':
      applyMergeOp(state, op)
      return
    case 'reorder':
      applyReorderOp(state, op)
      return
    case 'reassign':
      applyReassignOp(state, op)
      return
    case 'updateContract':
      applyUpdateContractOp(state, op)
      return
  }
}

function collectCancelledIds(state: PatchState): Set<TaskId> {
  return new Set(state.tasks.filter((task) => task.status === 'cancelled').map((task) => task.taskId))
}

function buildPatchDraft(state: PatchState, cancelledIds: ReadonlySet<TaskId>): PlanDraft {
  return {
    goal: state.plan.goal,
    features: state.features.map((feature) => ({
      featureId: feature.featureId,
      title: feature.title,
      dependsOn: feature.dependsOn,
      ownedScope: feature.ownedScope,
      ...(feature.topicId === null ? {} : { topicId: feature.topicId }),
    })),
    tasks: state.tasks
      .filter((task) => task.status !== 'cancelled')
      .map((task) => ({
        ...task,
        dependsOn: task.dependsOn.filter((dependencyId) => !cancelledIds.has(dependencyId)),
      })),
  }
}

function pushCancelledDependencyIssues(state: PatchState, cancelledIds: ReadonlySet<TaskId>): void {
  for (const task of state.tasks) {
    if (task.status === 'cancelled' || task.status === 'done') continue
    if (task.dependsOn.some((dependencyId) => cancelledIds.has(dependencyId))) {
      state.issues.push(makeIssue('cancelled_dependency', `任务 ${task.taskId} 依赖已取消的任务`, [task.taskId]))
    }
  }
}

/** 四、补丁后校验：草稿里先摘掉指向已取消任务的依赖，交给 cancelled_dependency 单独报。 */
function collectPostPatchIssues(state: PatchState, ctx: ValidationContext): void {
  const cancelledIds = collectCancelledIds(state)
  const relevantTaskIds = new Set<TaskId>([...state.newTaskIds, ...state.changedOriginalIds])
  for (const issue of validatePlanDraft(buildPatchDraft(state, cancelledIds), ctx)) {
    if (issue.severity === 'warning' && !issue.taskIds.some((taskId) => relevantTaskIds.has(taskId))) continue
    state.issues.push(issue)
  }
  pushCancelledDependencyIssues(state, cancelledIds)
}

function buildTransitions(state: PatchState): PatchTransition[] {
  const remainingTasks = state.tasks.filter((task) => task.status !== 'cancelled')
  const remainingById = new Map<TaskId, Task>(remainingTasks.map((task) => [task.taskId, task]))
  const predecessors = taskPredecessors({ features: state.features, tasks: remainingTasks })
  const transitions: PatchTransition[] = []
  for (const original of state.input.tasks) {
    if (state.newlyCancelled.has(original.taskId)) {
      transitions.push({ taskId: original.taskId, from: original.status, to: 'cancelled', cause: 'patch_applied' })
      continue
    }
    if (original.status === 'cancelled') continue
    if (original.status === 'replanning') {
      transitions.push({ taskId: original.taskId, from: 'replanning', to: 'pending', cause: 'patch_applied' })
      continue
    }
    if (original.status !== 'ready') continue
    const hasUnfinishedPredecessor = (predecessors.get(original.taskId) ?? []).some(
      (predecessor) => remainingById.get(predecessor.taskId)?.status !== 'done',
    )
    if (hasUnfinishedPredecessor) {
      transitions.push({ taskId: original.taskId, from: 'ready', to: 'pending', cause: 'patch_applied' })
    }
  }
  return transitions
}

function buildResultTasks(state: PatchState, taskById: ReadonlyMap<TaskId, Task>): Task[] {
  const resultTasks: Task[] = []
  for (const original of state.input.tasks) {
    if (!state.changedOriginalIds.has(original.taskId)) continue
    const current = taskById.get(original.taskId)
    if (current === undefined || current.status === 'cancelled') continue
    resultTasks.push({ ...current, status: original.status, planRev: state.toRev })
  }
  for (const taskId of state.newTaskIds) {
    const current = taskById.get(taskId)
    if (current !== undefined) resultTasks.push({ ...current, planRev: state.toRev })
  }
  return resultTasks
}

function buildReleases(state: PatchState): PatchResult['releases'] {
  return state.input.assignments
    .filter((assignment) => state.newlyCancelled.has(assignment.taskId) && assignment.state !== 'released')
    .map((assignment) => ({ assignmentId: assignment.assignmentId, reason: 'cancelled' as const }))
}

function buildCancelledTaskIds(state: PatchState): TaskId[] {
  return state.tasks.filter((task) => state.newlyCancelled.has(task.taskId)).map((task) => task.taskId)
}

function hasHighRiskTask(state: PatchState, taskById: ReadonlyMap<TaskId, Task>): boolean {
  if (state.newTaskIds.some((taskId) => taskById.get(taskId)?.contract.risk === 'high')) return true
  return [...state.updateTargets].some((taskId) => taskById.get(taskId)?.contract.risk === 'high')
}

function cancelsActiveTask(state: PatchState): boolean {
  return [...state.newlyCancelled].some((taskId) => {
    const before = state.originalById.get(taskId)
    return before !== undefined && !EDITABLE_STATUSES.includes(before.status)
  })
}

function collectApprovalReasons(
  state: PatchState,
  taskById: ReadonlyMap<TaskId, Task>,
): PatchApprovalReason[] {
  const reasons: PatchApprovalReason[] = []
  if (state.plan.status === 'draft') return reasons
  if (state.plan.autonomy === 'manual') reasons.push('manual')
  if (state.plan.autonomy !== 'auto' && hasHighRiskTask(state, taskById)) reasons.push('high_risk')
  if (state.plan.autonomy !== 'auto' && cancelsActiveTask(state)) reasons.push('cancels_active')
  if (state.input.replans >= state.plan.budgets.maxReplans) reasons.push('replan_budget')
  return reasons
}

function buildPatchResult(state: PatchState): PatchResult {
  const taskById = new Map<TaskId, Task>(state.tasks.map((task) => [task.taskId, task]))
  const approvalReasons = collectApprovalReasons(state, taskById)
  return {
    toRev: state.toRev,
    features: state.newFeatures,
    tasks: buildResultTasks(state, taskById),
    transitions: buildTransitions(state),
    releases: buildReleases(state),
    cancelledTaskIds: buildCancelledTaskIds(state),
    approvalReasons,
    needsApproval: approvalReasons.length > 0,
  }
}

export function planPatch(input: PatchInput, patch: PlanPatch, ctx: ValidationContext): PatchOutcome {
  const plan = input.plan
  if (patch.planId !== plan.planId || patch.baseRev !== plan.rev) {
    return {
      issues: [makeIssue('stale_rev', `补丁基于版本 ${patch.baseRev}，当前版本是 ${plan.rev}`)],
      result: null,
    }
  }
  if (plan.status === 'done' || plan.status === 'cancelled') {
    return { issues: [makeIssue('plan_closed', `计划已结束：${plan.status}`)], result: null }
  }

  const state = createPatchState(input)
  for (const op of patch.ops) applyPatchOp(state, op)
  collectPostPatchIssues(state, ctx)

  const sortedIssues = [...state.issues].sort(compareIssues)
  const hasError = sortedIssues.some((issue) => issue.severity === 'error')
  const result = buildPatchResult(state)
  return { issues: sortedIssues, result: hasError ? null : result }
}
