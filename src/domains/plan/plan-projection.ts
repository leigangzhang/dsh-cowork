/**
 * 事件 → 投影。纯函数，不修改 base（返回新的 Map）；规则以 tests/domains/plan/plan-projection.test.mjs 为准。
 *
 * 严格模式：日志与投影对不上就抛 {@link ProjectionError}（带出错事件的 seq），不跳过、不猜。
 * - 事件 seq 必须严格大于当前 seq（base.seq 及前一条事件）。
 * - 引用的 plan / feature / task / assignment / inbox 条目必须已存在；插入的 id 不能已存在。
 *
 * 每种事件的折叠（未列出的事件只推进 seq）。标 P3 的三处（tokensAtStart 取派发读数、tokensAtEnd、releasedAt）的用例在
 * tests/domains/plan/plan-observe.test.mjs（模块 plan-observe）：
 *
 * | 事件 | 投影变化 |
 * |---|---|
 * | plan.created | 插入 plan、features、tasks（任一 id 已存在则抛错） |
 * | plan.validated | 无 |
 * | plan.status_changed | plan.status = to，rev = event.payload.rev，updatedAt = at；当前 status ≠ from 则抛错 |
 * | plan.patched | 当前 rev ≠ fromRev 则抛错；plan.rev = toRev，updatedAt = at；features、tasks 按 id 覆盖或插入 |
 * | plan.patch_proposed | P5：插入 proposal（proposalId 已存在则抛错；计划不存在则抛错） |
 * | plan.patch_resolved | P5：status 取载荷，resolvedAt = at；提案不存在或已不是 open 则抛错 |
 * | plan.policy_changed | rev、policiesRev 取载荷；added 追加到 policies；removedPolicyId 从 policies 删除（不存在则抛错）；updatedAt = at |
 * | plan.run_params_changed | P2：rev 取载荷；runParams = 载荷 runParams（整体替换）；updatedAt = at；计划不存在则抛错。P7（1.6.0）：载荷 runParams.autonomy 有值时 plan.autonomy 也取它（运行参数「计划与补丁的批准」就是计划的 autonomy） |
 * | feature.topic_bound | feature.topicId = topicId |
 * | task.status_changed | 当前 status ≠ from、或 canTransition(from, to) 为 false 则抛错；status = to；进入 ready 时 readySince = at，进入 pending 时 readySince = null，其他保持；进入 dispatched 时 attempts + 1 |
 * | assignment.reserved | 插入 assignment |
 * | assignment.dispatched | state = dispatched，topicId、sessionId 取载荷，branch 缺省为 null，dispatchedAt = at；P3：载荷 sessionTokens 非 null 时 tokensAtStart = sessionTokens；当前 state ≠ reserved 则抛错 |
 * | assignment.progress | lastProgressAt = 载荷 at；state 为 dispatched 时改为 running 并 startedAt = 载荷 at；tokensAtStart 为 null 且载荷 sessionTokens 非 null 时记下；P3：载荷 sessionTokens 非 null 时 tokensAtEnd = sessionTokens（最近读数）；已 released 则抛错；P8（1.8.0）：载荷带 progress 时 assignment.progress = 它 |
 * | assignment.released | state = released；P3：releasedAt = at；已 released 则抛错 |
 * | inbox.item_added | 插入 item |
 * | inbox.item_resolved | resolvedAt = at，resolution 按载荷字符串在第一个「：」处拆成 { actionId, note }（没有则 note = null）；已 resolved 则抛错 |
 * | project.run_params_changed | P7（1.5.0）：projectRunParams = 载荷 runParams（整体替换） |
 * | plan.deadline_changed | P8（1.7.0）：deadline、rev 取载荷，updatedAt = at；计划不存在则抛错 |
 * | host.suspended | P7（1.4.0）：to > from 时 { from, to } 追加到 suspensions（按 seq 顺序）；否则无 |
 * | document.created | P7（1.4.0）：item.taskId 非 null、任务在投影里且 documentId 为 null 时 task.documentId = item.documentId（计划 rev、任务 planRev 不变；同一任务第一份工作项为准）；否则无 |
 * | message.* / timer.* / watchdog.signal / 其余 document.* / annotation.* / suggestion.* / studio.* / interjection.* / decision.* / session.observed / project.convention_changed / notification.read / review.recorded | 无（这些不在 Projection 里；工作项见 document-projection.ts） |
 */
import type {
  Assignment,
  DomainEvent,
  Feature,
  HostSuspension,
  InboxItem,
  PatchProposal,
  Plan,
  PlanId,
  RunParams,
  Task,
} from '../../protocol/index.js'
import { ProjectionError } from './errors.js'
import { canTransition } from './task-state.js'

export interface Projection {
  readonly seq: number
  readonly plans: ReadonlyMap<PlanId, Plan>
  readonly features: ReadonlyMap<string, Feature>
  readonly tasks: ReadonlyMap<string, Task>
  readonly assignments: ReadonlyMap<string, Assignment>
  readonly inbox: ReadonlyMap<string, InboxItem>
  /** P5：补丁提案，按 proposalId。 */
  readonly proposals: ReadonlyMap<string, PatchProposal>
  /** P7：宿主睡眠区间（host.suspended），按 seq 顺序。 */
  readonly suspensions: readonly HostSuspension[]
  /** P7（1.5.0）：项目级运行参数默认（覆盖 DEFAULT_RUN_PARAMS 的部分）。 */
  readonly projectRunParams: Partial<RunParams>
}

export const EMPTY_PROJECTION: Projection = Object.freeze({
  seq: 0,
  plans: new Map(),
  features: new Map(),
  tasks: new Map(),
  assignments: new Map(),
  inbox: new Map(),
  proposals: new Map(),
  suspensions: [],
  projectRunParams: {},
})

function requirePlan(plans: ReadonlyMap<PlanId, Plan>, seq: number, planId: PlanId): Plan {
  const plan = plans.get(planId)
  if (plan === undefined) throw new ProjectionError(seq, `计划不存在：${planId}`)
  return plan
}

function requireFeature(features: ReadonlyMap<string, Feature>, seq: number, featureId: string): Feature {
  const feature = features.get(featureId)
  if (feature === undefined) throw new ProjectionError(seq, `Feature 不存在：${featureId}`)
  return feature
}

function requireTask(tasks: ReadonlyMap<string, Task>, seq: number, taskId: string): Task {
  const task = tasks.get(taskId)
  if (task === undefined) throw new ProjectionError(seq, `任务不存在：${taskId}`)
  return task
}

function requireAssignment(
  assignments: ReadonlyMap<string, Assignment>,
  seq: number,
  assignmentId: string,
): Assignment {
  const assignment = assignments.get(assignmentId)
  if (assignment === undefined) throw new ProjectionError(seq, `指派不存在：${assignmentId}`)
  return assignment
}

function requireInboxItem(inbox: ReadonlyMap<string, InboxItem>, seq: number, itemId: string): InboxItem {
  const item = inbox.get(itemId)
  if (item === undefined) throw new ProjectionError(seq, `收件箱条目不存在：${itemId}`)
  return item
}

/** 所有事件类型都已在分类折叠里处理；走到这里说明协议加了新事件却没补投影。 */
function unknownEvent(event: never): never {
  throw new Error(`未处理的事件类型：${(event as unknown as { readonly type: string }).type}`)
}

/** 折叠过程中共享的可变状态；只在 projectEvents 内构造，不泄漏到返回值之外。 */
interface FoldState {
  plans: Map<PlanId, Plan>
  features: Map<string, Feature>
  tasks: Map<string, Task>
  assignments: Map<string, Assignment>
  inbox: Map<string, InboxItem>
  proposals: Map<string, PatchProposal>
  suspensions: HostSuspension[]
  projectRunParams: Partial<RunParams>
}

type PlanCreatedEvent = Extract<DomainEvent, { type: 'plan.created' }>
type PlanPatchedEvent = Extract<DomainEvent, { type: 'plan.patched' }>
type PlanPolicyChangedEvent = Extract<DomainEvent, { type: 'plan.policy_changed' }>
type PlanMetadataEvent = Extract<
  DomainEvent,
  { type: 'plan.status_changed' | 'plan.patched' | 'plan.policy_changed' | 'plan.deadline_changed' | 'plan.run_params_changed' }
>
type PlanProposalEvent = Extract<DomainEvent, { type: 'plan.patch_proposed' | 'plan.patch_resolved' }>
type TaskAndFeatureEvent = Extract<DomainEvent, { type: 'task.status_changed' | 'feature.topic_bound' }>
type AssignmentEvent = Extract<
  DomainEvent,
  { type: 'assignment.reserved' | 'assignment.dispatched' | 'assignment.progress' | 'assignment.released' }
>
type AssignmentDispatchedEvent = Extract<DomainEvent, { type: 'assignment.dispatched' }>
type AssignmentProgressEvent = Extract<DomainEvent, { type: 'assignment.progress' }>
type InboxEvent = Extract<DomainEvent, { type: 'inbox.item_added' | 'inbox.item_resolved' }>
type MiscEvent = Extract<DomainEvent, { type: 'host.suspended' | 'document.created' | 'project.run_params_changed' }>
type IgnoredEvent = Extract<
  DomainEvent,
  {
    type:
      | 'plan.proposed'
      | 'plan.validated'
      | 'interjection.classified'
      | 'interjection.revoked'
      | 'message.posted'
      | 'message.delivered'
      | 'message.retracted'
      | 'timer.set'
      | 'timer.fired'
      | 'timer.cleared'
      | 'watchdog.signal'
      | 'decision.proposed'
      | 'decision.resolved'
      | 'document.revised'
      | 'annotation.added'
      | 'annotation.replied'
      | 'annotation.resolved'
      | 'annotation.asked'
      | 'suggestion.proposed'
      | 'suggestion.elements_proposed'
      | 'review.recorded'
      | 'document.confirmed'
      | 'studio.asset_added'
      | 'studio.asset_removed'
      | 'studio.asset_updated'
      | 'suggestion.resolved'
      | 'session.observed'
      | 'project.convention_changed'
      | 'notification.read'
  }
>

const PLAN_METADATA_EVENT_TYPES: Readonly<Record<PlanMetadataEvent['type'], true>> = {
  'plan.status_changed': true,
  'plan.patched': true,
  'plan.policy_changed': true,
  'plan.deadline_changed': true,
  'plan.run_params_changed': true,
}

const PLAN_PROPOSAL_EVENT_TYPES: Readonly<Record<PlanProposalEvent['type'], true>> = {
  'plan.patch_proposed': true,
  'plan.patch_resolved': true,
}

const TASK_AND_FEATURE_EVENT_TYPES: Readonly<Record<TaskAndFeatureEvent['type'], true>> = {
  'task.status_changed': true,
  'feature.topic_bound': true,
}

const ASSIGNMENT_EVENT_TYPES: Readonly<Record<AssignmentEvent['type'], true>> = {
  'assignment.reserved': true,
  'assignment.dispatched': true,
  'assignment.progress': true,
  'assignment.released': true,
}

const INBOX_EVENT_TYPES: Readonly<Record<InboxEvent['type'], true>> = {
  'inbox.item_added': true,
  'inbox.item_resolved': true,
}

const MISC_EVENT_TYPES: Readonly<Record<MiscEvent['type'], true>> = {
  'host.suspended': true,
  'document.created': true,
  'project.run_params_changed': true,
}

/**
 * 这些事件不在 Projection 里，只推进 seq。
 * 其余工作项事件由 document-projection.ts 折叠（P4）。
 * P8（1.7.0）：会话观测与项目约定不在 Projection 里（见 plan-timeline.ts、project-memory.ts）。
 */
const IGNORED_EVENT_TYPES: Readonly<Record<IgnoredEvent['type'], true>> = {
  'plan.proposed': true,
  'plan.validated': true,
  'interjection.classified': true,
  'interjection.revoked': true,
  'message.posted': true,
  'message.delivered': true,
  'message.retracted': true,
  'timer.set': true,
  'timer.fired': true,
  'timer.cleared': true,
  'watchdog.signal': true,
  'decision.proposed': true,
  'decision.resolved': true,
  'document.revised': true,
  'annotation.added': true,
  'annotation.replied': true,
  'annotation.resolved': true,
  'annotation.asked': true,
  'suggestion.proposed': true,
  'suggestion.elements_proposed': true,
  'review.recorded': true,
  'document.confirmed': true,
  'studio.asset_added': true,
  'studio.asset_removed': true,
  'studio.asset_updated': true,
  'suggestion.resolved': true,
  'session.observed': true,
  'project.convention_changed': true,
  'notification.read': true,
}

function isPlanMetadataEvent(event: DomainEvent): event is PlanMetadataEvent {
  return Object.hasOwn(PLAN_METADATA_EVENT_TYPES, event.type)
}

function isPlanProposalEvent(event: DomainEvent): event is PlanProposalEvent {
  return Object.hasOwn(PLAN_PROPOSAL_EVENT_TYPES, event.type)
}

function isTaskAndFeatureEvent(event: DomainEvent): event is TaskAndFeatureEvent {
  return Object.hasOwn(TASK_AND_FEATURE_EVENT_TYPES, event.type)
}

function isAssignmentEvent(event: DomainEvent): event is AssignmentEvent {
  return Object.hasOwn(ASSIGNMENT_EVENT_TYPES, event.type)
}

function isInboxEvent(event: DomainEvent): event is InboxEvent {
  return Object.hasOwn(INBOX_EVENT_TYPES, event.type)
}

function isMiscEvent(event: DomainEvent): event is MiscEvent {
  return Object.hasOwn(MISC_EVENT_TYPES, event.type)
}

function isIgnoredEvent(event: DomainEvent): event is IgnoredEvent {
  return Object.hasOwn(IGNORED_EVENT_TYPES, event.type)
}

function foldPlanCreatedEvent(state: FoldState, event: PlanCreatedEvent): void {
  const createdPlan = event.payload.plan
  if (state.plans.has(createdPlan.planId)) {
    throw new ProjectionError(event.seq, `计划已存在：${createdPlan.planId}`)
  }
  for (const feature of event.payload.features) {
    if (state.features.has(feature.featureId)) {
      throw new ProjectionError(event.seq, `Feature 已存在：${feature.featureId}`)
    }
  }
  for (const task of event.payload.tasks) {
    if (state.tasks.has(task.taskId)) {
      throw new ProjectionError(event.seq, `任务已存在：${task.taskId}`)
    }
  }
  state.plans.set(createdPlan.planId, createdPlan)
  for (const feature of event.payload.features) state.features.set(feature.featureId, feature)
  for (const task of event.payload.tasks) state.tasks.set(task.taskId, task)
}

function foldPlanPatchedEvent(state: FoldState, event: PlanPatchedEvent): void {
  const current = requirePlan(state.plans, event.seq, event.payload.planId)
  if (current.rev !== event.payload.fromRev) {
    throw new ProjectionError(event.seq, `计划版本是 ${current.rev}，不是 ${event.payload.fromRev}`)
  }
  state.plans.set(event.payload.planId, { ...current, rev: event.payload.toRev, updatedAt: event.at })
  for (const feature of event.payload.features) state.features.set(feature.featureId, feature)
  for (const task of event.payload.tasks) state.tasks.set(task.taskId, task)
}

function foldPlanPolicyChangedEvent(state: FoldState, event: PlanPolicyChangedEvent): void {
  const current = requirePlan(state.plans, event.seq, event.payload.planId)
  let policies = [...current.policies]
  if (event.payload.added !== null) policies = [...policies, event.payload.added]
  if (event.payload.removedPolicyId !== null) {
    const index = policies.findIndex((policy) => policy.policyId === event.payload.removedPolicyId)
    if (index < 0) {
      throw new ProjectionError(event.seq, `policy 不存在：${event.payload.removedPolicyId}`)
    }
    policies = [...policies.slice(0, index), ...policies.slice(index + 1)]
  }
  state.plans.set(event.payload.planId, {
    ...current,
    rev: event.payload.rev,
    policiesRev: event.payload.policiesRev,
    policies,
    updatedAt: event.at,
  })
}

/* 下面按族折叠的函数返回类型为 true：漏掉一个事件类型时函数会走到末尾，编译报错。 */
function foldPlanMetadataEvent(state: FoldState, event: PlanMetadataEvent): true {
  switch (event.type) {
    case 'plan.status_changed': {
      const current = requirePlan(state.plans, event.seq, event.payload.planId)
      if (current.status !== event.payload.from) {
        throw new ProjectionError(event.seq, `计划状态是 ${current.status}，不是 ${event.payload.from}`)
      }
      state.plans.set(event.payload.planId, {
        ...current,
        status: event.payload.to,
        rev: event.payload.rev,
        updatedAt: event.at,
      })
      return true
    }
    case 'plan.patched':
      foldPlanPatchedEvent(state, event)
      return true
    case 'plan.policy_changed':
      foldPlanPolicyChangedEvent(state, event)
      return true
    case 'plan.deadline_changed': {
      const current = requirePlan(state.plans, event.seq, event.payload.planId)
      state.plans.set(event.payload.planId, {
        ...current,
        rev: event.payload.rev,
        deadline: event.payload.deadline,
        updatedAt: event.at,
      })
      return true
    }
    case 'plan.run_params_changed': {
      const current = requirePlan(state.plans, event.seq, event.payload.planId)
      state.plans.set(event.payload.planId, {
        ...current,
        rev: event.payload.rev,
        runParams: event.payload.runParams,
        autonomy: event.payload.runParams.autonomy ?? current.autonomy,
        updatedAt: event.at,
      })
      return true
    }
  }
}

function foldPlanProposalEvent(state: FoldState, event: PlanProposalEvent): true {
  switch (event.type) {
    case 'plan.patch_proposed': {
      const proposal = event.payload.proposal
      requirePlan(state.plans, event.seq, proposal.planId)
      if (state.proposals.has(proposal.proposalId)) {
        throw new ProjectionError(event.seq, `补丁提案已存在：${proposal.proposalId}`)
      }
      state.proposals.set(proposal.proposalId, proposal)
      return true
    }
    case 'plan.patch_resolved': {
      const current = state.proposals.get(event.payload.proposalId)
      if (current === undefined) throw new ProjectionError(event.seq, `补丁提案不存在：${event.payload.proposalId}`)
      if (current.status !== 'open') {
        throw new ProjectionError(event.seq, `补丁提案已结束：${event.payload.proposalId}`)
      }
      state.proposals.set(current.proposalId, { ...current, status: event.payload.status, resolvedAt: event.at })
      return true
    }
  }
}

function foldTaskAndFeatureEvent(state: FoldState, event: TaskAndFeatureEvent): true {
  switch (event.type) {
    case 'feature.topic_bound': {
      const current = requireFeature(state.features, event.seq, event.payload.featureId)
      state.features.set(event.payload.featureId, { ...current, topicId: event.payload.topicId })
      return true
    }
    case 'task.status_changed': {
      const current = requireTask(state.tasks, event.seq, event.payload.taskId)
      if (current.status !== event.payload.from) {
        throw new ProjectionError(event.seq, `任务状态是 ${current.status}，不是 ${event.payload.from}`)
      }
      if (!canTransition(event.payload.from, event.payload.to)) {
        throw new ProjectionError(event.seq, `非法的任务状态转换：${event.payload.from} → ${event.payload.to}`)
      }
      state.tasks.set(event.payload.taskId, {
        ...current,
        status: event.payload.to,
        readySince: event.payload.to === 'ready' ? event.at : event.payload.to === 'pending' ? null : current.readySince,
        attempts: event.payload.to === 'dispatched' ? current.attempts + 1 : current.attempts,
      })
      return true
    }
  }
}

function foldAssignmentDispatchedEvent(state: FoldState, event: AssignmentDispatchedEvent): void {
  const current = requireAssignment(state.assignments, event.seq, event.payload.assignmentId)
  if (current.state !== 'reserved') {
    throw new ProjectionError(event.seq, `指派状态是 ${current.state}，不是 reserved`)
  }
  state.assignments.set(event.payload.assignmentId, {
    ...current,
    state: 'dispatched',
    topicId: event.payload.topicId,
    branch: event.payload.branch ?? null,
    sessionId: event.payload.sessionId,
    dispatchedAt: event.at,
    tokensAtStart: event.payload.sessionTokens ?? current.tokensAtStart,
  })
}

function foldAssignmentProgressEvent(state: FoldState, event: AssignmentProgressEvent): void {
  const current = requireAssignment(state.assignments, event.seq, event.payload.assignmentId)
  if (current.state === 'released') {
    throw new ProjectionError(event.seq, '已释放的指派不能记录进展')
  }
  state.assignments.set(event.payload.assignmentId, {
    ...current,
    state: current.state === 'dispatched' ? 'running' : current.state,
    startedAt: current.state === 'dispatched' ? event.payload.at : current.startedAt,
    lastProgressAt: event.payload.at,
    tokensAtStart: current.tokensAtStart === null && event.payload.sessionTokens !== null
      ? event.payload.sessionTokens
      : current.tokensAtStart,
    tokensAtEnd: event.payload.sessionTokens ?? current.tokensAtEnd,
    ...(event.payload.progress === undefined ? {} : { progress: event.payload.progress }),
  })
}

function foldAssignmentEvent(state: FoldState, event: AssignmentEvent): true {
  switch (event.type) {
    case 'assignment.reserved': {
      if (state.assignments.has(event.payload.assignment.assignmentId)) {
        throw new ProjectionError(event.seq, `指派已存在：${event.payload.assignment.assignmentId}`)
      }
      state.assignments.set(event.payload.assignment.assignmentId, event.payload.assignment)
      return true
    }
    case 'assignment.dispatched':
      foldAssignmentDispatchedEvent(state, event)
      return true
    case 'assignment.progress':
      foldAssignmentProgressEvent(state, event)
      return true
    case 'assignment.released': {
      const current = requireAssignment(state.assignments, event.seq, event.payload.assignmentId)
      if (current.state === 'released') {
        throw new ProjectionError(event.seq, '指派已经释放')
      }
      state.assignments.set(event.payload.assignmentId, { ...current, state: 'released', releasedAt: event.at })
      return true
    }
  }
}

function foldInboxEvent(state: FoldState, event: InboxEvent): true {
  switch (event.type) {
    case 'inbox.item_added': {
      if (state.inbox.has(event.payload.item.itemId)) {
        throw new ProjectionError(event.seq, `收件箱条目已存在：${event.payload.item.itemId}`)
      }
      state.inbox.set(event.payload.item.itemId, event.payload.item)
      return true
    }
    case 'inbox.item_resolved': {
      const current = requireInboxItem(state.inbox, event.seq, event.payload.itemId)
      if (current.resolvedAt !== null) {
        throw new ProjectionError(event.seq, '收件箱条目已经解决')
      }
      const { resolution } = event.payload
      const split = resolution.indexOf('：')
      state.inbox.set(event.payload.itemId, {
        ...current,
        resolvedAt: event.at,
        resolution: split < 0
          ? { actionId: resolution, note: null }
          : { actionId: resolution.slice(0, split), note: resolution.slice(split + 1) },
      })
      return true
    }
  }
}

function foldMiscEvent(state: FoldState, event: MiscEvent): true {
  switch (event.type) {
    case 'host.suspended':
      if (Date.parse(event.payload.to) > Date.parse(event.payload.from)) {
        state.suspensions.push({ from: event.payload.from, to: event.payload.to })
      }
      return true
    case 'document.created': {
      const taskId = event.payload.item.taskId
      const task = taskId === null ? undefined : state.tasks.get(taskId)
      if (task !== undefined && task.documentId === null) {
        state.tasks.set(task.taskId, { ...task, documentId: event.payload.item.documentId })
      }
      return true
    }
    case 'project.run_params_changed':
      state.projectRunParams = event.payload.runParams
      return true
  }
}

function foldEvent(state: FoldState, event: DomainEvent): void {
  if (event.type === 'plan.created') {
    foldPlanCreatedEvent(state, event)
    return
  }
  if (isPlanMetadataEvent(event)) {
    foldPlanMetadataEvent(state, event)
    return
  }
  if (isPlanProposalEvent(event)) {
    foldPlanProposalEvent(state, event)
    return
  }
  if (isTaskAndFeatureEvent(event)) {
    foldTaskAndFeatureEvent(state, event)
    return
  }
  if (isAssignmentEvent(event)) {
    foldAssignmentEvent(state, event)
    return
  }
  if (isInboxEvent(event)) {
    foldInboxEvent(state, event)
    return
  }
  if (isMiscEvent(event)) {
    foldMiscEvent(state, event)
    return
  }
  if (isIgnoredEvent(event)) return
  unknownEvent(event)
}

export function projectEvents(base: Projection, events: readonly DomainEvent[]): Projection {
  if (events.length === 0) return base

  const state: FoldState = {
    plans: new Map(base.plans),
    features: new Map(base.features),
    tasks: new Map(base.tasks),
    assignments: new Map(base.assignments),
    inbox: new Map(base.inbox),
    proposals: new Map(base.proposals),
    suspensions: [...base.suspensions],
    projectRunParams: base.projectRunParams,
  }
  let seq = base.seq

  for (const event of events) {
    if (event.seq <= seq) {
      throw new ProjectionError(event.seq, `事件序号必须严格递增（当前 ${seq}）`)
    }
    seq = event.seq
    foldEvent(state, event)
  }

  return {
    seq,
    plans: state.plans,
    features: state.features,
    tasks: state.tasks,
    assignments: state.assignments,
    inbox: state.inbox,
    proposals: state.proposals,
    suspensions: state.suspensions,
    projectRunParams: state.projectRunParams,
  }
}
