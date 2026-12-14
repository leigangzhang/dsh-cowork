/**
 * 项目记忆（P8，协议 1.7.0，模块 project-memory）：GET /memory 的 ProjectMemoryView，以及「新增规则」「新增约定」的命令。
 * 规则以 tests/domains/document/project-memory.test.mjs 为准。决策记录（decision.ts）与运行参数变更（run-params.ts runParamChanges）
 * 沿用已有数据，不在这里。
 *
 * 一、projectMemoryView({ now, projection, events })：
 *  1. rules：projection.plans 里 status ≠ cancelled 的计划按 Map 顺序，每个计划的 policies 按数组顺序，一条一项：
 *     - planId = 计划；add = 本计划 plan.policy_changed 里 added.policyId 等于它的最后一条事件（没有为 undefined）。
 *     - rev = add 的 payload.policiesRev；没有 add（随 plan.created 来的）为 0。
 *     - source：有 interjection.classified 的 effect 是 { kind: 'policy_added', policyId: 它 } →
 *       { kind: 'user', sessionId: interjection.sessionId ?? null, quote: interjection.text, interjectionId }；
 *       否则 add.actor = 'user' → panel；add.actor 是其他值 → master；没有 add → plan。这三种 sessionId、quote、interjectionId 为 null。
 *     - inFlight：本计划任务的 assignment 里 state ≠ released、dispatchedAt 与 sessionId 都非 null 的条数。
 *     - delivered：其中 deliveredRev ≥ rev 的条数。deliveredRev = max(任务 contract.policiesRev, 本 assignment 的补发版本)；
 *       补发版本 = watchdog.signal 里 action = resend_policies、dryRun = false、assignmentId = 本条的 key 末尾「@」之后的整数
 *       （key 格式见 watchdog.ts 第 6 步），取最大，没有为 0。
 *     - violations：watchdog.signal 里 dryRun = false 且 payload.policyId 等于它的条数。
 *     排序：policy.createdAt 升序，再 policyId 升序。
 *  2. conventions：project.convention_changed 按 seq 折叠（added 追加，removedConventionId 删掉），按 createdAt 升序，再 conventionId。
 *  3. ownership：status ≠ cancelled 的计划的 Feature（projection.features 顺序，planId 属于这些计划且 Feature status ≠ cancelled），
 *     每个 ownedScope 路径一行 { path, featureId, planId, topicId }，按 Feature 顺序、路径在 ownedScope 里的顺序。
 *  4. planSummaries：status 为 done 或 cancelled 的计划：
 *     - finishedAt = 本计划最后一条 to 等于当前 status 的 plan.status_changed 的 at；没有就用 plan.updatedAt。
 *     - activeMinutes、tokensUsed = observePlan({ now: finishedAt, plan, 本计划 features / tasks / assignments,
 *       suspensions: projection.suspensions }) 的 activeMinutes、tokensUsed。
 *     - replans = 本计划 plan.patched 的条数；tasksDone / tasksCancelled = 本计划任务 done / cancelled 的个数。
 *     - openInboxItemIds = projection.inbox 里 resolvedAt 为 null、planId 等于本计划或 taskId 属于本计划任务的，按 createdAt 升序。
 *     排序：finishedAt 降序，再 planId 升序。
 *  5. runParamRules（1.8.0，禁开时段显示为规则）：先项目层，再计划层。
 *     - 项目层：projectRunParamsDefaults(projection.projectRunParams).blackoutWindows 的每一项，planId = null；
 *     - 计划层：status 不是 done / cancelled 的计划按 Map 顺序，plan.runParams.blackoutWindows 不是 undefined 时，它的每一项，
 *       planId = 计划（覆盖为 [] 时没有行）。
 *     每项 { field: 'blackoutWindows', text: `<from>–<to> 不开新会话（UTC±H[:MM]）`, planId }；时区取同一层生效的
 *     utcOffsetMinutes（计划层 = plan.runParams.utcOffsetMinutes ?? 项目层的值），480 → `UTC+8`，-330 → `UTC-5:30`，0 → `UTC+0`。
 *
 * 二、createMemoryCommands({ projectId, ports, store, newPolicyId, newConventionId })：事件 actor 'user'，at = clock.now()，
 *  projectId = deps.projectId，一次 append，写入后逐条推送。
 *  - addPolicy({ planId?, text, enforcedBy?, check? }) = POST /memory/policies：
 *    text 去首尾空白为空 → { ok: false, policyId: null, rev: null }；
 *    planId 给了：计划不存在或已 done / cancelled → 同上拒绝；没给：取 status 不是 done / cancelled 的计划里 updatedAt 最晚的
 *    （同时刻 planId 大的），没有 → 同上拒绝。
 *    check（1.8.0）给了时先校验，不合格 → 同上拒绝：forbid_path 的 paths 非空且每项去空白后非空；forbid_command 的 pattern、
 *    require_before 的 trigger 与 required 去空白后非空；kind 不在这三种之内也拒绝。
 *    policy = { policyId: newPolicyId(), text（去空白）, enforcedBy: enforcedBy ?? null, createdAt: now }，check 给了时再带上
 *    check（字符串去首尾空白后存；没给就不带这个字段，旧用例不变）；
 *    plan.policy_changed { planId, rev: rev + 1, policiesRev: policiesRev + 1, added: policy, removedPolicyId: null }
 *    → { ok: true, policyId, rev: rev + 1 }。在跑会话由看门狗 policies_behind 补发，这里不投递。
 *  - removePolicy(policyId) = POST /memory/policies/:policyId/remove：在 status 不是 done / cancelled 的计划里找；找不到 →
 *    { ok: false }；找到 → plan.policy_changed { rev + 1, policiesRev + 1, added: null, removedPolicyId } → { ok: true }。
 *  - addConvention({ text, paths?, topicId? }) = POST /memory/conventions：text 去空白为空 → 抛 MemoryCommandError('empty_text')；
 *    convention = { conventionId: newConventionId(), text, paths: paths ?? [], topicId: topicId ?? null, createdAt: now }；
 *    project.convention_changed { added: convention, removedConventionId: null } → { conventionId }。
 *  - removeConvention(conventionId)：当前没有这条（按第一节第 2 步折叠）→ { ok: false }；否则
 *    project.convention_changed { added: null, removedConventionId } → { ok: true }。
 *
 * 三、插话的会话（interjection.ts 第一条的补充）：handleCoworkPlan 转给 interject 时带上 caller.sessionId，
 *  interject 的输入给了 sessionId（不是 undefined）时 Interjection 带上 sessionId，否则不带这个字段（旧用例不变）。
 */
import type {
  Assignment,
  Convention,
  DomainEvent,
  InboxItemId,
  IsoTime,
  NewDomainEvent,
  OwnershipEntry,
  Plan,
  PlanId,
  PlanSummary,
  Policy,
  PolicyCheck,
  ProjectId,
  ProjectMemoryView,
  RuleView,
  RunParamRule,
  Task,
} from '../../protocol/index.js'
import type { Ports } from '../plan/ports.js'
import type { Projection } from '../plan/plan-projection.js'
import type { PlanStore } from '../plan/plan-store.js'
import { observePlan } from '../plan/plan-observe.js'
import { projectRunParamsDefaults } from '../plan/run-params.js'

export interface ProjectMemoryInput {
  readonly now: IsoTime
  readonly projection: Pick<Projection, 'plans' | 'features' | 'tasks' | 'assignments' | 'inbox' | 'suspensions' | 'projectRunParams'>
  readonly events: readonly DomainEvent[]
}

const isClosed = (plan: Plan): boolean => plan.status === 'done' || plan.status === 'cancelled'

/** 按 seq 折叠项目约定（第一节第 2 步）；返回 Map 保持插入顺序。 */
function foldConventions(events: readonly DomainEvent[]): Map<string, Convention> {
  const conventions = new Map<string, Convention>()
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    if (event.type !== 'project.convention_changed') continue
    const { added, removedConventionId } = event.payload
    if (added !== null) conventions.set(added.conventionId, added)
    if (removedConventionId !== null) conventions.delete(removedConventionId)
  }
  return conventions
}

/** watchdog.signal 的 key 末尾「@」之后的整数；解析不出为 0。 */
function resendRev(key: string): number {
  const at = key.lastIndexOf('@')
  if (at < 0) return 0
  const rev = Number.parseInt(key.slice(at + 1), 10)
  return Number.isFinite(rev) ? rev : 0
}

type MemoryProjection = ProjectMemoryInput['projection']

type PolicyChangedEvent = Extract<DomainEvent, { readonly type: 'plan.policy_changed' }>
type InterjectionRecord = Extract<DomainEvent, { readonly type: 'interjection.classified' }>['payload']['interjection']

interface PolicySignalMaps {
  readonly resendByAssignment: Map<string, number>
  readonly violations: Map<string, number>
  readonly addEvents: Map<string, PolicyChangedEvent>
  readonly interjectionByPolicy: Map<string, InterjectionRecord>
}

function recordWatchdogSignal(
  event: Extract<DomainEvent, { readonly type: 'watchdog.signal' }>,
  maps: PolicySignalMaps,
): void {
  const p = event.payload
  if (p.dryRun) return
  if (p.action === 'resend_policies' && p.assignmentId !== null) {
    maps.resendByAssignment.set(p.assignmentId, Math.max(maps.resendByAssignment.get(p.assignmentId) ?? 0, resendRev(p.key)))
  }
  if (p.policyId !== undefined) maps.violations.set(p.policyId, (maps.violations.get(p.policyId) ?? 0) + 1)
}

function recordPolicySignal(event: DomainEvent, maps: PolicySignalMaps): void {
  if (event.type === 'watchdog.signal') {
    recordWatchdogSignal(event, maps)
    return
  }
  if (event.type === 'plan.policy_changed') {
    if (event.payload.added !== null) maps.addEvents.set(`${event.payload.planId}\u0000${event.payload.added.policyId}`, event)
    return
  }
  if (event.type === 'interjection.classified') {
    const { interjection } = event.payload
    if (interjection.effect.kind === 'policy_added') maps.interjectionByPolicy.set(interjection.effect.policyId, interjection)
  }
}

function collectPolicySignals(events: readonly DomainEvent[]): PolicySignalMaps {
  const maps: PolicySignalMaps = {
    resendByAssignment: new Map(),
    violations: new Map(),
    addEvents: new Map(),
    interjectionByPolicy: new Map(),
  }
  for (const event of events) recordPolicySignal(event, maps)
  return maps
}

function ruleViewOf(
  plan: Plan,
  policy: Policy,
  inFlight: readonly Assignment[],
  delivered: readonly number[],
  signals: PolicySignalMaps,
): RuleView {
  const add = signals.addEvents.get(`${plan.planId}\u0000${policy.policyId}`)
  const rev = add === undefined ? 0 : add.payload.policiesRev
  const interjection = signals.interjectionByPolicy.get(policy.policyId)
  const source: RuleView['source'] = interjection !== undefined
    ? { kind: 'user', sessionId: interjection.sessionId ?? null, quote: interjection.text, interjectionId: interjection.interjectionId }
    : { kind: add === undefined ? 'plan' : add.actor === 'user' ? 'panel' : 'master', sessionId: null, quote: null, interjectionId: null }
  return {
    policy,
    planId: plan.planId,
    rev,
    source,
    delivered: delivered.filter((d) => d >= rev).length,
    inFlight: inFlight.length,
    violations: signals.violations.get(policy.policyId) ?? 0,
  }
}

function planRules(
  plan: Plan,
  tasks: readonly Task[],
  assignments: readonly Assignment[],
  signals: PolicySignalMaps,
): RuleView[] {
  if (plan.status === 'cancelled') return []
  const planTasks = new Map(tasks.filter((task) => task.planId === plan.planId).map((task) => [task.taskId, task]))
  const inFlight = assignments.filter(
    (a) => planTasks.has(a.taskId) && a.state !== 'released' && a.dispatchedAt !== null && a.sessionId !== null,
  )
  const delivered = inFlight.map((a) =>
    Math.max(planTasks.get(a.taskId)?.contract.policiesRev ?? 0, signals.resendByAssignment.get(a.assignmentId) ?? 0),
  )
  return plan.policies.map((policy) => ruleViewOf(plan, policy, inFlight, delivered, signals))
}

function buildRules(
  plans: readonly Plan[],
  tasks: readonly Task[],
  assignments: readonly Assignment[],
  signals: PolicySignalMaps,
): RuleView[] {
  const rules = plans.flatMap((plan) => planRules(plan, tasks, assignments, signals))
  rules.sort((a, b) =>
    Date.parse(a.policy.createdAt) - Date.parse(b.policy.createdAt) || compare(a.policy.policyId, b.policy.policyId))
  return rules
}

function buildOwnership(plans: readonly Plan[], projection: MemoryProjection): OwnershipEntry[] {
  const openPlans = new Set(plans.filter((plan) => plan.status !== 'cancelled').map((plan) => plan.planId))
  const ownership: OwnershipEntry[] = []
  for (const feature of projection.features.values()) {
    if (!openPlans.has(feature.planId) || feature.status === 'cancelled') continue
    for (const path of feature.ownedScope) {
      ownership.push({ path, featureId: feature.featureId, planId: feature.planId, topicId: feature.topicId })
    }
  }
  return ownership
}

function planSummaryOf(
  plan: Plan,
  events: readonly DomainEvent[],
  tasks: readonly Task[],
  assignments: readonly Assignment[],
  projection: MemoryProjection,
): PlanSummary | null {
  if (plan.status !== 'done' && plan.status !== 'cancelled') return null
  const status = plan.status
  let finishedAt = plan.updatedAt
  let replans = 0
  for (const event of events) {
    if (event.type === 'plan.status_changed' && event.payload.planId === plan.planId && event.payload.to === status) {
      finishedAt = event.at
    }
    if (event.type === 'plan.patched' && event.payload.planId === plan.planId) replans += 1
  }
  const planTasks = tasks.filter((task) => task.planId === plan.planId)
  const taskIds = new Set(planTasks.map((task) => task.taskId))
  const observation = observePlan({
    now: finishedAt,
    plan,
    features: [...projection.features.values()].filter((feature) => feature.planId === plan.planId),
    tasks: planTasks,
    assignments: assignments.filter((a) => taskIds.has(a.taskId)),
    suspensions: projection.suspensions,
  })
  const openInboxItemIds: InboxItemId[] = [...projection.inbox.values()]
    .filter((item) => item.resolvedAt === null && (item.planId === plan.planId || (item.taskId !== null && taskIds.has(item.taskId))))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map((item) => item.itemId)
  return {
    planId: plan.planId,
    goal: plan.goal,
    status,
    finishedAt,
    activeMinutes: observation.activeMinutes,
    tokensUsed: observation.tokensUsed,
    replans,
    tasksDone: planTasks.filter((task) => task.status === 'done').length,
    tasksCancelled: planTasks.filter((task) => task.status === 'cancelled').length,
    openInboxItemIds,
  }
}

function buildPlanSummaries(
  plans: readonly Plan[],
  events: readonly DomainEvent[],
  tasks: readonly Task[],
  assignments: readonly Assignment[],
  projection: MemoryProjection,
): PlanSummary[] {
  const summaries: PlanSummary[] = []
  for (const plan of plans) {
    const summary = planSummaryOf(plan, events, tasks, assignments, projection)
    if (summary !== null) summaries.push(summary)
  }
  summaries.sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt) || compare(a.planId, b.planId))
  return summaries
}

function buildRunParamRules(plans: readonly Plan[], projection: MemoryProjection): RunParamRule[] {
  const defaults = projectRunParamsDefaults(projection.projectRunParams)
  const rules: RunParamRule[] = defaults.blackoutWindows.map((window) => ({
    field: 'blackoutWindows',
    text: blackoutText(window.from, window.to, defaults.utcOffsetMinutes),
    planId: null,
  }))
  for (const plan of plans) {
    if (isClosed(plan) || plan.runParams.blackoutWindows === undefined) continue
    const offset = plan.runParams.utcOffsetMinutes ?? defaults.utcOffsetMinutes
    for (const window of plan.runParams.blackoutWindows) {
      rules.push({ field: 'blackoutWindows', text: blackoutText(window.from, window.to, offset), planId: plan.planId })
    }
  }
  return rules
}

export function projectMemoryView(input: ProjectMemoryInput): ProjectMemoryView {
  const { projection } = input
  const events = [...input.events].sort((a, b) => a.seq - b.seq)
  const plans = [...projection.plans.values()]
  const tasks = [...projection.tasks.values()]
  const assignments = [...projection.assignments.values()]
  const signals = collectPolicySignals(events)

  const rules = buildRules(plans, tasks, assignments, signals)
  const conventions = [...foldConventions(events).values()].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || compare(a.conventionId, b.conventionId))
  const ownership = buildOwnership(plans, projection)
  const planSummaries = buildPlanSummaries(plans, events, tasks, assignments, projection)
  const runParamRules = buildRunParamRules(plans, projection)
  return { rules, runParamRules, conventions, ownership, planSummaries }
}

/** 第一节第 5 步的文字：`09:00–12:00 不开新会话（UTC+8）`。 */
export function blackoutText(from: string, to: string, utcOffsetMinutes: number): string {
  const sign = utcOffsetMinutes < 0 ? '-' : '+'
  const abs = Math.abs(utcOffsetMinutes)
  const hours = Math.floor(abs / 60)
  const minutes = abs % 60
  const zone = `UTC${sign}${hours}${minutes === 0 ? '' : `:${String(minutes).padStart(2, '0')}`}`
  return `${from}–${to} 不开新会话（${zone}）`
}

function normalizeForbidPath(check: Extract<PolicyCheck, { readonly kind: 'forbid_path' }>): PolicyCheck | null {
  if (!Array.isArray(check.paths) || check.paths.length === 0) return null
  const paths = check.paths.map((path) => path.trim())
  return paths.some((path) => path === '') ? null : { kind: 'forbid_path', paths }
}

function normalizeForbidCommand(check: Extract<PolicyCheck, { readonly kind: 'forbid_command' }>): PolicyCheck | null {
  const pattern = typeof check.pattern === 'string' ? check.pattern.trim() : ''
  return pattern === '' ? null : { kind: 'forbid_command', pattern }
}

function normalizeRequireBefore(check: Extract<PolicyCheck, { readonly kind: 'require_before' }>): PolicyCheck | null {
  const trigger = typeof check.trigger === 'string' ? check.trigger.trim() : ''
  const required = typeof check.required === 'string' ? check.required.trim() : ''
  return trigger === '' || required === '' ? null : { kind: 'require_before', trigger, required }
}

/** 第二节 addPolicy 的 check 校验；不合格为 null。 */
function normalizeCheck(check: PolicyCheck): PolicyCheck | null {
  switch (check.kind) {
    case 'forbid_path':
      return normalizeForbidPath(check)
    case 'forbid_command':
      return normalizeForbidCommand(check)
    case 'require_before':
      return normalizeRequireBefore(check)
    default:
      return null
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export type MemoryCommandErrorCode = 'empty_text'

export class MemoryCommandError extends Error {
  readonly code: MemoryCommandErrorCode
  constructor(code: MemoryCommandErrorCode, message: string) {
    super(message)
    this.name = 'MemoryCommandError'
    this.code = code
  }
}

export interface MemoryCommandsDeps {
  readonly projectId: ProjectId
  readonly ports: Ports
  readonly store: PlanStore
  readonly newPolicyId: () => string
  readonly newConventionId: () => string
}

export interface AddPolicyResult {
  readonly ok: boolean
  readonly policyId: string | null
  readonly rev: number | null
}

export interface MemoryCommands {
  addPolicy(input: {
    readonly planId?: PlanId
    readonly text: string
    readonly enforcedBy?: string | null
    readonly check?: PolicyCheck
  }): Promise<AddPolicyResult>
  removePolicy(policyId: string): Promise<{ readonly ok: boolean }>
  addConvention(input: { readonly text: string; readonly paths?: readonly string[]; readonly topicId?: string | null }): Promise<{ readonly conventionId: string }>
  removeConvention(conventionId: string): Promise<{ readonly ok: boolean }>
}

function selectPolicyPlan(
  snapshot: Awaited<ReturnType<PlanStore['snapshot']>>,
  planId: PlanId | undefined,
): Plan | undefined {
  if (planId !== undefined) return snapshot.plans.get(planId)
  let plan: Plan | undefined
  for (const candidate of snapshot.plans.values()) {
    if (isClosed(candidate)) continue
    if (
      plan === undefined
      || Date.parse(candidate.updatedAt) > Date.parse(plan.updatedAt)
      || (Date.parse(candidate.updatedAt) === Date.parse(plan.updatedAt) && candidate.planId > plan.planId)
    ) {
      plan = candidate
    }
  }
  return plan
}

export function createMemoryCommands(deps: MemoryCommandsDeps): MemoryCommands {
  const { projectId, ports, store } = deps
  const REJECTED: AddPolicyResult = { ok: false, policyId: null, rev: null }

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  return {
    async addPolicy(input) {
      const text = input.text.trim()
      if (text === '') return REJECTED
      const check = input.check === undefined ? undefined : normalizeCheck(input.check)
      if (check === null) return REJECTED
      const snapshot = await store.snapshot()
      const plan = selectPolicyPlan(snapshot, input.planId)
      if (plan === undefined || isClosed(plan)) return REJECTED
      const now = ports.clock.now()
      const policy: Policy = {
        policyId: deps.newPolicyId(),
        text,
        enforcedBy: input.enforcedBy ?? null,
        createdAt: now,
        ...(check === undefined ? {} : { check }),
      }
      await append([{
        at: now,
        projectId,
        type: 'plan.policy_changed',
        actor: 'user',
        payload: { planId: plan.planId, rev: plan.rev + 1, policiesRev: plan.policiesRev + 1, added: policy, removedPolicyId: null },
      }])
      return { ok: true, policyId: policy.policyId, rev: plan.rev + 1 }
    },

    async removePolicy(policyId) {
      const snapshot = await store.snapshot()
      const plan = [...snapshot.plans.values()].find(
        (candidate) => !isClosed(candidate) && candidate.policies.some((policy) => policy.policyId === policyId),
      )
      if (plan === undefined) return { ok: false }
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'plan.policy_changed',
        actor: 'user',
        payload: { planId: plan.planId, rev: plan.rev + 1, policiesRev: plan.policiesRev + 1, added: null, removedPolicyId: policyId },
      }])
      return { ok: true }
    },

    async addConvention(input) {
      const text = input.text.trim()
      if (text === '') throw new MemoryCommandError('empty_text', '约定内容为空')
      const now = ports.clock.now()
      const convention: Convention = {
        conventionId: deps.newConventionId(),
        text,
        paths: [...(input.paths ?? [])],
        topicId: input.topicId ?? null,
        createdAt: now,
      }
      await append([{ at: now, projectId, type: 'project.convention_changed', actor: 'user', payload: { added: convention, removedConventionId: null } }])
      return { conventionId: convention.conventionId }
    },

    async removeConvention(conventionId) {
      const current = foldConventions(await ports.events.read())
      if (!current.has(conventionId)) return { ok: false }
      await append([{
        at: ports.clock.now(),
        projectId,
        type: 'project.convention_changed',
        actor: 'user',
        payload: { added: null, removedConventionId: conventionId },
      }])
      return { ok: true }
    },
  }
}
