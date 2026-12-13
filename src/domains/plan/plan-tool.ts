/**
 * cowork_plan 的处理：master 的计划命令 → PlanStore。规则以 tests/domains/plan/plan-tool.test.mjs 为准。
 * 结果只回 id、版本、状态和 ≤ 600 字符的摘要，不回计划全文。
 *
 * 0. 门禁：caller.role 不在 TOOL_ACCESS.cowork_plan.roles，或 delegationDepth 超过 maxDepth →
 *    { ok: false, planId: null, rev: null, status: null, summary: '无权调用 cowork_plan', issues: [] }，不调用 store。
 * 1. import：store.importPlan({ draft, sourceRef })。
 *    - 被拒（planId 为 null）：ok false，planId / rev / status 为 null，issues 原样，
 *      summary = `计划未导入：<error 数> 个错误`，后接每个 error 一行 `\n- <message>`。
 *    - 成功：ok true，rev 1，status 'draft'，issues 原样，
 *      summary = `已导入计划 <planId>「<goal>」：<Feature 数> 个 Feature、<任务数> 个任务，<warning 数> 条提醒。批准后开始调度。`
 * 2. approve { planId, rev }：计划不存在 → ok false，summary `计划不存在：<planId>`；
 *    rev ≠ 当前 rev → ok false，summary `计划版本已变：当前 rev <n>`，rev / status 取当前值；
 *    status ≠ draft → ok false，summary `计划不是草稿：<status>`，rev / status 取当前值；
 *    否则 setPlanStatus(planId, 'approved', 'approved')，再 setPlanStatus(planId, 'active', 'started')；
 *    ok true，status 'active'，summary `已批准并开始调度：「<goal>」`。
 * 3. pause / resume / cancel：目标分别为 paused（reason 取参数）/ active（reason 'resumed'）/ cancelled（reason 取参数）。
 *    计划不存在 → 同上；PLAN_TRANSITIONS 不允许 → ok false，summary `不能从 <当前> 变为 <目标>`，不调用 setPlanStatus；
 *    成功 → ok true，status 为目标，summary 分别为 `已暂停` / `已恢复` / `已取消`。
 * 4. status { planId? }：从 snapshot 取计划（给了 planId 只取这一个；不存在 → ok false，summary `计划不存在：<planId>`），
 *    按 createdAt 升序、planId 升序。每个计划一条 PlanStatusLine：
 *      counts 只含数量 > 0 的任务状态；pendingDecisions = 该计划未解决（resolvedAt 为 null）的收件箱条目数。
 *    summary = 每个计划一行 `<planId> <status> rev<rev>：完成 <done>/<任务总数>，待决 <pendingDecisions>`，用 `\n` 连接；
 *    没有计划时为 `没有计划`。ok true；给了 planId 时 planId / rev / status 取该计划，否则为 null。
 * 4b. replan（P5）：交给 replan.ts 的 replanAction，规则与用例在那里（tests/domains/plan/replan.test.mjs）。
 * 5. propose：没传 proposals → ok false，summary `P1 还不支持 propose`；传了（P7，plan-propose.ts）→
 *    r = proposals.propose({ goal, autonomy, approval })；{ ok: r.ok, planId: r.planId, rev: null, status: null, summary: r.summary,
 *    issues: [] }，r.plannerBrief 非 null 时带 plannerBrief。
 *    policy：仍不支持 → ok false，summary `P1 还不支持 policy`。
 * 5b. interject（P7）：没传 interjections → ok false，summary `还不支持 interject`；传了 → interjections.interject(...) 原样返回
 *    （规则在 interjection.ts）。services = { proposals?, interjections?, decisions? }。
 * 5c. decision_propose / decision_resolve（P7，1.4.0）：没传 decisions → ok false，summary `还不支持 <action>`；传了 →
 *    decisions.propose / resolve（规则在 decision.ts）；planId / rev / status 为 null，summary 取结果，成功时带
 *    decision { decisionId, path }。
 * 6. 所有 summary 超过 600 字符时截到 599 个字符再加「…」。issues 除 import 外都是 []。
 */
import {
  PLAN_TRANSITIONS,
  TOOL_ACCESS,
  type CoworkPlanParams,
  type CoworkPlanResult,
  type InboxItem,
  type Plan,
  type PlanId,
  type PlanIssue,
  type PlanStatus,
  type PlanStatusLine,
  type Task,
  type TaskStatus,
  type ToolCaller,
  type DecisionClass,
  type DecisionId,
  type DecisionStatus,
} from '../../protocol/index.js'
import type { PlanStore } from './plan-store.js'
import type { Interjections } from './interjection.js'
import type { PlanProposals } from './plan-propose.js'
import { replanAction } from './replan.js'

/** 决策记录的注入接口；实现留在 document 域，规则在 decision.ts。 */
export interface DecisionResult {
  readonly ok: boolean
  readonly decisionId: DecisionId | null
  readonly path: string | null
  readonly summary: string
}

/** cowork_plan 的 decision_propose / decision_resolve 委托给它。 */
export interface Decisions {
  propose(input: {
    readonly title: string
    readonly class: DecisionClass
    readonly body: string
    readonly planId?: PlanId
    readonly taskId?: Task['taskId']
    readonly supersedes?: DecisionId
  }): Promise<DecisionResult>
  resolve(input: {
    readonly decisionId: DecisionId
    readonly status: Exclude<DecisionStatus, 'proposed'>
    readonly body: string
  }): Promise<DecisionResult>
}

export const PLAN_SUMMARY_MAX_CHARS = 600

const TRUNCATION_MARK = '…'

type ImportParams = Extract<CoworkPlanParams, { readonly action: 'import' }>
type ApproveParams = Extract<CoworkPlanParams, { readonly action: 'approve' }>
type ChangeStatusParams = Extract<CoworkPlanParams, { readonly action: 'pause' | 'resume' | 'cancel' }>
type StatusParams = Extract<CoworkPlanParams, { readonly action: 'status' }>
type ProposeParams = Extract<CoworkPlanParams, { readonly action: 'propose' }>
type InterjectParams = Extract<CoworkPlanParams, { readonly action: 'interject' }>
type DecisionParams = Extract<CoworkPlanParams, { readonly action: 'decision_propose' | 'decision_resolve' }>
type StoreParams = Extract<
  CoworkPlanParams,
  { readonly action: 'import' | 'approve' | 'pause' | 'resume' | 'cancel' | 'status' | 'replan' }
>
type ServiceParams = Extract<
  CoworkPlanParams,
  { readonly action: 'propose' | 'interject' | 'decision_propose' | 'decision_resolve' | 'policy' }
>

interface PlanServices {
  readonly proposals?: PlanProposals
  readonly interjections?: Interjections
  readonly decisions?: Decisions
}

function limitSummary(summary: string): string {
  return summary.length > PLAN_SUMMARY_MAX_CHARS
    ? `${summary.slice(0, PLAN_SUMMARY_MAX_CHARS - 1)}${TRUNCATION_MARK}`
    : summary
}

interface PlanResultInput {
  readonly ok: boolean
  readonly planId: PlanId | null
  readonly rev: number | null
  readonly status: PlanStatus | null
  readonly summary: string
  readonly issues?: readonly PlanIssue[]
  readonly snapshot?: readonly PlanStatusLine[]
}

/** 只带用例会检查的字段；可选字段缺省时不出现，避免往结果里塞 undefined。 */
function planResult(input: PlanResultInput): CoworkPlanResult {
  const base: CoworkPlanResult = {
    ok: input.ok,
    planId: input.planId,
    rev: input.rev,
    status: input.status,
    summary: limitSummary(input.summary),
    issues: input.issues ?? [],
  }
  return input.snapshot === undefined ? base : { ...base, snapshot: input.snapshot }
}

function unknownPlan(planId: PlanId): CoworkPlanResult {
  return planResult({ ok: false, planId, rev: null, status: null, summary: `计划不存在：${planId}` })
}

/** 协议新增 action 却没在这里处理：让类型检查先失败，运行到这里的只能是越界的值。 */
function unknownAction(action: never): never {
  throw new Error(`未处理的 cowork_plan action：${(action as { readonly action: string }).action}`)
}

async function importPlan(store: PlanStore, params: ImportParams): Promise<CoworkPlanResult> {
  const { planId, issues } = await store.importPlan({ draft: params.draft, sourceRef: params.sourceRef })
  if (planId === null) {
    const errors = issues.filter((issue) => issue.severity === 'error')
    const summary = [`计划未导入：${errors.length} 个错误`, ...errors.map((issue) => `- ${issue.message}`)].join('\n')
    return planResult({ ok: false, planId: null, rev: null, status: null, summary, issues })
  }
  const warnings = issues.filter((issue) => issue.severity === 'warning').length
  const summary = `已导入计划 ${planId}「${params.draft.goal}」：${params.draft.features.length} 个 Feature、${params.draft.tasks.length} 个任务，${warnings} 条提醒。批准后开始调度。`
  return planResult({ ok: true, planId, rev: 1, status: 'draft', summary, issues })
}

async function approvePlan(store: PlanStore, params: ApproveParams): Promise<CoworkPlanResult> {
  const plan = (await store.snapshot()).plans.get(params.planId)
  if (plan === undefined) return unknownPlan(params.planId)
  if (plan.rev !== params.rev) {
    return planResult({
      ok: false,
      planId: plan.planId,
      rev: plan.rev,
      status: plan.status,
      summary: `计划版本已变：当前 rev ${plan.rev}`,
    })
  }
  if (plan.status !== 'draft') {
    return planResult({
      ok: false,
      planId: plan.planId,
      rev: plan.rev,
      status: plan.status,
      summary: `计划不是草稿：${plan.status}`,
    })
  }
  await store.setPlanStatus(plan.planId, 'approved', 'approved')
  await store.setPlanStatus(plan.planId, 'active', 'started')
  return planResult({
    ok: true,
    planId: plan.planId,
    rev: plan.rev,
    status: 'active',
    summary: `已批准并开始调度：「${plan.goal}」`,
  })
}

interface StatusChange {
  readonly to: PlanStatus
  readonly reason: string
  readonly summary: string
}

function statusChange(params: ChangeStatusParams): StatusChange {
  if (params.action === 'pause') return { to: 'paused', reason: params.reason, summary: '已暂停' }
  if (params.action === 'resume') return { to: 'active', reason: 'resumed', summary: '已恢复' }
  return { to: 'cancelled', reason: params.reason, summary: '已取消' }
}

async function changeStatus(store: PlanStore, params: ChangeStatusParams): Promise<CoworkPlanResult> {
  const plan = (await store.snapshot()).plans.get(params.planId)
  if (plan === undefined) return unknownPlan(params.planId)
  const change = statusChange(params)
  if (!PLAN_TRANSITIONS[plan.status].includes(change.to)) {
    return planResult({
      ok: false,
      planId: plan.planId,
      rev: plan.rev,
      status: plan.status,
      summary: `不能从 ${plan.status} 变为 ${change.to}`,
    })
  }
  await store.setPlanStatus(plan.planId, change.to, change.reason)
  return planResult({
    ok: true,
    planId: plan.planId,
    rev: plan.rev,
    status: change.to,
    summary: change.summary,
  })
}

function comparePlans(left: Plan, right: Plan): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  return left.planId < right.planId ? -1 : 1 // planId 是 Map 的键，不会相等。
}

function taskCounts(tasks: readonly Task[], planId: PlanId): {
  readonly counts: Partial<Record<TaskStatus, number>>
  readonly total: number
} {
  const counts: Partial<Record<TaskStatus, number>> = {}
  let total = 0
  for (const task of tasks) {
    if (task.planId !== planId) continue
    total += 1
    counts[task.status] = (counts[task.status] ?? 0) + 1
  }
  return { counts, total }
}

/** 一个计划的一行快照，同时给出摘要里的那一行文字。 */
function statusLine(plan: Plan, tasks: readonly Task[], inbox: readonly InboxItem[]): {
  readonly line: PlanStatusLine
  readonly text: string
} {
  const { counts, total } = taskCounts(tasks, plan.planId)
  const pendingDecisions = inbox.filter((item) => item.planId === plan.planId && item.resolvedAt === null).length
  const line: PlanStatusLine = {
    planId: plan.planId,
    goal: plan.goal,
    status: plan.status,
    rev: plan.rev,
    counts,
    pendingDecisions,
  }
  const text = `${plan.planId} ${plan.status} rev${plan.rev}：完成 ${counts.done ?? 0}/${total}，待决 ${pendingDecisions}`
  return { line, text }
}

async function planStatus(store: PlanStore, params: StatusParams): Promise<CoworkPlanResult> {
  const projection = await store.snapshot()
  const tasks = [...projection.tasks.values()]
  const inbox = [...projection.inbox.values()]

  if (params.planId !== undefined) {
    const plan = projection.plans.get(params.planId)
    if (plan === undefined) return unknownPlan(params.planId)
    const { line, text } = statusLine(plan, tasks, inbox)
    return planResult({
      ok: true,
      planId: plan.planId,
      rev: plan.rev,
      status: plan.status,
      summary: text,
      snapshot: [line],
    })
  }

  const rows = [...projection.plans.values()].sort(comparePlans).map((plan) => statusLine(plan, tasks, inbox))
  return planResult({
    ok: true,
    planId: null,
    rev: null,
    status: null,
    summary: rows.length === 0 ? '没有计划' : rows.map((row) => row.text).join('\n'),
    snapshot: rows.map((row) => row.line),
  })
}

function hasPlanAccess(caller: ToolCaller): boolean {
  const access = TOOL_ACCESS.cowork_plan
  return access.roles.includes(caller.role) && !(caller.delegationDepth > access.maxDepth)
}

async function proposeAction(proposals: PlanProposals | undefined, params: ProposeParams): Promise<CoworkPlanResult> {
  if (proposals === undefined) {
    return planResult({ ok: false, planId: null, rev: null, status: null, summary: 'P1 还不支持 propose' })
  }
  const proposed = await proposals.propose({
    goal: params.goal,
    ...(params.autonomy === undefined ? {} : { autonomy: params.autonomy }),
    ...(params.approval === undefined ? {} : { approval: params.approval }),
  })
  const result = planResult({ ok: proposed.ok, planId: proposed.planId, rev: null, status: null, summary: proposed.summary })
  return proposed.plannerBrief === null ? result : { ...result, plannerBrief: proposed.plannerBrief }
}

async function interjectAction(
  interjections: Interjections | undefined,
  caller: ToolCaller,
  params: InterjectParams,
): Promise<CoworkPlanResult> {
  if (interjections === undefined) {
    return planResult({ ok: false, planId: null, rev: null, status: null, summary: '还不支持 interject' })
  }
  return interjections.interject({
    planId: params.planId,
    kind: params.kind,
    text: params.text,
    ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
    sessionId: caller.sessionId,
  })
}

async function decisionAction(
  decisions: Decisions | undefined,
  params: DecisionParams,
): Promise<CoworkPlanResult> {
  if (decisions === undefined) {
    return planResult({ ok: false, planId: null, rev: null, status: null, summary: `还不支持 ${params.action}` })
  }
  const done = params.action === 'decision_propose'
    ? await decisions.propose({
      title: params.title,
      class: params.class,
      body: params.body,
      ...(params.planId === undefined ? {} : { planId: params.planId }),
      ...(params.taskId === undefined ? {} : { taskId: params.taskId }),
      ...(params.supersedes === undefined ? {} : { supersedes: params.supersedes }),
    })
    : await decisions.resolve({ decisionId: params.decisionId, status: params.status, body: params.body })
  const result = planResult({ ok: done.ok, planId: null, rev: null, status: null, summary: done.summary })
  return done.decisionId === null || done.path === null
    ? result
    : { ...result, decision: { decisionId: done.decisionId, path: done.path } }
}

async function handleServiceAction(
  caller: ToolCaller,
  params: ServiceParams,
  services: PlanServices,
): Promise<CoworkPlanResult> {
  switch (params.action) {
    case 'propose':
      return proposeAction(services.proposals, params)
    case 'interject':
      return interjectAction(services.interjections, caller, params)
    case 'decision_propose':
    case 'decision_resolve':
      return decisionAction(services.decisions, params)
    case 'policy':
      return planResult({ ok: false, planId: null, rev: null, status: null, summary: `P1 还不支持 ${params.action}` })
  }
}

async function handleStoreAction(store: PlanStore, params: StoreParams): Promise<CoworkPlanResult> {
  switch (params.action) {
    case 'import':
      return importPlan(store, params)
    case 'approve':
      return approvePlan(store, params)
    case 'pause':
    case 'resume':
    case 'cancel':
      return changeStatus(store, params)
    case 'status':
      return planStatus(store, params)
    case 'replan':
      return replanAction(store, params)
    default:
      return unknownAction(params)
  }
}

export async function handleCoworkPlan(
  store: PlanStore,
  caller: ToolCaller,
  params: CoworkPlanParams,
  services: { readonly proposals?: PlanProposals; readonly interjections?: Interjections; readonly decisions?: Decisions } = {},
): Promise<CoworkPlanResult> {
  if (!hasPlanAccess(caller)) {
    return planResult({ ok: false, planId: null, rev: null, status: null, summary: '无权调用 cowork_plan' })
  }

  switch (params.action) {
    case 'propose':
    case 'interject':
    case 'decision_propose':
    case 'decision_resolve':
    case 'policy':
      return handleServiceAction(caller, params, services)
    default:
      return handleStoreAction(store, params)
  }
}
