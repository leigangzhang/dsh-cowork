/**
 * Super-Agent 数据模型：Plan › Feature › Task，加上 Assignment、Message、Timer、Policy。
 *
 * 这里只有类型和常量，没有行为。所有对象都是不可变快照；状态变化只通过
 * events.ts 里的事件表达，投影视图由核心代码从事件重建。
 *
 * 来源：lab 架构文稿「数据模型与任务状态机」与「组件详细设计」。改动本文件属于协议变更，
 * 规则与版本历史见 `docs/plan/v0.7/design/super-agent/protocol.md`。
 */

/** ISO 8601 UTC 时间戳，例如 `2026-12-05T14:00:00.000Z`。 */
export type IsoTime = string

export type ProjectId = string
export type PlanId = string
export type FeatureId = string
export type TaskId = string
export type AssignmentId = string
export type TopicId = string
export type SessionId = string
export type DocumentId = string
export type MessageId = string
export type TimerId = string
export type InboxItemId = string

/** 仓库内的显式相对路径（不用 glob）。以 `/` 结尾表示目录。 */
export type RepoPath = string

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

export const PLAN_STATUSES = ['draft', 'approved', 'active', 'paused', 'done', 'cancelled'] as const
export type PlanStatus = (typeof PLAN_STATUSES)[number]

/**
 * 计划批准方式。
 * - `manual`：收件箱里的计划待确认卡，由用户或 master 批准。
 * - `auto-low`：低风险计划和补丁自动批准，其余同 manual。
 * - `auto`：全部自动批准，只记录。
 */
export const AUTONOMY_LEVELS = ['manual', 'auto-low', 'auto'] as const
export type Autonomy = (typeof AUTONOMY_LEVELS)[number]

/**
 * 规划器出的整份计划要不要用户批准（P7，协议 1.2.0）：always 总要批准；
 * auto 按风险与预算自动——没有 high 风险任务且计划有 token 预算时直接开始，否则进收件箱等批准。
 */
export const PLAN_APPROVAL_MODES = ['always', 'auto'] as const
export type PlanApprovalMode = (typeof PLAN_APPROVAL_MODES)[number]

/** 每层的有界自治预算；超出就停止自动处置，交给用户。 */
export interface PlanBudgets {
  /** 每个计划的重规划次数上限，默认 5。 */
  readonly maxReplans: number
  /** 每个任务的停滞次数上限，默认 3。 */
  readonly maxStallsPerTask: number
  /** 每个任务的重置次数上限，默认 2。 */
  readonly maxResetsPerTask: number
  /** 计划级 token 预算；`null` 表示不限。 */
  readonly tokens: number | null
  /** 计划级墙钟预算（分钟）；`null` 表示不限。 */
  readonly wallClockMinutes: number | null
}

/**
 * 长期规则。用户中途给出的约束写成一条 policy，计划的 `policiesRev` 加 1；
 * 路由器投递时附上全部 policies，对在跑会话只补发变更。
 */
export interface Policy {
  readonly policyId: string
  /** 规则原文，由 master 措辞。 */
  readonly text: string
  /** 能用配置强制时，对应的配置键（例如子代理模型策略）；只能靠提示词时为 `null`。 */
  readonly enforcedBy: string | null
  readonly createdAt: IsoTime
  /** P8（1.8.0）：能从会话工具调用记录机械判定时的检查；有它，看门狗才会记违反（policy_violation）。 */
  readonly check?: PolicyCheck
}

/**
 * 规则的机械检查（P8，1.8.0），按会话最近的工具调用判定；实现规则随计划内核迁回
 * （`src/domains/plan/`，V0.7 L4）：
 * - forbid_path：写了 paths 里的路径（目录以 / 结尾，按前缀）；
 * - forbid_command：命令里出现 pattern（按子串）；
 * - require_before：命令里出现 trigger（例如 `gh pr merge`）之前，同一会话没有出现过退出码 0 的 required（例如 `npm run check:repo-rules`）。
 */
export type PolicyCheck =
  | { readonly kind: 'forbid_path'; readonly paths: readonly RepoPath[] }
  | { readonly kind: 'forbid_command'; readonly pattern: string }
  | { readonly kind: 'require_before'; readonly trigger: string; readonly required: string }

// ---------------------------------------------------------------------------
// 用户中途插话（P7，协议 1.3.0）
// ---------------------------------------------------------------------------

/**
 * master 用模型把用户插话分成三类，插件直接执行、不先问（2026-12-06 用户定），结果进活动流，用户可以撤回：
 * - decision：授权 / 决定，原话转发给相关任务的主题会话；
 * - policy：长期规则，写成计划 policy（rev + 1），在跑会话由看门狗按 policiesRev 补发；
 * - request：新需求，交给规划器出补丁（回 plannerBrief，同 cowork_plan replan）。
 */
export const INTERJECTION_KINDS = ['decision', 'policy', 'request'] as const
export type InterjectionKind = (typeof INTERJECTION_KINDS)[number]

/** 插件执行后的结果，撤回时据此反做。 */
export type InterjectionEffect =
  | { readonly kind: 'forwarded'; readonly taskId: TaskId; readonly sessionId: SessionId }
  | { readonly kind: 'policy_added'; readonly policyId: string }
  | { readonly kind: 'replan_requested' }

export interface Interjection {
  readonly interjectionId: string
  readonly planId: PlanId
  readonly kind: InterjectionKind
  /** 用户原话。 */
  readonly text: string
  readonly taskId: TaskId | null
  readonly effect: InterjectionEffect
  readonly createdAt: IsoTime
  /** P8（1.7.0）：说这句话的会话（master 所在的主会话，取 ToolCaller.sessionId）；1.7.0 之前的记录缺省。 */
  readonly sessionId?: SessionId | null
}

/** 宿主睡眠区间（host.suspended，P3）；P7（1.4.0）起进面板投影与快照，运行观测按活跃时间算。 */
export interface HostSuspension {
  readonly from: IsoTime
  readonly to: IsoTime
}

// ---------------------------------------------------------------------------
// 决策记录（P7，协议 1.4.0）
// ---------------------------------------------------------------------------

/**
 * 决策记录照搬 dsh-cowork 的 `.agents/notes/`（2026-12-06 用户定）：一条记录一个工作流层面的决定，
 * 生命周期 proposed → implemented / rejected，类别是封闭的六个。正文是一份 markdown 工作项（可批注、可改），
 * 骨架按状态固定（模板与检查在迁回后的文档内核，`src/domains/document/`，V0.7 L5）；
 * 落地 / 驳回是一次骨架重写，不是改名。
 * 落地后的决定不原地改：推翻要新写一条，用 supersedes 指向旧的。
 */
export const DECISION_CLASSES = ['feature', 'bug-fix', 'simplification', 'architecture', 'process', 'testing'] as const
export type DecisionClass = (typeof DECISION_CLASSES)[number]

export const DECISION_STATUSES = ['proposed', 'implemented', 'rejected'] as const
export type DecisionStatus = (typeof DECISION_STATUSES)[number]

export type DecisionId = string

export interface DecisionRecord {
  readonly decisionId: DecisionId
  readonly title: string
  readonly class: DecisionClass
  readonly status: DecisionStatus
  /** 首次提出的日期（yyyy-mm-dd，按运行参数时区）；落地 / 驳回不改。 */
  readonly date: string
  /** 正文所在的工作项（markdown）。 */
  readonly documentId: DocumentId
  readonly planId: PlanId | null
  readonly taskId: TaskId | null
  /** 推翻的旧记录；没有为 null。 */
  readonly supersedes: DecisionId | null
  readonly createdAt: IsoTime
  readonly updatedAt: IsoTime
}

/** 外部计划的来源，用于「导入外部计划」。 */
export interface PlanSource {
  readonly kind: 'planner' | 'import'
  /** 导入时为外部文件路径或链接；规划器产出时为 planner 子代理的 agent id。 */
  readonly ref: string
}

export interface Plan {
  readonly planId: PlanId
  readonly projectId: ProjectId
  /** 计划版本，单调递增；每次补丁或 policy 变化都 +1。 */
  readonly rev: number
  readonly goal: string
  readonly status: PlanStatus
  readonly autonomy: Autonomy
  readonly budgets: PlanBudgets
  readonly policies: readonly Policy[]
  /** policies 自己的版本号；任务契约记录投递时的值，看门狗据此补发。 */
  readonly policiesRev: number
  readonly source: PlanSource
  /** 本计划覆盖的运行参数；未覆盖的项取项目默认。 */
  readonly runParams: Partial<RunParams>
  /** 用户优先级，越大越先；跨计划比较。默认 0。 */
  readonly priority: number
  /** P8（1.7.0）：计划截止时间（甘特「截止 周五 18:00」）；没有截止为 null 或缺省。改它走 plan.deadline_changed。 */
  readonly deadline?: IsoTime | null
  readonly createdAt: IsoTime
  readonly updatedAt: IsoTime
}

// ---------------------------------------------------------------------------
// 项目约定（P8，协议 1.7.0）
// ---------------------------------------------------------------------------

/**
 * 项目记忆「约定与所有权」里的约定：不是计划规则（Policy 随计划投递给主题），而是项目级的长期说明，
 * 例如「schema.ts 归后端主题，前端只读」「导出文档放 docs/」。paths 给出它涉及的路径，可以为空。
 * 所有权那一半由 Feature.ownedScope 与主题绑定得出（见 observe.ts OwnershipEntry），不在这里存。
 */
export interface Convention {
  readonly conventionId: string
  readonly text: string
  readonly paths: readonly RepoPath[]
  readonly topicId: TopicId | null
  readonly createdAt: IsoTime
}

// ---------------------------------------------------------------------------
// Feature
// ---------------------------------------------------------------------------

export const FEATURE_STATUSES = ['pending', 'active', 'done', 'cancelled'] as const
export type FeatureStatus = (typeof FEATURE_STATUSES)[number]

/**
 * Feature 对主题多对一：一个 Feature 默认绑定一个主题，Feature 内的任务在该主题里串行。
 * Feature 完成 = 其全部 Task 已完成（合并或验收）。
 */
export interface Feature {
  readonly featureId: FeatureId
  readonly planId: PlanId
  readonly title: string
  /** 依赖的 Feature；被依赖的 Feature 完成前，本 Feature 的任务都不就绪。 */
  readonly dependsOn: readonly FeatureId[]
  /** 已绑定的主题；尚未路由时为 `null`。 */
  readonly topicId: TopicId | null
  /** 写集合：本 Feature 的主题可以改动的显式路径。 */
  readonly ownedScope: readonly RepoPath[]
  readonly status: FeatureStatus
}

// ---------------------------------------------------------------------------
// Task
// ---------------------------------------------------------------------------

/**
 * 任务状态。主路径 9 个，异常处置 4 个（任何活跃状态都可能进入，处置完回到 ready）。
 * 转换表见 task-state.ts。
 */
export const TASK_MAIN_STATUSES = [
  'pending',
  'ready',
  'reserved',
  'dispatched',
  'running',
  'reported',
  'in_review',
  'merge_ready',
  'done',
] as const
export const TASK_EXCEPTION_STATUSES = ['blocked', 'suspect', 'replanning', 'cancelled'] as const
export const TASK_STATUSES = [...TASK_MAIN_STATUSES, ...TASK_EXCEPTION_STATUSES] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export const TASK_SIZES = ['S', 'M', 'L'] as const
export type TaskSize = (typeof TASK_SIZES)[number]

export interface TaskEstimate {
  readonly size: TaskSize
  /** 预计消耗的会话 token。 */
  readonly tokens: number
  /** P8（1.8.0）：规划器给的分钟估时（列表「预计 45 分」、甘特条长）；缺省按 SIZE_ESTIMATE_MINUTES[size]。 */
  readonly minutes?: number
}

/** 任务风险：是否触碰高敏感路径，高敏感任务必须过人工门（{@link GATE_STATES}）。 */
export const TASK_RISKS = ['low', 'high'] as const
export type TaskRisk = (typeof TASK_RISKS)[number]

/** 人工门：高敏感任务必须经过；`none` 表示不需要。 */
export const GATE_STATES = ['none', 'pending', 'passed'] as const
export type GateState = (typeof GATE_STATES)[number]

/** 上游产物引用：只传引用，不转贴全文。 */
export interface ArtifactRef {
  readonly kind: 'handoff' | 'decision' | 'doc' | 'commit' | 'path' | 'document'
  /** 路径、commit sha、记录 id 或工作项 id。 */
  readonly ref: string
  /** 产出这个引用的上游任务；外部引用为 `null`。 */
  readonly fromTaskId: TaskId | null
}

/** 1.11.0：一次评审的结论。 */
export const REVIEW_VERDICTS = ['pass', 'needs_revision'] as const
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number]

export const REVIEW_POLICIES = ['none', 'independent', 'user'] as const
export type ReviewPolicy = (typeof REVIEW_POLICIES)[number]

/** 任务契约：路由器每次投递都带完整契约。 */
export interface TaskContract {
  readonly objective: string
  readonly acceptance: readonly string[]
  /** 写集合；空数组表示只读任务（调研、评审），只读任务不占路径锁。 */
  readonly inScope: readonly RepoPath[]
  readonly outOfScope: readonly RepoPath[]
  readonly inputs: readonly ArtifactRef[]
  /** 约定的产物：路径或 commit 引用的描述。 */
  readonly outputs: readonly string[]
  readonly estimate: TaskEstimate
  readonly risk: TaskRisk
  /** 建议进入的 Feature 或主题；规划器给出，路由器参考。 */
  readonly affinity: { readonly featureId: FeatureId | null; readonly topicId: TopicId | null }
  readonly reviewPolicy: ReviewPolicy
  /** 投递时计划的 policiesRev。 */
  readonly policiesRev: number
}

export interface Task {
  readonly taskId: TaskId
  readonly planId: PlanId
  readonly featureId: FeatureId
  readonly title: string
  readonly contract: TaskContract
  /** 同计划内的任务依赖（完成后开始）。 */
  readonly dependsOn: readonly TaskId[]
  readonly status: TaskStatus
  readonly gate: GateState
  /** 已派发次数（含轮换和重置）。 */
  readonly attempts: number
  /** 最近一次修改本任务的计划版本。 */
  readonly planRev: number
  /** 进入 ready 的时间；用于等待老化排序。未就绪时为 `null`。 */
  readonly readySince: IsoTime | null
  /** 关联的工作项；写任务开工后产生。 */
  readonly documentId: DocumentId | null
}

// ---------------------------------------------------------------------------
// Assignment
// ---------------------------------------------------------------------------

export const ASSIGNMENT_STATES = ['reserved', 'dispatched', 'running', 'released'] as const
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number]

/** 看门狗的四个时限（分钟）。 */
export interface LeaseDeadlines {
  /** 投递后多久必须出现第一个回合。默认 5。 */
  readonly dispatchToStartMinutes: number
  /** 运行中两次进展事件的最大间隔。默认 15。 */
  readonly heartbeatMinutes: number
  /** 开工到完成的墙钟上限。默认按规模估算 × 2。 */
  readonly startToDoneMinutes: number
  /** 会话空闲后多久必须有 cowork_task_report。默认 10。 */
  readonly reportGraceMinutes: number
}

/** 一次派发一条 Assignment；轮换时换 sessionId。 */
export interface Assignment {
  readonly branch?: string | null
  readonly assignmentId: AssignmentId
  readonly taskId: TaskId
  readonly topicId: TopicId | null
  readonly sessionId: SessionId | null
  readonly documentId: DocumentId | null
  readonly state: AssignmentState
  /** 预留时占用的写集合（等于任务契约的 inScope）。 */
  readonly lockedPaths: readonly RepoPath[]
  readonly reservedAt: IsoTime
  readonly dispatchedAt: IsoTime | null
  readonly startedAt: IsoTime | null
  readonly leaseUntil: IsoTime
  readonly deadlines: LeaseDeadlines
  readonly lastProgressAt: IsoTime | null
  readonly stalls: number
  readonly resets: number
  /**
   * 按任务记 token（P3）：tokensAtStart = 派发时会话的累计用量（assignment.dispatched 的 sessionTokens；
   * 派发时没有读数则取第一条有读数的 assignment.progress）；tokensAtEnd = 最近一次 assignment.progress 的读数，
   * released 之后就是完成时的读数。本任务用量 = tokensAtEnd − tokensAtStart。
   */
  readonly tokensAtStart: number | null
  readonly tokensAtEnd: number | null
  /** 释放时间（P3，甘特与运行观测用）；未释放为 `null`。 */
  readonly releasedAt: IsoTime | null
  /** P8（1.8.0）：主题最近一次 progress 上报给的完成度 0–1（DAG「72%」）；没报过缺省。 */
  readonly progress?: number
}

// ---------------------------------------------------------------------------
// Message（消息总线信封）
// ---------------------------------------------------------------------------

/** 上行（topic → master）：都由 cowork_task_report 产生。 */
export const UPLINK_KINDS = ['progress', 'done', 'question', 'blocker', 'conflict', 'replan-request'] as const
/** 下行（master / 插件 → topic）。 */
export const DOWNLINK_KINDS = ['assign', 'answer', 'steer', 'cancel', 'status-query'] as const
export const MESSAGE_KINDS = [...UPLINK_KINDS, ...DOWNLINK_KINDS] as const
export type UplinkKind = (typeof UPLINK_KINDS)[number]
export type DownlinkKind = (typeof DOWNLINK_KINDS)[number]
export type MessageKind = (typeof MESSAGE_KINDS)[number]

export const MESSAGE_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const
export type MessagePriority = (typeof MESSAGE_PRIORITIES)[number]

/** 消息端点：master、某个主题，或插件自身。 */
export type Endpoint =
  | { readonly role: 'master' }
  | { readonly role: 'plugin' }
  | { readonly role: 'topic'; readonly topicId: TopicId; readonly sessionId: SessionId | null }

/** 信封正文上限（字符）。 */
export const MESSAGE_BODY_MAX_CHARS = 2000

export interface Message {
  readonly msgId: MessageId
  readonly from: Endpoint
  readonly to: Endpoint
  readonly kind: MessageKind
  readonly taskId: TaskId | null
  readonly planRev: number | null
  readonly priority: MessagePriority
  readonly needsReply: boolean
  /** ≤ MESSAGE_BODY_MAX_CHARS 字符。 */
  readonly body: string
  readonly refs: readonly ArtifactRef[]
  /** 相同 dedupeKey 的消息只保留最新一条。 */
  readonly dedupeKey: string | null
  readonly createdAt: IsoTime
}

// ---------------------------------------------------------------------------
// Timer
// ---------------------------------------------------------------------------

/**
 * - `plan`：计划定时（notBefore、deadline、时段窗口），到点需要 master 判断时用宿主 schedule。
 * - `watchdog`：看门狗 tick，插件内 ctx.interval 确定性执行，不唤醒模型。
 * - `digest`：周期性进度摘要。
 */
export const TIMER_KINDS = ['plan', 'watchdog', 'digest'] as const
export type TimerKind = (typeof TIMER_KINDS)[number]

export type TimerTarget =
  | { readonly kind: 'plan'; readonly planId: PlanId }
  | { readonly kind: 'task'; readonly taskId: TaskId }
  | { readonly kind: 'project' }

export interface Timer {
  readonly timerId: TimerId
  readonly kind: TimerKind
  readonly dueAt: IsoTime
  /** 周期定时器的间隔（秒）；一次性为 `null`。 */
  readonly everySeconds: number | null
  readonly target: TimerTarget
  /** 到点是否需要唤醒 master（走宿主 schedule）；false 时只在插件内处理。 */
  readonly wakesMaster: boolean
}

// ---------------------------------------------------------------------------
// 运行参数
// ---------------------------------------------------------------------------

/** 一天中的时段（`HH:MM`，按 `utcOffsetMinutes` 换算的本地时间），左闭右开。 */
export interface TimeWindow {
  readonly from: string
  readonly to: string
}

export const ROLES = ['master', 'planner', 'topic', 'reviewer'] as const
export type Role = (typeof ROLES)[number]

/** 路由兜底判断的推理档位（P7，1.6.0）。 */
export const ROUTER_EFFORTS = ['low', 'medium', 'high'] as const
export type RouterEffort = (typeof ROUTER_EFFORTS)[number]

/** 跟随宿主 profile 默认的模型 id。 */
export const MODEL_PROFILE_DEFAULT = 'default'

/** 运行参数：项目默认 / 本计划覆盖。 */
export interface RunParams {
  /** 并发槽位：同时在途（reserved / dispatched / running）的任务数上限。默认 3。 */
  readonly maxActiveTopics: number
  /** P7（1.6.0）：一个 Feature 绑定一个主题，Feature 内任务在同一会话里串行、复用上下文。默认 true。 */
  readonly featureBindsTopic: boolean
  /** 不开新任务的时段（例如模型高峰）。 */
  readonly blackoutWindows: readonly TimeWindow[]
  /** blackoutWindows 使用的本地时区偏移（分钟），例如 UTC+8 为 480。 */
  readonly utcOffsetMinutes: number
  /** 各角色使用的模型 id。 */
  readonly models: Readonly<Record<Role, string>>
  /** P7（1.6.0）：子代理（reviewer 除外）的模型 id；项目记忆里 enforcedBy = 'subagentModel' 的规则锁定它。默认 'default'。 */
  readonly subagentModel: string
  /** P7（1.6.0）：路由打分不确定时的一次短调用。默认 { model: 'default', effort: 'low' }。 */
  readonly router: { readonly model: string; readonly effort: RouterEffort }
  /** 计划与补丁的批准（P7 起也是「批准模式」的来源，见 plan-propose.ts）。 */
  readonly autonomy: Autonomy
  /** P7（1.6.0）：低敏感合并由主题自行完成（需在写集合内、门禁全绿、当前 head 评审通过）。默认 false。 */
  readonly lowRiskSelfMerge: boolean
  readonly budgets: PlanBudgets
  /** 看门狗 tick 间隔（秒），默认 60。 */
  readonly watchdogTickSeconds: number
  readonly deadlines: Omit<LeaseDeadlines, 'startToDoneMinutes'>
  /** 轮换线：主题上下文达到即轮换（默认 350k），达到强制线不等任务结束（默认 500k）。 */
  readonly rotation: { readonly softTokens: number; readonly hardTokens: number }
}

// ---------------------------------------------------------------------------
// 主题画像（路由器的输入，来自现有 index.json 的主题记录与宿主 session/list）
// ---------------------------------------------------------------------------

export interface TopicProfile {
  readonly topicId: TopicId
  /** ≤ 24 码点。 */
  readonly title: string
  readonly scope: string
  readonly ownedPaths: readonly RepoPath[]
  readonly aliases: readonly string[]
  readonly sessionId: SessionId | null
  readonly archived: boolean
}

/** 宿主观察到的主题会话状态。 */
export interface TopicRuntime {
  readonly topicId: TopicId
  /** session/list 显示正在运行回合。 */
  readonly running: boolean
  /** 有未完成的评审请求。 */
  readonly pendingReview: boolean
  /** 会话当前上下文用量（token，展示近似值）；拿不到时为 `null`，按回合数降级估算。 */
  readonly contextTokens: number | null
  readonly contextWindow: number | null
  /** 该主题在途工作项改动过的路径（git diff --name-only）。 */
  readonly inFlightPaths: readonly RepoPath[]
}
