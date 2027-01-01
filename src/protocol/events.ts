/**
 * 事件目录：一个事实一个归宿。计划、任务、指派、消息、定时器的每次变化都是一条
 * 只追加的事件；Plan / Task / Assignment 等快照是事件的投影，可以从事件重建。
 *
 * 落盘：`.dsh-cowork/events.jsonl`（由存储层在 V0.7 L6 写入），每行一个 {@link DomainEvent}。
 * `seq` 在项目内单调递增，由事件日志端口分配，调用方不填。
 */
import type {
  Assignment,
  Convention,
  AssignmentId,
  Autonomy,
  Feature,
  FeatureId,
  InboxItemId,
  DecisionId,
  DecisionRecord,
  DecisionStatus,
  Interjection,
  IsoTime,
  Message,
  MessageId,
  Plan,
  PlanApprovalMode,
  PlanId,
  PlanStatus,
  ReviewVerdict,
  Policy,
  ProjectId,
  RunParams,
  SessionId,
  Task,
  TaskId,
  TaskStatus,
  Timer,
  TimerId,
  TopicId,
} from './model.js'
import type { PatchProposal, PatchProposalStatus, PlanIssue, PlanPatch } from './patch.js'
import type { TaskTransitionCause } from './task-state.js'
import type { TaskHandoff } from './tools.js'
import type { InboxItem } from './panel.js'
import type { StudioEventPayloads } from './studio.js'
import type { DocumentEventPayloads } from './document.js'

/**
 * 看门狗对账产生的信号类型；只产生信号，不直接改业务状态。
 * approval_pending（P2 加）：会话挂在宿主审批上；进收件箱并带会话直达入口，不自动代答、不注入（1.10.0：用户在收件箱点「允许一次 / 拒绝」时经 decideApproval 转给宿主）。
 */
export const WATCHDOG_SIGNALS = [
  'approval_pending',
  'stale_dispatch',
  'silent_idle',
  'stalled',
  'overrun',
  'orphan_reviewer',
  'lost_session',
  'policies_behind',
  /** P7（1.5.0）：会话行为模式（R1–R3、R6–R10），由 session-inspect.ts 从工具调用记录检测；rule 给出哪一条。 */
  'session_pattern',
  /** P8（1.8.0）：会话违反了一条带 check 的计划规则；payload.policyId 给出哪一条。见 policy-check.ts。 */
  'policy_violation',
] as const
export type WatchdogSignalKind = (typeof WATCHDOG_SIGNALS)[number]

/** 看门狗信号的处置（P2）：状态询问、标为 suspect、回收租约、补发 policies、收件箱告警。 */
export const WATCHDOG_ACTIONS = ['status_query', 'mark_suspect', 'reclaim', 'resend_policies', 'alert', 'hint'] as const
export type WatchdogAction = (typeof WATCHDOG_ACTIONS)[number]

/**
 * 会话巡检规则（P7，1.5.0；编号沿用 session-watchdog-design.md）：
 * R1 轮询等待、R2 盲目重试、R3 环境阻塞反复、R6 写已废止的过程文件、R7 仓库开关 / 越权合并、R8 上下文过大、
 * R9 git 身份异常、R10 密钥外泄风险。R4（审批）、R5（停滞）在 evaluateLeases 里；R11（偏离意图，模型判断）不做。
 */
export const SESSION_RULES = ['R1', 'R2', 'R3', 'R6', 'R7', 'R8', 'R9', 'R10'] as const
export type SessionRule = (typeof SESSION_RULES)[number]

/** 事件类型 → 载荷。新增事件类型属于协议变更。工作项、批注、建议的事件（P4）见 document.ts。 */
export interface EventPayloads extends DocumentEventPayloads, StudioEventPayloads {
  /**
   * P7（1.2.0）：cowork_plan propose 预留计划 id、记下目标与批准模式；planner 子代理随后用这个 id 提交整份计划。
   * 不建计划对象，计划由之后的 plan.created 建立。
   */
  'plan.proposed': {
    readonly planId: PlanId
    readonly goal: string
    readonly autonomy: Autonomy
    readonly approval: PlanApprovalMode
  }
  'plan.created': { readonly plan: Plan; readonly features: readonly Feature[]; readonly tasks: readonly Task[] }
  'plan.validated': { readonly planId: PlanId; readonly rev: number; readonly issues: readonly PlanIssue[] }
  'plan.status_changed': {
    readonly planId: PlanId
    readonly rev: number
    readonly from: PlanStatus
    readonly to: PlanStatus
    readonly reason: string
  }
  'plan.patched': {
    readonly planId: PlanId
    readonly fromRev: number
    readonly toRev: number
    readonly patch: PlanPatch
    /** 补丁后新增或变化的完整快照。 */
    readonly features: readonly Feature[]
    readonly tasks: readonly Task[]
  }
  /** P5：需要批准的补丁成为提案；同一次 append 里随后写 inbox.item_added（kind = replan）。 */
  'plan.patch_proposed': { readonly proposal: PatchProposal }
  /**
   * P5：提案结束。applied 时同一次 append 里先写 plan.patched 再写本事件，toRev 为新版本；
   * rejected / stale 时 toRev 为 null。
   */
  'plan.patch_resolved': {
    readonly proposalId: string
    readonly status: Exclude<PatchProposalStatus, 'open'>
    readonly toRev: number | null
  }
  'plan.policy_changed': {
    readonly planId: PlanId
    readonly rev: number
    readonly policiesRev: number
    readonly added: Policy | null
    readonly removedPolicyId: string | null
  }
  /** P8（1.7.0）：计划截止时间整体替换（null = 取消截止）；rev + 1。 */
  'plan.deadline_changed': { readonly planId: PlanId; readonly rev: number; readonly deadline: IsoTime | null }
  /** P8（1.7.0）：项目约定增删；added 与 removedConventionId 恰好一个非 null。 */
  'project.convention_changed': { readonly added: Convention | null; readonly removedConventionId: string | null }
  /** P7（1.5.0）：项目级运行参数默认（覆盖 DEFAULT_RUN_PARAMS 的那部分）整体替换。计划覆盖在它之上再合并。 */
  'project.run_params_changed': { readonly runParams: Partial<RunParams> }
  /** 本计划覆盖的运行参数整体替换（P2）；rev + 1。 */
  'plan.run_params_changed': { readonly planId: PlanId; readonly rev: number; readonly runParams: Partial<RunParams> }
  'feature.topic_bound': { readonly featureId: FeatureId; readonly topicId: TopicId }
  'task.status_changed': {
    readonly taskId: TaskId
    readonly from: TaskStatus
    readonly to: TaskStatus
    readonly cause: TaskTransitionCause
    readonly note: string | null
  }
  /**
   * 1.11.0：一次评审的结论。与它引起的 task.status_changed 在同一次 append 里，排在前面。
   * 工作室的评审报告卡片由它生成（迁回后的文档内核，V0.7 L5）。
   */
  'review.recorded': {
    readonly taskId: TaskId
    readonly verdict: ReviewVerdict
    readonly note: string
    /** 被评审的主题、主题名与会话；指派上没有时为 null。 */
    readonly topicId: TopicId | null
    readonly topicName: string | null
    readonly sessionId: SessionId | null
  }
  'assignment.reserved': { readonly assignment: Assignment }
  'assignment.dispatched': {
    readonly assignmentId: AssignmentId
    readonly branch?: string
    readonly topicId: TopicId
    readonly sessionId: SessionId
    readonly route: 'reuse' | 'create' | 'rotate'
    /** 投递时会话的累计 token 用量（P3，记作 tokensAtStart）；拿不到为 null。 */
    readonly sessionTokens: number | null
  }
  'assignment.progress': {
    readonly assignmentId: AssignmentId
    readonly at: IsoTime
    /** 会话累计 token 用量快照。 */
    readonly sessionTokens: number | null
    /** P8（1.8.0）：cowork_task_report progress 带的完成度 0–1；没给时缺省。 */
    readonly progress?: number
  }
  'assignment.released': {
    readonly assignmentId: AssignmentId
    readonly reason: 'done' | 'dispatch_failed' | 'cancelled' | 'session_lost' | 'rotated' | 'requeued'
  }
  /** P7（1.3.0）：插话已分类并执行。 */
  'interjection.classified': { readonly interjection: Interjection }
  /** P7（1.3.0）：用户在活动流里撤回一条插话；撤回时插件已反做（撤规则、给会话发撤回、不再采纳补丁）。 */
  'interjection.revoked': { readonly interjectionId: string }
  /** P7（1.4.0）：新的决策记录；同一次 append 里先写正文的 document.created。 */
  'decision.proposed': { readonly decision: DecisionRecord }
  /** P7（1.4.0）：落地或驳回；同一次 append 里先写骨架重写的 document.revised（revision 即那一版）。 */
  'decision.resolved': {
    readonly decisionId: DecisionId
    readonly status: Exclude<DecisionStatus, 'proposed'>
    readonly revision: number
  }
  /** P8（1.8.0）：kind = done 的上报另带 handoff（交接文档由它生成，见 generated-docs.ts）。 */
  'message.posted': { readonly message: Message; readonly handoff?: TaskHandoff }
  /** P8（1.8.0）：用户把 seq ≤ upToSeq 的通知标为已读。 */
  'notification.read': { readonly upToSeq: number }
  'message.delivered': {
    readonly msgId: MessageId
    readonly sessionId: SessionId
    readonly mode: 'queue' | 'steer' | 'inject'
  }
  'message.retracted': { readonly msgId: MessageId; readonly sessionId: SessionId }
  'timer.set': { readonly timer: Timer }
  'timer.fired': { readonly timerId: TimerId; readonly at: IsoTime }
  'timer.cleared': { readonly timerId: TimerId }
  'watchdog.signal': {
    readonly kind: WatchdogSignalKind
    readonly taskId: TaskId | null
    readonly assignmentId: AssignmentId | null
    readonly evidence: string
    /** 去重键（P2），见 core/watchdog.ts。 */
    readonly key: string
    readonly action: WatchdogAction
    readonly sessionId: SessionId | null
    /** dry-run：只记信号，不执行处置（P2）。 */
    readonly dryRun: boolean
    /** 这次处置写入的收件箱条目；没有写或 dry-run 为 null（P2）。 */
    readonly inboxItemId: InboxItemId | null
    /** kind = session_pattern 时命中的规则（P7，1.5.0）；其他信号不带。 */
    readonly rule?: SessionRule
    /** P8（1.7.0）：这条信号说明违反了哪条计划规则（项目记忆的「违反 N 次」）；不涉及规则时缺省。 */
    readonly policyId?: string
  }
  /**
   * P8（1.7.0）：对账观察到会话的运行态变了（running 或 pendingApprovalSince 与上一条本事件不同，或第一次见到这个会话）。
   * 只记变化，不是每个 tick 一条。计划时间线的空闲 / 等审批区间、按主题时间线、主题的状态起始时间都由它得出。
   * 规则见迁回后的计划内核（`src/domains/plan/`，V0.7 L4）的时间线实现。
   */
  'session.observed': {
    readonly sessionId: SessionId
    readonly running: boolean
    readonly pendingApprovalSince: IsoTime | null
    readonly lastEventAt: IsoTime | null
  }
  /**
   * 宿主在 from 到 to 之间没有跑看门狗 tick（睡眠或卡住，P3）。这段不计入活跃时间：
   * overrun 与运行观测的耗时都按活跃时间算。由对账在唤醒宽限 tick 写入。
   */
  'host.suspended': { readonly from: IsoTime; readonly to: IsoTime }
  'inbox.item_added': { readonly item: InboxItem }
  'inbox.item_resolved': { readonly itemId: string; readonly resolution: string }
}

export type EventType = keyof EventPayloads
export const EVENT_TYPES = [
  'plan.proposed',
  'plan.created',
  'plan.validated',
  'plan.status_changed',
  'plan.patched',
  'plan.patch_proposed',
  'plan.patch_resolved',
  'plan.policy_changed',
  'plan.run_params_changed',
  'project.run_params_changed',
  'plan.deadline_changed',
  'project.convention_changed',
  'feature.topic_bound',
  'task.status_changed',
  'review.recorded',
  'assignment.reserved',
  'assignment.dispatched',
  'assignment.progress',
  'assignment.released',
  'interjection.classified',
  'interjection.revoked',
  'decision.proposed',
  'decision.resolved',
  'message.posted',
  'message.delivered',
  'message.retracted',
  'timer.set',
  'timer.fired',
  'timer.cleared',
  'watchdog.signal',
  'session.observed',
  'notification.read',
  'host.suspended',
  'inbox.item_added',
  'inbox.item_resolved',
  'document.created',
  'document.revised',
  'annotation.added',
  'annotation.replied',
  'annotation.resolved',
  'annotation.asked',
  'suggestion.proposed',
  'suggestion.elements_proposed',
  'suggestion.resolved',
  'document.confirmed',
  'studio.asset_added',
  'studio.asset_removed',
  'studio.asset_updated',
] as const satisfies readonly EventType[]

/** 谁触发了事件。 */
export type EventActor = 'plugin' | 'master' | 'planner' | 'topic' | 'user' | 'watchdog'

/** 一条持久化事件。 */
export type DomainEvent = {
  [K in EventType]: {
    readonly seq: number
    readonly at: IsoTime
    readonly projectId: ProjectId
    readonly type: K
    readonly actor: EventActor
    readonly payload: EventPayloads[K]
  }
}[EventType]

/** 写入前的事件：seq 由事件日志分配。 */
export type NewDomainEvent = {
  [K in EventType]: Omit<Extract<DomainEvent, { type: K }>, 'seq'>
}[EventType]
