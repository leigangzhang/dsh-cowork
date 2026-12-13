/**
 * 新工具的参数与结果。P0 定了四个；P5 加第五个 cowork_document（2026-12-06 用户定：主题对工作项的操作单独成工具，
 * 不借 cowork_task_report；本仓库的 KI-49 工具预算在 V0.7 L8 调整）。同类动作仍用 action 合并。
 *
 * | 工具                | 调用者           | 作用 |
 * |---------------------|------------------|------|
 * | cowork_plan         | master           | propose / import / replan（P5）/ interject、decision_propose、decision_resolve（P7）/ policy / approve / pause / resume / cancel / status |
 * | cowork_plan_submit  | planner 子代理   | 提交计划或补丁（插件校验后入库） |
 * | cowork_task_report  | topic            | 统一上报：progress / done / blocked / question / conflict / replan-request |
 * | cowork_message      | master           | 向主题发 answer / steer / cancel |
 * | cowork_document    | topic            | 对工作项：suggest（建议模式提交修改）/ reply（回复批注），P5；suggest_elements（画布按元素建议），P6 |
 *
 * 工具入口按调用者的 delegationDepth 加门禁：子代理（depth ≥ 1）只能调用
 * cowork_plan_submit，堵住子代理经 cowork_project_init takeOver 抢走 master 的漏洞。
 */
import type {
  ArtifactRef,
  Autonomy,
  InboxItemId,
  DecisionClass,
  DecisionId,
  DecisionStatus,
  InterjectionKind,
  MessageId,
  MessagePriority,
  Plan,
  PlanApprovalMode,
  PlanId,
  PlanStatus,
  RepoPath,
  TaskId,
  TaskStatus,
  TopicId,
  DocumentId,
} from './model.js'
import type { PlanDraft, PlanIssue, PlanPatch } from './patch.js'
import type { ElementChange, TextAnchor } from './document.js'

export const TOOL_NAMES = ['cowork_plan', 'cowork_plan_submit', 'cowork_task_report', 'cowork_message', 'cowork_document'] as const
export type ToolName = (typeof TOOL_NAMES)[number]

/** 调用者身份，由宿主适配器从工具调用上下文得出。 */
export interface ToolCaller {
  readonly role: 'master' | 'topic' | 'subagent'
  readonly sessionId: string
  /** 0 = 会话本身；≥ 1 = 子代理。 */
  readonly delegationDepth: number
  /** role=topic 时的主题 id。 */
  readonly topicId: TopicId | null
}

/** 每个工具允许的调用者角色与最大 delegationDepth。 */
export const TOOL_ACCESS: Readonly<Record<ToolName, { readonly roles: readonly ToolCaller['role'][]; readonly maxDepth: number }>> =
  Object.freeze({
    cowork_plan: { roles: ['master'], maxDepth: 0 },
    cowork_plan_submit: { roles: ['subagent'], maxDepth: 1 },
    cowork_task_report: { roles: ['topic'], maxDepth: 0 },
    cowork_message: { roles: ['master'], maxDepth: 0 },
    cowork_document: { roles: ['topic'], maxDepth: 0 },
  })

// ---------------------------------------------------------------------------
// cowork_plan（master）
// ---------------------------------------------------------------------------

export type CoworkPlanParams =
  /**
   * 启用规划器：预留计划 id（plan.proposed），master 随后派生 planner 子代理，子代理经
   * cowork_plan_submit(kind=plan, planId=预留的 id) 交回整份计划。approval（P7，1.2.0）缺省 always。
   */
  | { readonly action: 'propose'; readonly goal: string; readonly autonomy?: Autonomy; readonly approval?: PlanApprovalMode }
  /** 导入外部计划：直接给草稿，或给外部文件路径由插件解析。 */
  | { readonly action: 'import'; readonly draft: PlanDraft; readonly sourceRef: string }
  /** 长期规则：新增或撤销一条 policy，计划 rev 与 policiesRev 各 +1。 */
  | {
      readonly action: 'policy'
      readonly planId: PlanId
      readonly add?: { readonly text: string; readonly enforcedBy?: string }
      readonly removePolicyId?: string
    }
  /**
   * P5 重规划：准备一份给 planner 子代理的增量简报（plannerBrief），master 随后派生子代理，
   * 子代理经 cowork_plan_submit(kind=patch) 交回补丁。本动作不改计划。
   */
  | { readonly action: 'replan'; readonly planId: PlanId; readonly reason: string; readonly taskIds?: readonly TaskId[] }
  /**
   * P7（1.3.0）：用户中途插话。master 分好类后调用，插件直接执行：decision 原话转发给 taskId 的主题会话（taskId 必填）；
   * policy 新增计划规则；request 回 plannerBrief，master 随后派生 planner 子代理出补丁。
   */
  | {
      readonly action: 'interject'
      readonly planId: PlanId
      readonly kind: InterjectionKind
      readonly text: string
      readonly taskId?: TaskId
    }
  /**
   * P7（1.4.0）：决策记录（模板与生命周期随文档内核迁回，V0.7 L5；写法见决策记录技能）。
   * decision_propose 按 proposed 骨架建记录；decision_resolve 把 proposed 的记录落地（implemented）或驳回（rejected），
   * body 是按目标状态重写过骨架的全文。
   */
  | {
      readonly action: 'decision_propose'
      readonly title: string
      readonly class: DecisionClass
      readonly body: string
      readonly planId?: PlanId
      readonly taskId?: TaskId
      readonly supersedes?: DecisionId
    }
  | {
      readonly action: 'decision_resolve'
      readonly decisionId: DecisionId
      readonly status: Exclude<DecisionStatus, 'proposed'>
      readonly body: string
    }
  | { readonly action: 'approve'; readonly planId: PlanId; readonly rev: number }
  | { readonly action: 'pause'; readonly planId: PlanId; readonly reason: string }
  | { readonly action: 'resume'; readonly planId: PlanId }
  | { readonly action: 'cancel'; readonly planId: PlanId; readonly reason: string }
  | { readonly action: 'status'; readonly planId?: PlanId }

/** cowork_plan 的结果：只回 id、版本和摘要，不回计划全文，保持 master 上下文小。 */
export interface CoworkPlanResult {
  readonly ok: boolean
  readonly planId: PlanId | null
  readonly rev: number | null
  readonly status: PlanStatus | null
  /** ≤ 600 字符的人读摘要。 */
  readonly summary: string
  readonly issues: readonly PlanIssue[]
  /** propose、replan 时：派生 planner 子代理用的种子提示（计划快照 + 目标或重规划原因）。 */
  readonly plannerBrief?: string
  /** decision_propose / decision_resolve 时：记录 id 与它的路径（`.agents/notes/<status>/<class>/<date>-<id>.md`）。 */
  readonly decision?: { readonly decisionId: DecisionId; readonly path: string }
  /** status 时：每个计划一行的状态快照。 */
  readonly snapshot?: readonly PlanStatusLine[]
}

export interface PlanStatusLine {
  readonly planId: PlanId
  readonly goal: string
  readonly status: Plan['status']
  readonly rev: number
  readonly counts: Readonly<Partial<Record<TaskStatus, number>>>
  /** 需要决定的事项数（收件箱）。 */
  readonly pendingDecisions: number
}

// ---------------------------------------------------------------------------
// cowork_plan_submit（planner 子代理）
// ---------------------------------------------------------------------------

export type CoworkPlanSubmitParams =
  /** planId 是 cowork_plan propose 预留的 id（P7 起支持）。 */
  | { readonly kind: 'plan'; readonly planId: PlanId; readonly draft: PlanDraft }
  | { readonly kind: 'patch'; readonly patch: PlanPatch }

export interface CoworkPlanSubmitResult {
  readonly ok: boolean
  readonly planId: PlanId
  readonly rev: number | null
  readonly issues: readonly PlanIssue[]
  /** 子代理只把这句话返回给 master。 */
  readonly summary: string
}

// ---------------------------------------------------------------------------
// cowork_task_report（topic）
// ---------------------------------------------------------------------------

/** 上报类型；`blocked` 对应消息总线的 `blocker`。 */
export const TASK_REPORT_KINDS = ['progress', 'done', 'blocked', 'question', 'conflict', 'replan-request'] as const
export type TaskReportKind = (typeof TASK_REPORT_KINDS)[number]

/** done 时的交接内容，写进 .dsh-cowork/handoffs/。 */
export interface TaskHandoff {
  readonly summary: string
  /** 主题分支的 HEAD。 */
  readonly head: string | null
  readonly changedPaths: readonly RepoPath[]
  /** 跑过的命令与退出码。 */
  readonly commands: readonly { readonly command: string; readonly exitCode: number }[]
  readonly openQuestions: readonly string[]
  readonly outputs: readonly ArtifactRef[]
}

export interface CoworkTaskReportParams {
  readonly kind: TaskReportKind
  readonly taskId: TaskId
  /** 主题看到的计划版本；过期上报照收，但标记给调度器。 */
  readonly planRev: number
  /** ≤ 2000 字符。 */
  readonly body: string
  readonly refs?: readonly ArtifactRef[]
  /** kind=done 必填。 */
  readonly handoff?: TaskHandoff
  /** kind=conflict：与哪些任务或路径冲突。 */
  readonly conflictWith?: { readonly taskIds: readonly TaskId[]; readonly paths: readonly RepoPath[] }
  /** kind=progress：可选的完成度 0–1。 */
  readonly progress?: number
}

export interface CoworkTaskReportResult {
  readonly ok: boolean
  readonly msgId: MessageId
  /** 插件的处理：已记账、已唤醒 master、已写入收件箱。 */
  readonly disposition: 'recorded' | 'woke_master' | 'inbox'
  readonly inboxItemId: InboxItemId | null
  /** 上报后任务的状态。 */
  readonly taskStatus: TaskStatus
}

// ---------------------------------------------------------------------------
// cowork_message（master）
// ---------------------------------------------------------------------------

export const COWORK_MESSAGE_KINDS = ['answer', 'steer', 'cancel'] as const
export type CoworkMessageKind = (typeof COWORK_MESSAGE_KINDS)[number]

export interface CoworkMessageParams {
  readonly kind: CoworkMessageKind
  /** 目标任务；插件据此找到当前 assignment 的会话。 */
  readonly taskId: TaskId
  readonly body: string
  /** answer 时回答的消息。 */
  readonly replyTo?: MessageId
  /** 用户授权或决定的原话转发：保留「【用户原话转发】」标记，插件不改写正文。 */
  readonly verbatimUserQuote?: boolean
  readonly priority?: MessagePriority
}

export interface CoworkMessageResult {
  readonly ok: boolean
  readonly msgId: MessageId
  /** queue = 排队到下一回合；steer = 投到运行中回合；retracted = 撤回了排队消息后取消。 */
  readonly delivery: 'queue' | 'steer' | 'retracted' | 'failed'
}

/** 用户原话转发的固定标记。 */
export const VERBATIM_USER_MARK = '【用户原话转发】'

// ---------------------------------------------------------------------------
// cowork_document（topic，P5）
// ---------------------------------------------------------------------------

/** 一次 suggest 最多带的建议数。 */
export const DOCUMENT_SUGGEST_MAX = 20

/** 一条建议：锚点（主题读到的文档版本里的原文 + 上下文 + 行号）+ 替换文本。 */
export interface SuggestionDraft {
  readonly anchor: TextAnchor
  /** 替换后的文本；删除即空串。 */
  readonly replacement: string
  /** 一句话理由；可以为空串。 */
  readonly rationale: string
  /** 回应的批注；主动提出为 null。 */
  readonly threadId: string | null
}

/** 一次 suggest_elements 最多带的元素修改数（P6）。 */
export const DOCUMENT_ELEMENT_CHANGES_MAX = 50

export type CoworkDocumentParams =
  | { readonly action: 'suggest'; readonly documentId: DocumentId; readonly suggestions: readonly SuggestionDraft[] }
  | { readonly action: 'reply'; readonly threadId: string; readonly body: string }
  /**
   * P6：画布按元素提一条建议（一组元素修改，用户整体接受或拒绝）。
   * baseVersion 取主题读到的元素 version；新增元素 baseVersion 为 null，删除元素 element 为 null。
   */
  | {
      readonly action: 'suggest_elements'
      readonly documentId: DocumentId
      readonly changes: readonly ElementChange[]
      readonly rationale: string
      readonly threadId: string | null
    }

/** 单条被拒的原因；与核心 DocumentError 的代码同名，另加 not_permitted、too_many。 */
export const DOCUMENT_TOOL_ERRORS = [
  'not_permitted',
  'too_many',
  'unknown_item',
  'unknown_thread',
  'empty_body',
  'stale_revision',
  'anchor_not_found',
  'no_change',
  // P6
  'wrong_kind',
  'invalid_scene',
  'invalid_element',
  'duplicate_element',
  'stale_element',
] as const
export type DocumentToolError = (typeof DOCUMENT_TOOL_ERRORS)[number]

export interface CoworkDocumentResult {
  /** 全部成功为 true；有任一条被拒为 false（其余照收）。 */
  readonly ok: boolean
  /** suggest：每条建议一项，按参数顺序；reply、suggest_elements：一项（index 0）。 */
  readonly results: readonly {
    readonly index: number
    /** suggest / suggest_elements 成功时的 suggestionId，reply 成功时的 commentId；被拒为 null。 */
    readonly id: string | null
    readonly error: DocumentToolError | null
  }[]
  /** ≤ 600 字符。 */
  readonly summary: string
}
