/**
 * 计划草稿与增量补丁：planner 子代理经 cowork_plan_submit 提交，导入外部计划经
 * cowork_plan(action=import) 提交，两者都先过插件的确定性校验再入库。
 */
import type {
  Autonomy,
  Feature,
  FeatureId,
  InboxItemId,
  IsoTime,
  PlanBudgets,
  PlanId,
  RepoPath,
  RunParams,
  Task,
  TaskContract,
  TaskId,
  TopicId,
} from './model.js'

/** 草稿里的 Feature：id 由提交者给出（计划内唯一），插件不改写。 */
export interface FeatureDraft {
  readonly featureId: FeatureId
  readonly title: string
  readonly dependsOn: readonly FeatureId[]
  readonly ownedScope: readonly RepoPath[]
  /** 指定复用的主题；不指定由路由器决定。 */
  readonly topicId?: TopicId
}

/** 草稿里的 Task：契约里的 policiesRev 由插件在入库时填写。 */
export interface TaskDraft {
  readonly taskId: TaskId
  readonly featureId: FeatureId
  readonly title: string
  readonly dependsOn: readonly TaskId[]
  readonly contract: Omit<TaskContract, 'policiesRev'>
}

/** 一份完整计划。 */
export interface PlanDraft {
  readonly goal: string
  readonly autonomy?: Autonomy
  readonly budgets?: Partial<PlanBudgets>
  readonly runParams?: Partial<RunParams>
  readonly priority?: number
  /** P8（1.7.0）：计划截止时间；规划器从用户原话（例如「周五前合入」）换算，没有就不给。 */
  readonly deadline?: IsoTime | null
  readonly features: readonly FeatureDraft[]
  readonly tasks: readonly TaskDraft[]
}

/** 补丁操作。运行中的任务只有被显式 cancel 才停止。 */
export type PatchOp =
  | { readonly op: 'add'; readonly features?: readonly FeatureDraft[]; readonly tasks: readonly TaskDraft[] }
  | { readonly op: 'cancel'; readonly taskIds: readonly TaskId[]; readonly reason: string }
  | { readonly op: 'split'; readonly taskId: TaskId; readonly into: readonly TaskDraft[] }
  | { readonly op: 'merge'; readonly taskIds: readonly TaskId[]; readonly into: TaskDraft }
  | { readonly op: 'reorder'; readonly taskId: TaskId; readonly dependsOn: readonly TaskId[] }
  | { readonly op: 'reassign'; readonly taskId: TaskId; readonly featureId: FeatureId }
  | {
      readonly op: 'updateContract'
      readonly taskId: TaskId
      readonly contract: Partial<Omit<TaskContract, 'policiesRev'>>
    }

export interface PlanPatch {
  readonly planId: PlanId
  /** 补丁基于的计划版本；与当前版本不一致时整份拒绝（过期返回直接丢弃）。 */
  readonly baseRev: number
  /** 触发原因与证据摘要，写进活动事件。 */
  readonly reason: string
  readonly ops: readonly PatchOp[]
}

/** 插件校验发现的问题。`error` 拒绝入库；`warning` 入库但需要人工门或改为串行。 */
export interface PlanIssue {
  readonly severity: 'error' | 'warning'
  readonly code:
    | 'cycle'
    | 'unknown_dependency'
    | 'unknown_feature'
    | 'duplicate_id'
    | 'glob_in_scope'
    | 'path_missing'
    | 'scope_overlap'
    | 'too_many_tasks'
    | 'high_risk_gate'
    | 'stale_rev'
    /** P5：补丁的目标计划已是 done / cancelled。 */
    | 'plan_closed'
    /** P5：补丁操作指向本计划里不存在的任务。 */
    | 'unknown_task'
    /** P5：任务已开工或已结束，不能被这个操作修改（见 core/plan-patch.ts）。 */
    | 'task_locked'
    /** P5：补丁后仍有未结束的任务依赖被取消的任务。 */
    | 'cancelled_dependency'
  readonly message: string
  readonly taskIds: readonly TaskId[]
}

/** 单计划任务数上限。 */
export const PLAN_MAX_TASKS = 40

// ---------------------------------------------------------------------------
// P5：补丁提案（需要批准的补丁先成为提案，批准后才写 plan.patched）
// ---------------------------------------------------------------------------

/**
 * 补丁需要批准的原因，按此顺序列出。
 * - manual：计划 autonomy = manual。
 * - high_risk：新增或改契约后的任务 risk = high。
 * - cancels_active：取消了已开工的任务（状态不在 pending / ready / replanning）。
 * - replan_budget：本计划已应用的补丁数 ≥ budgets.maxReplans（超出预算交给用户）。
 */
export const PATCH_APPROVAL_REASONS = ['manual', 'high_risk', 'cancels_active', 'replan_budget'] as const
export type PatchApprovalReason = (typeof PATCH_APPROVAL_REASONS)[number]

/** open：待批准；applied：已应用（写了 plan.patched）；rejected：被驳回；stale：计划版本已变，作废。 */
export const PATCH_PROPOSAL_STATUSES = ['open', 'applied', 'rejected', 'stale'] as const
export type PatchProposalStatus = (typeof PATCH_PROPOSAL_STATUSES)[number]

/** 一份待批准的补丁，连同插件算好的补丁后结果，供 DAG 补丁预览叠加显示。 */
export interface PatchProposal {
  readonly proposalId: string
  readonly planId: PlanId
  readonly patch: PlanPatch
  /** 补丁后新增或内容变化的 Feature 完整快照（不含只改状态的）。 */
  readonly features: readonly Feature[]
  /** 补丁后新增或内容变化的任务完整快照（状态仍是补丁前的；新增任务为 pending）。 */
  readonly tasks: readonly Task[]
  /** 补丁会取消的任务（含 split / merge 的原任务）。 */
  readonly cancelledTaskIds: readonly TaskId[]
  readonly approvalReasons: readonly PatchApprovalReason[]
  /** 只有 warning（有 error 的补丁不会成为提案）。 */
  readonly issues: readonly PlanIssue[]
  /** 对应的收件箱条目（kind = replan）。 */
  readonly inboxItemId: InboxItemId
  readonly status: PatchProposalStatus
  readonly createdAt: IsoTime
  readonly resolvedAt: IsoTime | null
}
