/**
 * 规划器出整份计划（P7，协议 1.2.0）：cowork_plan propose 与 cowork_plan_submit(kind=plan)。
 * 规则以 tests/domains/plan/plan-propose.test.mjs（模块 plan-propose）为准。
 *
 * 流程：master cowork_plan { action: 'propose', goal, autonomy?, approval? } → 预留 planId（plan.proposed）并拿到 plannerBrief →
 * 派生 planner 子代理 → 子代理 cowork_plan_submit { kind: 'plan', planId, draft } → 入库为草稿 →
 * 批准模式 always：进收件箱等用户批准；auto：没有 high 风险任务且计划有 token 预算时直接开始，否则也进收件箱。
 *
 * createPlanProposals(deps)：事件 projectId = deps.projectId，at = clock.now()；写入后逐条 publisher.publish。
 *
 * 一、propose({ goal, autonomy, approval })：
 *    - goal 去首尾空白后为空 → { ok: false, planId: null, rev: null, status: null, summary: '目标不能为空', issues: [] }，不写事件。
 *    - planId = deps.newPlanId()；事件 plan.proposed { planId, goal（去空白）, autonomy: autonomy ?? 项目默认 autonomy,
 *      approval: approval ?? approvalFor(那个 autonomy) }（actor 'master'）。
 *      P7（1.6.0）批准模式并进运行参数「计划与补丁的批准」：项目默认 autonomy = projectRunParamsDefaults(快照 projectRunParams).autonomy；
 *      approvalFor：manual → always，auto-low / auto → auto。
 *    - 返回 { ok: true, planId, rev: null, status: null, issues: [], plannerBrief: proposeBrief(...),
 *      summary: `已准备规划：<planId>（<批准模式名>）。派生 planner 子代理并把 plannerBrief 交给它。` }。
 *      批准模式名：always 总要批准、auto 按风险与预算自动。
 *
 * 二、proposeBrief({ planId, goal, autonomy, approval }, snapshot) → 多行文本，行之间 `\n`：
 *    1. `【规划】新计划 <planId>：<goal>`
 *    2. `自治：<autonomy>；批准：<批准模式名>`
 *    3. `已有计划：` 后接每个状态不是 done / cancelled 的计划一行 `- <planId>｜<status>｜<goal>`（快照 Map 顺序）；没有时这一行是 `已有计划：无`。
 *    4. `已占用的 id（Feature 与任务 id 在项目内唯一）：<快照里全部 featureId 与 taskId，字符串升序，用「、」连接；没有为「无」>`
 *    5. `只提交整份计划：cowork_plan_submit { kind: 'plan', planId: '<planId>', draft: { goal, autonomy, budgets, features, tasks } }`
 *
 * 三、submitPlan(planId, draft) → PlanProposalOutcome：
 *    1. 事件日志里没有 planId 相同的 plan.proposed → { status: 'unknown_proposal' }。
 *    2. 快照里已有这个计划 → { status: 'already_created' }。
 *    3. store.importPlan({ draft: { ...draft, autonomy: draft.autonomy ?? 提案的 autonomy }, sourceRef: `propose:<planId>`, planId })；
 *       被拒 → { status: 'rejected', issues }。
 *    4. reasons：提案 approval = always → ['always']；auto → 草稿里有 contract.risk = high 的任务加 'high_risk'
 *       （P7 1.6.0：提案 autonomy = auto 即全自动时不加），计划 budgets.tokens（导入后的值）为 null 加 'no_budget'（按此顺序）。
 *    5. reasons 为空 → store.setPlanStatus(planId, 'approved', 'auto_approved')，再 setPlanStatus(planId, 'active', 'started')；
 *       返回 { status: 'started', rev: 1, issues }。
 *    6. 否则 → 事件 inbox.item_added { item: { itemId: deps.newInboxItemId(), kind: 'plan-approval', priority: 'normal',
 *       title: `新计划：<goal 换行换成空格后取前 40 个码点>`, body: `<Feature 数> 个 Feature、<任务数> 个任务\n需要批准：<原因名用「、」连接>`,
 *       planId, taskId: null, msgId: null, actions: [{ actionId: 'approve', label: '批准并开始', primary: true }],
 *       createdAt: now, resolvedAt: null } }（actor 'plugin'）；返回 { status: 'awaiting_approval', rev: 1, inboxItemId, reasons, issues }。
 *       原因名：always 批准模式为总要批准、high_risk 含高风险任务、no_budget 计划没有 token 预算。
 *       批准走现有收件箱处置器的 approve（draft → approved → active）。
 *
 * 四、submitSummary(planId, outcome) → cowork_plan_submit 的 summary 与 ok：
 *    unknown_proposal → ok false，`没有预留这个计划 id：<planId>，先调 cowork_plan propose`；
 *    already_created → ok false，`计划已提交过：<planId>`；
 *    rejected → ok false，`计划未通过：<error 数> 个错误`，后接每个 error 一行 `\n- <message>`；
 *    awaiting_approval → ok true，`计划 <planId> 已入库，等用户在收件箱批准（<原因名用「、」连接>）`；
 *    started → ok true，`计划 <planId> 已自动批准并开始调度`。
 */
import type {
  Autonomy,
  DomainEvent,
  InboxItem,
  InboxItemId,
  NewDomainEvent,
  PlanApprovalMode,
  PlanDraft,
  PlanId,
  PlanIssue,
  ProjectId,
} from '../../protocol/index.js'
import type { Ports } from './ports.js'
import type { Projection } from './plan-projection.js'
import type { PlanStore } from './plan-store.js'
import { projectRunParamsDefaults } from './run-params.js'

const PLAN_APPROVAL_REASONS = ['always', 'high_risk', 'no_budget'] as const
export type PlanApprovalReason = (typeof PLAN_APPROVAL_REASONS)[number]

const APPROVAL_MODE_NAMES: Record<PlanApprovalMode, string> = {
  always: '总要批准',
  auto: '按风险与预算自动',
}

const REASON_NAMES: Record<PlanApprovalReason, string> = {
  always: '批准模式为总要批准',
  high_risk: '含高风险任务',
  no_budget: '计划没有 token 预算',
}

export interface PlanProposalDeps {
  readonly projectId: ProjectId
  readonly ports: Pick<Ports, 'clock' | 'events' | 'publisher'>
  readonly store: PlanStore
  readonly newPlanId: () => PlanId
  readonly newInboxItemId: () => InboxItemId
}

export interface ProposeResult {
  readonly ok: boolean
  readonly planId: PlanId | null
  readonly summary: string
  readonly plannerBrief: string | null
}

export type PlanProposalOutcome =
  | { readonly status: 'unknown_proposal' }
  | { readonly status: 'already_created' }
  | { readonly status: 'rejected'; readonly issues: readonly PlanIssue[] }
  | { readonly status: 'started'; readonly rev: number; readonly issues: readonly PlanIssue[] }
  | {
      readonly status: 'awaiting_approval'
      readonly rev: number
      readonly inboxItemId: InboxItemId
      readonly reasons: readonly PlanApprovalReason[]
      readonly issues: readonly PlanIssue[]
    }

export interface PlanProposals {
  propose(input: {
    readonly goal: string
    readonly autonomy?: Autonomy
    readonly approval?: PlanApprovalMode
  }): Promise<ProposeResult>
  submitPlan(planId: PlanId, draft: PlanDraft): Promise<PlanProposalOutcome>
}

const TITLE_CHARS = 40

function shortTitle(text: string): string {
  return Array.from(text.replace(/\r\n|\r|\n/g, ' ')).slice(0, TITLE_CHARS).join('')
}

function proposeBrief(
  proposal: { readonly planId: PlanId; readonly goal: string; readonly autonomy: Autonomy; readonly approval: PlanApprovalMode },
  snapshot: Projection,
): string {
  const lines = [
    `【规划】新计划 ${proposal.planId}：${proposal.goal}`,
    `自治：${proposal.autonomy}；批准：${APPROVAL_MODE_NAMES[proposal.approval]}`,
  ]
  const open = [...snapshot.plans.values()].filter((plan) => plan.status !== 'done' && plan.status !== 'cancelled')
  if (open.length === 0) lines.push('已有计划：无')
  else {
    lines.push('已有计划：')
    for (const plan of open) lines.push(`- ${plan.planId}｜${plan.status}｜${plan.goal}`)
  }
  const ids = [...snapshot.features.keys(), ...snapshot.tasks.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  lines.push(`已占用的 id（Feature 与任务 id 在项目内唯一）：${ids.length === 0 ? '无' : ids.join('、')}`)
  lines.push(
    `只提交整份计划：cowork_plan_submit { kind: 'plan', planId: '${proposal.planId}', draft: { goal, autonomy, budgets, features, tasks } }`,
  )
  return lines.join('\n')
}

export function submitSummary(planId: PlanId, outcome: PlanProposalOutcome): { readonly ok: boolean; readonly summary: string } {
  switch (outcome.status) {
    case 'unknown_proposal':
      return { ok: false, summary: `没有预留这个计划 id：${planId}，先调 cowork_plan propose` }
    case 'already_created':
      return { ok: false, summary: `计划已提交过：${planId}` }
    case 'rejected': {
      const errors = outcome.issues.filter((issue) => issue.severity === 'error')
      return { ok: false, summary: [`计划未通过：${errors.length} 个错误`, ...errors.map((issue) => `- ${issue.message}`)].join('\n') }
    }
    case 'awaiting_approval':
      return {
        ok: true,
        summary: `计划 ${planId} 已入库，等用户在收件箱批准（${outcome.reasons.map((reason) => REASON_NAMES[reason]).join('、')}）`,
      }
    case 'started':
      return { ok: true, summary: `计划 ${planId} 已自动批准并开始调度` }
  }
}

type ProposedEvent = Extract<DomainEvent, { readonly type: 'plan.proposed' }>

export function createPlanProposals(deps: PlanProposalDeps): PlanProposals {
  const { projectId, ports, store } = deps

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  return {
    async propose(input) {
      const goal = input.goal.trim()
      if (goal === '') return { ok: false, planId: null, summary: '目标不能为空', plannerBrief: null }
      const autonomy: Autonomy = input.autonomy ?? projectRunParamsDefaults((await store.snapshot()).projectRunParams).autonomy
      const approval: PlanApprovalMode = input.approval ?? (autonomy === 'manual' ? 'always' : 'auto')
      const proposal = { planId: deps.newPlanId(), goal, autonomy, approval }
      await append([{ at: ports.clock.now(), projectId, type: 'plan.proposed', actor: 'master', payload: proposal }])
      return {
        ok: true,
        planId: proposal.planId,
        plannerBrief: proposeBrief(proposal, await store.snapshot()),
        summary: `已准备规划：${proposal.planId}（${APPROVAL_MODE_NAMES[proposal.approval]}）。派生 planner 子代理并把 plannerBrief 交给它。`,
      }
    },

    async submitPlan(planId, draft) {
      const proposal = (await ports.events.read()).find(
        (event): event is ProposedEvent => event.type === 'plan.proposed' && event.payload.planId === planId,
      )
      if (proposal === undefined) return { status: 'unknown_proposal' }
      if ((await store.snapshot()).plans.has(planId)) return { status: 'already_created' }

      const imported = await store.importPlan({
        draft: { ...draft, autonomy: draft.autonomy ?? proposal.payload.autonomy },
        sourceRef: `propose:${planId}`,
        planId,
      })
      if (imported.planId === null) return { status: 'rejected', issues: imported.issues }

      const plan = (await store.snapshot()).plans.get(planId)
      const reasons: PlanApprovalReason[] = []
      if (proposal.payload.approval === 'always') reasons.push('always')
      else {
        if (proposal.payload.autonomy !== 'auto' && draft.tasks.some((task) => task.contract.risk === 'high')) {
          reasons.push('high_risk')
        }
        if (plan === undefined || plan.budgets.tokens === null) reasons.push('no_budget')
      }

      if (reasons.length === 0) {
        await store.setPlanStatus(planId, 'approved', 'auto_approved')
        await store.setPlanStatus(planId, 'active', 'started')
        return { status: 'started', rev: 1, issues: imported.issues }
      }

      const now = ports.clock.now()
      const itemId = deps.newInboxItemId()
      const item: InboxItem = {
        itemId,
        kind: 'plan-approval',
        priority: 'normal',
        title: `新计划：${shortTitle(draft.goal)}`,
        body: `${draft.features.length} 个 Feature、${draft.tasks.length} 个任务\n需要批准：${reasons.map((reason) => REASON_NAMES[reason]).join('、')}`,
        planId,
        taskId: null,
        msgId: null,
        actions: [{ actionId: 'approve', label: '批准并开始', primary: true }],
        createdAt: now,
        resolvedAt: null,
      }
      await append([{ at: now, projectId, type: 'inbox.item_added', actor: 'plugin', payload: { item } }])
      return { status: 'awaiting_approval', rev: 1, inboxItemId: itemId, reasons, issues: imported.issues }
    },
  }
}
