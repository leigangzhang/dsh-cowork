/**
 * 运行观测视图（P8，协议 1.7.0）：主题与会话运行态、计划时间线、项目记忆。
 *
 * 这三组数据不在 PanelSnapshot 里：
 * - 运行态（RuntimeView）来自宿主的 session/list 与主题目录，不是事件的投影。插件在每个看门狗 tick 后算一次，
 *   有变化就经 SSE 推 { type: 'runtime' }；面板首屏读 GET /runtime。
 * - 计划时间线（PlanTimeline）和项目记忆（ProjectMemoryView）要读事件历史（区间、token 读数、规则来源），
 *   面板的本地投影没有历史，所以走路由 GET /plans/:planId/timeline、GET /memory；面板在收到相关 SSE 事件后重拉。
 *
 * 计算规则随计划内核迁回（`src/domains/plan/`，V0.7 L4），用例在 `tests/domains/plan/`。
 * 改动本文件属于协议变更，规则见 `docs/plan/v0.7/design/super-agent/protocol.md`。
 */
import type {
  ArtifactRef,
  Convention,
  FeatureId,
  InboxItemId,
  IsoTime,
  PlanId,
  PlanStatus,
  Policy,
  RepoPath,
  SessionId,
  TaskId,
  TopicId,
} from './model.js'

// ---------------------------------------------------------------------------
// 一、主题与会话运行态（主题页、列表上下文列、DAG 选中详情、运行总览健康）
// ---------------------------------------------------------------------------

/**
 * 主题当前会话的状态（DAG 选中详情、主题行的状态标记）。
 * - none：主题还没有会话（调度器尚未创建）；
 * - running：session/list 显示正在跑回合；
 * - idle：会话活着但空闲；
 * - awaiting_approval：会话挂在宿主审批上（ObservedSession.pendingApprovalSince 非 null）；
 * - unresponsive：当前任务被看门狗标为 suspect（空闲未上报、询问无回应）；
 * - archived：会话已归档。
 */
export const SESSION_STATES = ['none', 'running', 'idle', 'awaiting_approval', 'unresponsive', 'archived'] as const
export type SessionState = (typeof SESSION_STATES)[number]

/** 主题页的分组（设计稿：阻塞 / 运行中 / 排队 / 空闲 / 已解决）。 */
export const TOPIC_GROUPS = ['blocked', 'running', 'queued', 'idle', 'resolved'] as const
export type TopicGroup = (typeof TOPIC_GROUPS)[number]

/** 主题一行。 */
export interface TopicView {
  readonly topicId: TopicId
  readonly title: string
  /** 当前（最近绑定的）会话；没有为 null。 */
  readonly sessionId: SessionId | null
  readonly sessionState: SessionState
  /** 进入当前 sessionState 的时间（行尾「3 分钟」）；不知道为 null。 */
  readonly sessionStateSince: IsoTime | null
  readonly group: TopicGroup
  /** 主题在跑或最近一个未结束的任务；没有为 null。 */
  readonly currentTaskId: TaskId | null
  /** 绑定到本主题的 Feature。 */
  readonly featureIds: readonly FeatureId[]
  /** 续 N：本主题因上下文轮换换过几次会话（assignment.dispatched route = rotate 的次数）。0 不显示。 */
  readonly resumeCount: number
  /** 一行摘要：本主题最近一条上行消息正文的第一行，≤ 60 码点；没有为空串。 */
  readonly summary: string
  /** 当前会话上下文用量（token，近似值）；拿不到为 null。 */
  readonly contextTokens: number | null
  readonly contextWindow: number | null
  /** 本主题任务的未处理收件箱条目数（行尾「待审 N」）。 */
  readonly pendingInbox: number
  readonly archived: boolean
}

/** 运行总览「健康」格。同一会话可以同时算进 suspect 与 awaitingApproval。 */
export interface RuntimeHealth {
  /** 有未释放 assignment 的会话数。 */
  readonly inFlight: number
  /** inFlight 里任务不是 suspect 的。 */
  readonly normal: number
  /** inFlight 里任务是 suspect 的。 */
  readonly suspect: number
  /** 挂在宿主审批上的会话数。 */
  readonly awaitingApproval: number
  /** 最早的审批开始时间（「审批挂起 14 分钟」）；没有为 null。 */
  readonly oldestApprovalSince: IsoTime | null
}

/** GET /runtime 与 SSE { type: 'runtime' } 的载荷。 */
export interface RuntimeView {
  /** 计算时的时间。 */
  readonly at: IsoTime
  /** 计算时对应的事件 seq；面板用它丢弃比本地投影旧的推送。 */
  readonly seq: number
  /** 按 TOPIC_GROUPS 顺序，组内按 sessionStateSince 降序（null 在后）、再按 topicId。 */
  readonly topics: readonly TopicView[]
  readonly health: RuntimeHealth
  /** 上下文用量最高的主题（「上下文最高 46% 导出 API」）；没有读数为 null。 */
  readonly maxContext: { readonly topicId: TopicId; readonly tokens: number; readonly window: number } | null
  /** 项目内全部轮换次数（「已轮换 1 次」）。 */
  readonly rotations: number
}

// ---------------------------------------------------------------------------
// 二、计划时间线（甘特的区间与截止、运行总览的 token 时间线与按主题时间线）
// ---------------------------------------------------------------------------

/**
 * 甘特条上叠加的区间。
 * - blocked：任务处于 blocked 的时段；
 * - awaiting_approval：任务的会话挂在宿主审批上的时段；
 * - idle_unreported：任务在途、会话空闲且之后没有上报的时段。
 */
export const TIMELINE_SPAN_KINDS = ['blocked', 'awaiting_approval', 'idle_unreported'] as const
export type TimelineSpanKind = (typeof TIMELINE_SPAN_KINDS)[number]

export interface TimelineSpan {
  readonly kind: TimelineSpanKind
  readonly taskId: TaskId
  readonly topicId: TopicId | null
  readonly from: IsoTime
  /** 还没结束为 null（画到 now）。 */
  readonly to: IsoTime | null
}

/** 轮换刻度：一次 rotate 派发。 */
export interface RotationMark {
  readonly at: IsoTime
  readonly taskId: TaskId
  readonly topicId: TopicId
  /** 轮换后的会话。 */
  readonly sessionId: SessionId
}

/** token 时间线的一个桶：[from, from + bucketMinutes) 内本计划任务新增的 token。 */
export interface TokenBucket {
  readonly from: IsoTime
  readonly tokens: number
}

/** 按主题时间线的一段（运行总览）。running / idle 来自会话观测，blocked、awaiting_approval 同 TimelineSpan。 */
export const LANE_SEGMENT_KINDS = ['running', 'idle', 'blocked', 'awaiting_approval'] as const
export type LaneSegmentKind = (typeof LANE_SEGMENT_KINDS)[number]

export interface LaneSegment {
  readonly kind: LaneSegmentKind
  readonly from: IsoTime
  readonly to: IsoTime | null
}

export interface TopicLane {
  readonly topicId: TopicId
  readonly segments: readonly LaneSegment[]
}

/** GET /plans/:planId/timeline 的结果。 */
export interface PlanTimeline {
  readonly planId: PlanId
  readonly at: IsoTime
  /** 计划截止时间（Plan.deadline）；没有为 null。 */
  readonly deadline: IsoTime | null
  readonly spans: readonly TimelineSpan[]
  readonly rotations: readonly RotationMark[]
  /** token 时间线：桶宽（分钟）与按时间升序的桶，覆盖请求的窗口。 */
  readonly tokenBucketMinutes: number
  readonly tokenBuckets: readonly TokenBucket[]
  /** 本计划 token 预算（plan.budgets.tokens）；不限为 null。「41% 预算」= 已用 / 预算。 */
  readonly tokenBudget: number | null
  /** 按主题时间线，按 Feature 顺序（同一主题只出现一次）。 */
  readonly lanes: readonly TopicLane[]
  /** P8（1.8.0）：合并队列：本计划处于 merge_ready 的任务，按进入 merge_ready 的先后（「合并队列第 1 位」= 下标 + 1）。 */
  readonly mergeQueue: readonly TaskId[]
}

// ---------------------------------------------------------------------------
// 三、项目记忆（规则来源与送达、约定与所有权、计划摘要）
// ---------------------------------------------------------------------------

/**
 * 规则从哪里来。
 * - user：用户插话被 master 分成 policy（interjection），quote 是用户原话；
 * - panel：用户在项目记忆里点「新增规则」；
 * - master：master 经 cowork_plan 直接加的；
 * - plan：随计划草稿一起来的。
 */
export const POLICY_SOURCE_KINDS = ['user', 'panel', 'master', 'plan'] as const
export type PolicySourceKind = (typeof POLICY_SOURCE_KINDS)[number]

export interface PolicySource {
  readonly kind: PolicySourceKind
  /** 说这句话的会话（「主会话 19:04」）；不知道为 null。 */
  readonly sessionId: SessionId | null
  /** 用户原话；只有 kind = user 有。 */
  readonly quote: string | null
  readonly interjectionId: string | null
}

/** 项目记忆里的一条规则。 */
export interface RuleView {
  readonly policy: Policy
  readonly planId: PlanId
  /** 规则加入时计划的 policiesRev（「r2」）。 */
  readonly rev: number
  readonly source: PolicySource
  /** 送达：在途会话里已经收到这条规则的数量 / 在途会话总数（「送达 2/2 个在跑会话」）。 */
  readonly delivered: number
  readonly inFlight: number
  /** 违反次数：带这条规则 policyId 的看门狗信号数。 */
  readonly violations: number
}

/** 「约定与所有权」里的所有权一行：由 Feature 的写集合与主题绑定得出，不单独存。 */
export interface OwnershipEntry {
  readonly path: RepoPath
  readonly featureId: FeatureId
  readonly planId: PlanId
  readonly topicId: TopicId | null
}

/** 结束的计划的摘要（「计划摘要」）：目标、实际耗时与 token、重规划次数、遗留问题。 */
export interface PlanSummary {
  readonly planId: PlanId
  readonly goal: string
  readonly status: Extract<PlanStatus, 'done' | 'cancelled'>
  readonly finishedAt: IsoTime
  readonly activeMinutes: number | null
  readonly tokensUsed: number
  /** 应用过的补丁数（plan.patched）。 */
  readonly replans: number
  readonly tasksDone: number
  readonly tasksCancelled: number
  /** 遗留问题：结束时本计划仍未处理的收件箱条目。 */
  readonly openInboxItemIds: readonly InboxItemId[]
}

/** P8（1.8.0）：由运行参数得出、按规则显示的一条（目前只有禁开时段：「09:00–12:00 不开新会话」）。 */
export interface RunParamRule {
  readonly field: 'blackoutWindows'
  readonly text: string
  /** 来自哪一层：项目默认，或某个计划的覆盖。 */
  readonly planId: PlanId | null
}

/** GET /memory 的结果。决策记录与运行参数变更沿用已有数据，不在这里重复。 */
export interface ProjectMemoryView {
  readonly rules: readonly RuleView[]
  /** P8（1.8.0）。 */
  readonly runParamRules: readonly RunParamRule[]
  readonly conventions: readonly Convention[]
  readonly ownership: readonly OwnershipEntry[]
  readonly planSummaries: readonly PlanSummary[]
}

// ---------------------------------------------------------------------------
// 四、通知（P8，协议 1.8.0）：收件箱底部「通知 N」与通知流——不用处理、只需知道的事
// ---------------------------------------------------------------------------

/**
 * - merged：任务合并（task.status_changed → done，cause merged）；
 * - rotated：主题轮换到新会话（assignment.dispatched route = rotate）；
 * - started：任务开工（assignment.dispatched route = create / reuse）；
 * - plan_done：计划完成或取消（plan.status_changed → done / cancelled）；
 * - patch_applied：补丁已应用（plan.patch_resolved status = applied）。
 */
export const NOTIFICATION_KINDS = ['merged', 'rotated', 'started', 'plan_done', 'patch_applied'] as const
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]

export interface NotificationEntry {
  /** 来源事件的 seq，也是已读游标的单位。 */
  readonly seq: number
  readonly at: IsoTime
  readonly kind: NotificationKind
  /** 一行，例如「导出 API 合入 main」「导出 API 轮换到续 2」「导出文档 开工 T5」。 */
  readonly text: string
  readonly planId: PlanId | null
  readonly taskId: TaskId | null
  readonly topicId: TopicId | null
  readonly unread: boolean
}

/** GET /notifications 的结果。 */
export interface NotificationsView {
  /** 新的在前，最多 limit 条。 */
  readonly entries: readonly NotificationEntry[]
  /** 全部未读条数（不受 limit 限制）。 */
  readonly unread: number
  readonly readUpToSeq: number
}

// ---------------------------------------------------------------------------
// 五、只读文档（P8，协议 1.8.0）：计划全文、补丁差异、任务契约、交接，由事件自动生成，不可编辑、不可批注
// ---------------------------------------------------------------------------

export const GENERATED_DOC_KINDS = ['plan', 'patch', 'contract', 'handoff'] as const
export type GeneratedDocKind = (typeof GENERATED_DOC_KINDS)[number]

/** 差异行：补丁预览与契约变化用。 */
export interface DiffLine {
  readonly op: 'add' | 'remove' | 'same'
  readonly text: string
}

export interface GeneratedDocSummary {
  /** `plan:<planId>`、`patch:<proposalId>`、`contract:<taskId>`、`handoff:<msgId>`。 */
  readonly docId: string
  readonly kind: GeneratedDocKind
  readonly title: string
  readonly planId: PlanId | null
  readonly taskId: TaskId | null
  /** 最近一次生成它的事件时间。 */
  readonly at: IsoTime
}

/** GET /generated-docs/:docId 的结果。 */
export interface GeneratedDocView extends GeneratedDocSummary {
  /** Markdown 正文。 */
  readonly text: string
  /** patch：补丁前后的任务清单差异；contract：上一版契约到当前版的差异，没有上一版为 null；其余为 null。 */
  readonly diff: readonly DiffLine[] | null
  /** handoff：交接里列出的产物引用；其余为空。 */
  readonly refs: readonly ArtifactRef[]
}
