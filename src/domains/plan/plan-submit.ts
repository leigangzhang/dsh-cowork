/**
 * 补丁入库（P5，S4 / S6）：cowork_plan_submit(kind=patch) 与补丁提案的批准 / 驳回。规则以 tests/domains/plan/plan-submit.test.mjs 为准。
 * 补丁的语义（每种操作、校验、是否需要批准）全部在 plan-patch.ts 的 planPatch；本模块只读快照、调用 planPatch、写事件。
 *
 * createPatchCommands(deps)：所有事件 projectId = deps.projectId，at = clock.now()，一个命令一次 events.append，
 * 写入后逐条经 publisher.publish(projectId, { type: 'event', event }) 推送。被拒（返回 rejected 或抛错）时不写事件、不推送。
 *
 * 一、patchInput(snapshot, events, planId)：给 planPatch 的输入。
 *    plan = 快照里的计划；features / tasks = 快照里 planId 相同的（Map 插入顺序）；assignments = taskId 属于这些任务的；
 *    takenIds = 快照里其他计划的全部 featureId 与 taskId；replans = 事件里 type = plan.patched 且 payload.planId 相同的条数。
 *
 * 二、submitPatch(patch, actor)：
 *    1. 计划不存在 → 抛 PlanCommandError('unknown_plan')。
 *    2. outcome = planPatch(patchInput(...), patch, { pathExists })。result 为 null →
 *       返回 { status: 'rejected', rev: null, proposalId: null, issues }。
 *    3. needsApproval = false → 写「应用事件」（第四节），返回 { status: 'applied', rev: toRev, proposalId: null, issues }。
 *    4. needsApproval = true → proposalId = deps.newProposalId()，itemId = deps.newInboxItemId()，依次写：
 *       - plan.patch_proposed { proposal: { proposalId, planId, patch, features, tasks, cancelledTaskIds, approvalReasons,
 *         issues, inboxItemId: itemId, status: 'open', createdAt: now, resolvedAt: null } }（features、tasks 等取 result）
 *       - inbox.item_added { item: { itemId, kind: 'replan', priority: 'normal', title: `重规划：${patchTitle(patch.reason)}`,
 *         body: proposalBody(result), planId, taskId: null, msgId: null,
 *         actions: [{ actionId: 'apply_patch', label: '批准补丁', primary: true }, { actionId: 'reject_patch', label: '驳回', primary: false }],
 *         createdAt: now, resolvedAt: null } }
 *       返回 { status: 'proposed', rev: 计划当前 rev, proposalId, issues }。
 *    事件 actor 取参数 actor（planner 或 master）。
 *
 * 三、resolveProposal(proposalId, decision, note)：decision = 'apply' | 'reject'，actor 'user'。
 *    1. 提案不存在 → 抛 PatchCommandError('unknown_proposal')；status ≠ open → 抛 PatchCommandError('proposal_closed')。
 *    2. 先写 inbox.item_resolved { itemId: proposal.inboxItemId, resolution }（条目已关闭则不写这一条），
 *       resolution = `${decision === 'apply' ? 'apply_patch' : 'reject_patch'}`，note 去首尾空白后非空时再接 `：<note>`。
 *    3. reject → plan.patch_resolved { proposalId, status: 'rejected', toRev: null }；返回 { status: 'rejected', rev: null, issues: [] }。
 *    4. apply → 用当前快照重新跑 planPatch(patchInput(...), proposal.patch, ...)（用户已批准，忽略 needsApproval）：
 *       - result 为 null（计划已变、操作不再合法）→ plan.patch_resolved { status: 'stale', toRev: null }；
 *         返回 { status: 'stale', rev: null, issues: outcome.issues }。
 *       - 否则 → 应用事件（第四节），最后 plan.patch_resolved { status: 'applied', toRev }；返回 { status: 'applied', rev: toRev, issues }。
 *    第 2–4 步的事件在同一次 append 里。
 *
 * 四、应用事件（按顺序）：
 *    plan.patched { planId, fromRev: plan.rev, toRev, patch, features: result.features, tasks: result.tasks }；
 *    每条 result.releases → assignment.released { assignmentId, reason: 'cancelled' }；
 *    每条 result.transitions → task.status_changed { taskId, from, to, cause: 'patch_applied', note: patch.reason }。
 *
 * 五、文案：
 *    patchTitle(reason) = reason 第一行去首尾空白，超过 40 个字符截到 39 个再加「…」；为空时为「未说明原因」。
 *    proposalBody(result) = 下列非空的行用 `\n` 连接：
 *      `新增 <n> 个任务：<id>、<id>…`（新增任务 = result.tasks 里不在原计划的）、
 *      `修改 <n> 个任务：…`（result.tasks 里原有的）、`取消 <n> 个任务：…`（cancelledTaskIds）、
 *      `需要批准：<原因>`（approvalReasons 按 manual → 计划设为手动批准、high_risk → 含高风险任务、
 *       cancels_active → 会取消已开工的任务、replan_budget → 重规划次数已到预算，用「、」连接）。
 *      id 列表用「、」连接，按 result 中的顺序。
 *
 * 六、handlePlanSubmit(caller, params, commands)：cowork_plan_submit 的处理。
 *    - 门禁同 plan-tool：caller.role 不在 TOOL_ACCESS.cowork_plan_submit.roles 或 delegationDepth 超过 maxDepth →
 *      { ok: false, planId: params 里的 planId, rev: null, issues: [], summary: '无权调用 cowork_plan_submit' }。
 *    - kind = 'plan'：没传 proposals → ok false，summary `P5 还不支持提交整份计划，请用 cowork_plan import`；
 *      传了（P7，plan-propose.ts）→ outcome = proposals.submitPlan(planId, draft)，ok / summary 取 submitSummary，
 *      rev：started / awaiting_approval 为 1，其他 null；issues：rejected / started / awaiting_approval 取 outcome.issues，其他 []。
 *    - kind = 'patch'：commands.submitPatch(patch, 'planner')；计划不存在（PlanCommandError unknown_plan）→
 *      ok false，summary `计划不存在：<planId>`。
 *      rejected → ok false，summary `补丁未通过：<error 数> 个错误`，后接每个 error 一行 `\n- <message>`；
 *      applied → ok true，summary `补丁已应用：rev <rev>`；
 *      proposed → ok true，summary `补丁待批准（<proposalId>），已进收件箱`。
 *      rev 取返回值，issues 原样。summary 超过 600 字符按 plan-tool 的规则截断。
 */
import {
  TOOL_ACCESS,
  type CoworkPlanSubmitParams,
  type CoworkPlanSubmitResult,
  type DomainEvent,
  type EventActor,
  type InboxItem,
  type InboxItemId,
  type IsoTime,
  type NewDomainEvent,
  type PatchApprovalReason,
  type PatchProposal,
  type Plan,
  type PlanId,
  type PlanIssue,
  type PlanPatch,
  type ProjectId,
  type RepoPath,
  type TaskId,
  type ToolCaller,
} from '../../protocol/index.js'
import type { Ports } from './ports.js'
import { PlanCommandError } from './errors.js'
import { planPatch, type PatchInput, type PatchResult } from './plan-patch.js'
import { submitSummary, type PlanProposals } from './plan-propose.js'
import { EMPTY_PROJECTION, projectEvents, type Projection } from './plan-projection.js'
import { PLAN_SUMMARY_MAX_CHARS } from './plan-tool.js'

export type PatchCommandErrorCode = 'unknown_proposal' | 'proposal_closed'

/** 提案命令被拒：不写事件。 */
export class PatchCommandError extends Error {
  readonly code: PatchCommandErrorCode
  constructor(code: PatchCommandErrorCode, detail: string) {
    super(detail)
    this.name = 'PatchCommandError'
    this.code = code
  }
}

export interface PatchCommandDeps {
  readonly projectId: ProjectId
  readonly ports: Ports
  readonly pathExists: (path: RepoPath) => boolean
  readonly newProposalId: () => string
  readonly newInboxItemId: () => InboxItemId
}

export interface SubmitPatchResult {
  readonly status: 'rejected' | 'applied' | 'proposed'
  readonly rev: number | null
  readonly proposalId: string | null
  readonly issues: readonly PlanIssue[]
}

export interface ResolveProposalResult {
  readonly status: 'applied' | 'rejected' | 'stale'
  readonly rev: number | null
  readonly issues: readonly PlanIssue[]
}

export interface PatchCommands {
  submitPatch(patch: PlanPatch, actor: Extract<EventActor, 'planner' | 'master'>): Promise<SubmitPatchResult>
  resolveProposal(proposalId: string, decision: 'apply' | 'reject', note: string): Promise<ResolveProposalResult>
}

export function patchInput(snapshot: Projection, events: readonly DomainEvent[], planId: PlanId): PatchInput {
  const plan = snapshot.plans.get(planId)
  if (plan === undefined) throw new PlanCommandError('unknown_plan', `计划不存在：${planId}`)

  const features = [...snapshot.features.values()].filter((feature) => feature.planId === planId)
  const tasks = [...snapshot.tasks.values()].filter((task) => task.planId === planId)
  const taskIds = new Set(tasks.map((task) => task.taskId))
  const assignments = [...snapshot.assignments.values()].filter((assignment) => taskIds.has(assignment.taskId))

  const takenIds = new Set<string>()
  for (const feature of snapshot.features.values()) {
    if (feature.planId !== planId) takenIds.add(feature.featureId)
  }
  for (const task of snapshot.tasks.values()) {
    if (task.planId !== planId) takenIds.add(task.taskId)
  }

  const replans = events.filter(
    (event) => event.type === 'plan.patched' && event.payload.planId === planId,
  ).length

  return { plan, features, tasks, assignments, takenIds, replans }
}

const APPROVAL_TEXT: Readonly<Record<PatchApprovalReason, string>> = {
  manual: '计划设为手动批准',
  high_risk: '含高风险任务',
  cancels_active: '会取消已开工的任务',
  replan_budget: '重规划次数已到预算',
}

/** 提案标题：原因第一行，超过 40 个字符截到 39 个再加省略号。 */
function patchTitle(reason: string): string {
  const firstLine = (reason.split('\n')[0] ?? '').trim()
  if (firstLine === '') return '未说明原因'
  return firstLine.length > 40 ? `${firstLine.slice(0, 39)}…` : firstLine
}

function proposalBody(result: PatchResult, existingTaskIds: ReadonlySet<TaskId>): string {
  const created = result.tasks.filter((task) => !existingTaskIds.has(task.taskId)).map((task) => task.taskId)
  const changed = result.tasks.filter((task) => existingTaskIds.has(task.taskId)).map((task) => task.taskId)
  const lines: string[] = []
  if (created.length > 0) lines.push(`新增 ${created.length} 个任务：${created.join('、')}`)
  if (changed.length > 0) lines.push(`修改 ${changed.length} 个任务：${changed.join('、')}`)
  if (result.cancelledTaskIds.length > 0) {
    lines.push(`取消 ${result.cancelledTaskIds.length} 个任务：${result.cancelledTaskIds.join('、')}`)
  }
  if (result.approvalReasons.length > 0) {
    lines.push(`需要批准：${result.approvalReasons.map((reason) => APPROVAL_TEXT[reason]).join('、')}`)
  }
  return lines.join('\n')
}

/** 一次补丁的写入事件：plan.patched，然后释放 assignment，最后任务状态变更。 */
function applyEvents(
  plan: Plan,
  result: PatchResult,
  patch: PlanPatch,
  now: IsoTime,
  projectId: ProjectId,
  actor: EventActor,
): NewDomainEvent[] {
  const events: NewDomainEvent[] = [
    {
      at: now,
      projectId,
      type: 'plan.patched',
      actor,
      payload: {
        planId: plan.planId,
        fromRev: plan.rev,
        toRev: result.toRev,
        patch,
        features: result.features,
        tasks: result.tasks,
      },
    },
  ]
  for (const release of result.releases) {
    events.push({
      at: now,
      projectId,
      type: 'assignment.released',
      actor,
      payload: { assignmentId: release.assignmentId, reason: release.reason },
    })
  }
  for (const transition of result.transitions) {
    events.push({
      at: now,
      projectId,
      type: 'task.status_changed',
      actor,
      payload: {
        taskId: transition.taskId,
        from: transition.from,
        to: transition.to,
        cause: transition.cause,
        note: patch.reason,
      },
    })
  }
  return events
}

export function createPatchCommands(deps: PatchCommandDeps): PatchCommands {
  const readSnapshot = async (): Promise<Projection> =>
    projectEvents(EMPTY_PROJECTION, await deps.ports.events.read())

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    if (events.length === 0) return
    const written = await deps.ports.events.append(events)
    for (const event of written) {
      deps.ports.publisher.publish(deps.projectId, { type: 'event', event })
    }
  }

  const resolvedEvent = (
    proposalId: string,
    status: 'applied' | 'rejected' | 'stale',
    toRev: number | null,
    now: IsoTime,
  ): NewDomainEvent => ({
    at: now,
    projectId: deps.projectId,
    type: 'plan.patch_resolved',
    actor: 'user',
    payload: { proposalId, status, toRev },
  })

  return {
    async submitPatch(patch, actor) {
      const snapshot = await readSnapshot()
      const plan = snapshot.plans.get(patch.planId)
      if (plan === undefined) throw new PlanCommandError('unknown_plan', `计划不存在：${patch.planId}`)

      const events = await deps.ports.events.read()
      const input = patchInput(snapshot, events, patch.planId)
      const outcome = planPatch(input, patch, { pathExists: deps.pathExists })
      if (outcome.result === null) {
        return { status: 'rejected', rev: null, proposalId: null, issues: outcome.issues }
      }

      const result = outcome.result
      const now = deps.ports.clock.now()
      if (!result.needsApproval) {
        await append(applyEvents(plan, result, patch, now, deps.projectId, actor))
        return { status: 'applied', rev: result.toRev, proposalId: null, issues: outcome.issues }
      }

      const proposalId = deps.newProposalId()
      const inboxItemId = deps.newInboxItemId()
      const proposal: PatchProposal = {
        proposalId,
        planId: plan.planId,
        patch,
        features: result.features,
        tasks: result.tasks,
        cancelledTaskIds: result.cancelledTaskIds,
        approvalReasons: result.approvalReasons,
        issues: outcome.issues,
        inboxItemId,
        status: 'open',
        createdAt: now,
        resolvedAt: null,
      }
      const item: InboxItem = {
        itemId: inboxItemId,
        kind: 'replan',
        priority: 'normal',
        title: `重规划：${patchTitle(patch.reason)}`,
        body: proposalBody(result, new Set(input.tasks.map((task) => task.taskId))),
        planId: plan.planId,
        taskId: null,
        msgId: null,
        actions: [
          { actionId: 'apply_patch', label: '批准补丁', primary: true },
          { actionId: 'reject_patch', label: '驳回', primary: false },
        ],
        createdAt: now,
        resolvedAt: null,
      }
      await append([
        {
          at: now,
          projectId: deps.projectId,
          type: 'plan.patch_proposed',
          actor,
          payload: { proposal },
        },
        {
          at: now,
          projectId: deps.projectId,
          type: 'inbox.item_added',
          actor,
          payload: { item },
        },
      ])
      return { status: 'proposed', rev: plan.rev, proposalId, issues: outcome.issues }
    },

    async resolveProposal(proposalId, decision, note) {
      const snapshot = await readSnapshot()
      const proposal = snapshot.proposals.get(proposalId)
      if (proposal === undefined) {
        throw new PatchCommandError('unknown_proposal', `提案不存在：${proposalId}`)
      }
      if (proposal.status !== 'open') {
        throw new PatchCommandError('proposal_closed', `提案已结束：${proposal.status}`)
      }

      const now = deps.ports.clock.now()
      const events: NewDomainEvent[] = []
      const item = snapshot.inbox.get(proposal.inboxItemId)
      if (item !== undefined && item.resolvedAt === null) {
        const action = decision === 'apply' ? 'apply_patch' : 'reject_patch'
        const trimmed = note.trim()
        events.push({
          at: now,
          projectId: deps.projectId,
          type: 'inbox.item_resolved',
          actor: 'user',
          payload: { itemId: proposal.inboxItemId, resolution: trimmed === '' ? action : `${action}：${trimmed}` },
        })
      }

      if (decision === 'reject') {
        events.push(resolvedEvent(proposalId, 'rejected', null, now))
        await append(events)
        return { status: 'rejected', rev: null, issues: [] }
      }

      const plan = snapshot.plans.get(proposal.planId)
      if (plan === undefined) throw new PlanCommandError('unknown_plan', `计划不存在：${proposal.planId}`)
      const allEvents = await deps.ports.events.read()
      const input = patchInput(snapshot, allEvents, proposal.planId)
      const outcome = planPatch(input, proposal.patch, { pathExists: deps.pathExists })
      if (outcome.result === null) {
        events.push(resolvedEvent(proposalId, 'stale', null, now))
        await append(events)
        return { status: 'stale', rev: null, issues: outcome.issues }
      }
      events.push(...applyEvents(plan, outcome.result, proposal.patch, now, deps.projectId, 'user'))
      events.push(resolvedEvent(proposalId, 'applied', outcome.result.toRev, now))
      await append(events)
      return { status: 'applied', rev: outcome.result.toRev, issues: outcome.issues }
    },
  }
}

function planSubmitResult(
  ok: boolean,
  planId: PlanId,
  rev: number | null,
  issues: readonly PlanIssue[],
  summary: string,
): CoworkPlanSubmitResult {
  return {
    ok,
    planId,
    rev,
    issues,
    summary: summary.length > PLAN_SUMMARY_MAX_CHARS
      ? `${summary.slice(0, PLAN_SUMMARY_MAX_CHARS - 1)}…`
      : summary,
  }
}

async function submitWholePlan(
  params: Extract<CoworkPlanSubmitParams, { readonly kind: 'plan' }>,
  proposals: PlanProposals | undefined,
): Promise<CoworkPlanSubmitResult> {
  if (proposals === undefined) {
    return planSubmitResult(false, params.planId, null, [], 'P5 还不支持提交整份计划，请用 cowork_plan import')
  }
  const outcome = await proposals.submitPlan(params.planId, params.draft)
  const { ok, summary } = submitSummary(params.planId, outcome)
  const rev = outcome.status === 'started' || outcome.status === 'awaiting_approval' ? outcome.rev : null
  const issues = 'issues' in outcome ? outcome.issues : []
  return planSubmitResult(ok, params.planId, rev, issues, summary)
}

async function submitPatchPlan(
  params: Extract<CoworkPlanSubmitParams, { readonly kind: 'patch' }>,
  commands: PatchCommands,
): Promise<CoworkPlanSubmitResult> {
  let result
  try {
    result = await commands.submitPatch(params.patch, 'planner')
  } catch (error) {
    if (error instanceof PlanCommandError && error.code === 'unknown_plan') {
      return planSubmitResult(false, params.patch.planId, null, [], `计划不存在：${params.patch.planId}`)
    }
    throw error
  }

  if (result.status === 'rejected') {
    const errors = result.issues.filter((issue) => issue.severity === 'error')
    const summary = [`补丁未通过：${errors.length} 个错误`, ...errors.map((issue) => `- ${issue.message}`)].join('\n')
    return planSubmitResult(false, params.patch.planId, null, result.issues, summary)
  }
  if (result.status === 'applied') {
    return planSubmitResult(true, params.patch.planId, result.rev, result.issues, `补丁已应用：rev ${result.rev ?? ''}`)
  }
  return planSubmitResult(
    true,
    params.patch.planId,
    result.rev,
    result.issues,
    `补丁待批准（${result.proposalId ?? ''}），已进收件箱`,
  )
}

export async function handlePlanSubmit(
  caller: ToolCaller,
  params: CoworkPlanSubmitParams,
  commands: PatchCommands,
  proposals?: PlanProposals,
): Promise<CoworkPlanSubmitResult> {
  const planId = params.kind === 'plan' ? params.planId : params.patch.planId
  const access = TOOL_ACCESS.cowork_plan_submit
  if (!access.roles.includes(caller.role) || caller.delegationDepth > access.maxDepth) {
    return planSubmitResult(false, planId, null, [], '无权调用 cowork_plan_submit')
  }
  if (params.kind === 'plan') return submitWholePlan(params, proposals)
  return submitPatchPlan(params, commands)
}
