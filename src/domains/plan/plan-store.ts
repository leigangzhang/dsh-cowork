/**
 * 计划存储：事件日志之上的命令与快照。规则以 tests/domains/plan/plan-store.test.mjs 为准。
 *
 * - 读：`snapshot()` = 读出全部事件，用 projectEvents 从空投影折叠。
 * - 写：命令先校验，通过后一次 `events.append` 追加本命令的全部事件，再把每条已写入的事件
 *   经 `publisher.publish(projectId, { type: 'event', event })` 推给面板。命令被拒时不追加、不推送。
 * - 所有事件 actor = 'plugin'，at = clock.now()，projectId = 创建时给的 projectId。
 *
 * importPlan({ draft, sourceRef })：
 * 1. issues = validatePlanDraft(draft, { pathExists })，再加上与项目已有对象的冲突：featureId、taskId 在整个项目内唯一，
 *    与快照里已有的重复时，每个重复的 Feature 加一条 duplicate_id（taskIds: []），每个重复的任务加一条（taskIds: [该任务]）。
 *    合并后按 PLAN_ISSUE_ORDER 排序，同类按 taskIds 首元素升序（空列表在前）。
 *    有任何 error → 返回 { planId: null, issues }，不写事件、不消耗 id。
 * 2. 否则 planId = input.planId ?? options.newPlanId()（P7：给了 planId 时 source.kind 为 'planner'），追加两条事件：
 *    - plan.created：
 *      plan = { planId, projectId, rev: 1, goal, status: 'draft', autonomy: draft.autonomy ?? 'manual',
 *               budgets: { ...DEFAULT_BUDGETS, ...draft.budgets }, policies: [], policiesRev: 0,
 *               source: { kind: 给了 planId ? 'planner' : 'import', ref: sourceRef }, runParams: draft.runParams ?? {},
 *               priority: draft.priority ?? 0, createdAt: now, updatedAt: now }
 *      P8（1.7.0）：draft.deadline 非 null 时 plan 另带 deadline = new Date(draft.deadline).toISOString()；否则不带这个字段
 *      （用例在 tests/domains/plan/plan-timeline.test.mjs）。
 *      features：按草稿顺序，{ featureId, planId, title, dependsOn, topicId: draft.topicId ?? null, ownedScope, status: 'pending' }
 *      tasks：按草稿顺序，{ taskId, planId, featureId, title, contract: { ...draft.contract, policiesRev: 0 }, dependsOn,
 *               status: 'pending', gate: risk = high ? 'pending' : 'none', attempts: 0, planRev: 1,
 *               readySince: null, documentId: null }
 *    - plan.validated：{ planId, rev: 1, issues }（issues 只剩 warning，可能为空）
 *    返回 { planId, issues }。
 *
 * setPlanStatus(planId, to, reason)：
 * - 计划不存在 → 抛 PlanCommandError('unknown_plan')；PLAN_TRANSITIONS 不允许 → 抛 PlanCommandError('illegal_status')。
 * - 否则追加 plan.status_changed { planId, rev: 当前 rev, from, to, reason }。
 *
 */
import {
  DEFAULT_BUDGETS,
  PLAN_TRANSITIONS,
  type DomainEvent,
  type Feature,
  type NewDomainEvent,
  type Plan,
  type PlanDraft,
  type PlanId,
  type PlanIssue,
  type ProjectId,
  type RepoPath,
  type Task,
} from '../../protocol/index.js'
import type { Ports } from './ports.js'
import { PlanCommandError } from './errors.js'
import { EMPTY_PROJECTION, projectEvents, type Projection } from './plan-projection.js'
import { PLAN_ISSUE_ORDER, validatePlanDraft } from './plan-validate.js'

export interface PlanStoreOptions {
  /** 仓库里是否存在该路径（传给 validatePlanDraft）。 */
  readonly pathExists: (path: RepoPath) => boolean
  /** 新计划 id；宿主适配器用随机 id，测试用确定的序列。 */
  readonly newPlanId: () => PlanId
}

export interface PlanStore {
  snapshot(): Promise<Projection>
  /**
   * planId（P7）：规划器提交的整份计划用 propose 预留的 id，不再取 newPlanId；source.kind 随之为 'planner'。
   */
  importPlan(input: {
    readonly draft: PlanDraft
    readonly sourceRef: string
    readonly planId?: PlanId
  }): Promise<{ readonly planId: PlanId | null; readonly issues: readonly PlanIssue[] }>
  setPlanStatus(planId: PlanId, to: Plan['status'], reason: string): Promise<void>
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** 与 validatePlanDraft 相同的输出顺序：先按问题类别，再按 taskIds 首元素（空列表在前）。 */
function sortIssues(issues: readonly PlanIssue[]): PlanIssue[] {
  const rank = new Map<PlanIssue['code'], number>(
    PLAN_ISSUE_ORDER.map((code, index) => [code, index]),
  )
  const rankOf = (code: PlanIssue['code']): number => rank.get(code) ?? PLAN_ISSUE_ORDER.length
  return [...issues].sort((left, right) => {
    const byCode = rankOf(left.code) - rankOf(right.code)
    if (byCode !== 0) return byCode
    // 首元素也由下面的循环从 index 0 比较，不再单独短路。
    const length = Math.min(left.taskIds.length, right.taskIds.length)
    for (let index = 0; index < length; index++) {
      const compared = compareText(left.taskIds[index] as string, right.taskIds[index] as string)
      if (compared !== 0) return compared
    }
    return left.taskIds.length - right.taskIds.length
  })
}

/** 项目内已有的 featureId / taskId 与草稿冲突时的 duplicate_id。 */
function projectConflicts(draft: PlanDraft, snapshot: Projection): PlanIssue[] {
  const conflicts: PlanIssue[] = []
  for (const feature of draft.features) {
    if (snapshot.features.has(feature.featureId)) {
      conflicts.push({
        severity: 'error',
        code: 'duplicate_id',
        message: `Feature id 已被项目中的计划使用：${feature.featureId}`,
        taskIds: [],
      })
    }
  }
  for (const task of draft.tasks) {
    if (snapshot.tasks.has(task.taskId)) {
      conflicts.push({
        severity: 'error',
        code: 'duplicate_id',
        message: `任务 id 已被项目中的计划使用：${task.taskId}`,
        taskIds: [task.taskId],
      })
    }
  }
  return conflicts
}

export function createPlanStore(projectId: ProjectId, ports: Ports, options: PlanStoreOptions): PlanStore {
  const readSnapshot = async (): Promise<Projection> => {
    const events = await ports.events.read()
    return projectEvents(EMPTY_PROJECTION, events)
  }

  const publish = (events: readonly DomainEvent[]): void => {
    for (const event of events) {
      ports.publisher.publish(projectId, { type: 'event', event })
    }
  }

  return {
    snapshot: readSnapshot,

    async importPlan({ draft, sourceRef, planId: reserved }) {
      const snapshot = await readSnapshot()
      const issues = sortIssues([
        ...validatePlanDraft(draft, { pathExists: options.pathExists }),
        ...projectConflicts(draft, snapshot),
      ])
      if (issues.some((issue) => issue.severity === 'error')) {
        return { planId: null, issues }
      }

      const now = ports.clock.now()
      const planId = reserved ?? options.newPlanId()
      const plan: Plan = {
        planId,
        projectId,
        rev: 1,
        goal: draft.goal,
        status: 'draft',
        autonomy: draft.autonomy ?? 'manual',
        budgets: { ...DEFAULT_BUDGETS, ...(draft.budgets ?? {}) },
        policies: [],
        policiesRev: 0,
        source: { kind: reserved === undefined ? 'import' : 'planner', ref: sourceRef },
        runParams: draft.runParams ?? {},
        priority: draft.priority ?? 0,
        ...(draft.deadline === null || draft.deadline === undefined
          ? {}
          : { deadline: new Date(draft.deadline).toISOString() }),
        createdAt: now,
        updatedAt: now,
      }
      const features: Feature[] = draft.features.map((feature) => ({
        featureId: feature.featureId,
        planId,
        title: feature.title,
        dependsOn: feature.dependsOn,
        topicId: feature.topicId ?? null,
        ownedScope: feature.ownedScope,
        status: 'pending',
      }))
      const tasks: Task[] = draft.tasks.map((task) => ({
        taskId: task.taskId,
        planId,
        featureId: task.featureId,
        title: task.title,
        contract: { ...task.contract, policiesRev: 0 },
        dependsOn: task.dependsOn,
        status: 'pending',
        gate: task.contract.risk === 'high' ? 'pending' : 'none',
        attempts: 0,
        planRev: 1,
        readySince: null,
        documentId: null,
      }))

      const created: NewDomainEvent = {
        at: now,
        projectId,
        type: 'plan.created',
        actor: 'plugin',
        payload: { plan, features, tasks },
      }
      const validated: NewDomainEvent = {
        at: now,
        projectId,
        type: 'plan.validated',
        actor: 'plugin',
        payload: { planId, rev: 1, issues },
      }
      const written = await ports.events.append([created, validated])
      publish(written)
      return { planId, issues }
    },

    async setPlanStatus(planId, to, reason) {
      const snapshot = await readSnapshot()
      const plan = snapshot.plans.get(planId)
      if (plan === undefined) {
        throw new PlanCommandError('unknown_plan', `计划不存在：${planId}`)
      }
      if (!PLAN_TRANSITIONS[plan.status].includes(to)) {
        throw new PlanCommandError('illegal_status', `计划状态不能从 ${plan.status} 变成 ${to}`)
      }
      const event: NewDomainEvent = {
        at: ports.clock.now(),
        projectId,
        type: 'plan.status_changed',
        actor: 'plugin',
        payload: { planId, rev: plan.rev, from: plan.status, to, reason },
      }
      const written = await ports.events.append([event])
      publish(written)
    },

  }
}
