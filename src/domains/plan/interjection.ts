/**
 * 用户中途插话（P7，协议 1.3.0）：master 分好类后经 cowork_plan { action: 'interject' } 交给插件，插件直接执行、不先问；
 * 结果进活动流，用户可以在活动流里撤回。规则以 tests/domains/plan/interjection.test.mjs（模块 interjection）为准。
 *
 * createInterjections(deps)：事件 projectId = deps.projectId，at = clock.now()，一次 append，写入后逐条推送。
 *
 * 一、interject({ planId, kind, text, taskId? }) → CoworkPlanResult（门禁已在 handleCoworkPlan 做过）：
 *    拒绝（ok false，planId / rev / status 有计划时取计划，否则 null；issues []；不写事件、不投递）按顺序：
 *    - 计划不存在 → `计划不存在：<planId>`；计划 done / cancelled → `计划已结束：<status>`；
 *    - text 去首尾空白后为空 → `插话内容为空`；
 *    - kind = decision：没给 taskId 或任务不在本计划 → `decision 要指明本计划的任务`；
 *      该任务没有未释放且 sessionId 非空的 assignment → `<taskId> 没有在跑的主题会话`。
 *    执行（interjection = { interjectionId: newInterjectionId(), planId, kind, text（去空白）, taskId: taskId ?? null, effect, createdAt: now }）：
 *    - decision：sessions.prompt({ sessionId, text: `【用户原话】<taskId>：<text>`, mode: 'steer' })（先投递，抛错则不写事件、原样抛出）；
 *      effect { kind: 'forwarded', taskId, sessionId }；事件 interjection.classified。
 *      summary `已转发给 <taskId> 的主题会话`。
 *    - policy：policy = { policyId: newPolicyId(), text, enforcedBy: null, createdAt: now }；
 *      事件 plan.policy_changed { planId, rev: rev + 1, policiesRev: policiesRev + 1, added: policy, removedPolicyId: null }，
 *      再 interjection.classified（effect { kind: 'policy_added', policyId }）。summary `已记为规则 r<policiesRev + 1>，在跑会话会收到补发`。
 *    - request：effect { kind: 'replan_requested' }；事件 interjection.classified；
 *      plannerBrief = replanBrief(本计划的 Feature 与任务, { reason: text, taskIds: taskId 在本计划时 [taskId]，否则 [] })；
 *      summary `已记为新需求。派生 planner 子代理并把 plannerBrief 交给它。`
 *    ok true，planId，rev / status 取执行后的计划，issues []。事件 actor 'master'。
 *
 * 二、revoke(interjectionId)：actor 'user'。按顺序拒绝（抛 InterjectionError，不写事件）：
 *    unknown（没有这条 interjection.classified）→ already_revoked（已有 interjection.revoked）→
 *    not_revocable（可撤回范围之外，见第三条）。执行：
 *    - forwarded：sessions.prompt({ sessionId, text: `【撤回】<taskId>：请忽略刚才转发的用户原话「<text 截 40>」。`, mode: 'steer' })
 *      （抛错吞掉）；事件 interjection.revoked。
 *    - policy_added：规则还在计划里 → plan.policy_changed { rev + 1, policiesRev + 1, added: null, removedPolicyId: policyId }，
 *      再 interjection.revoked；规则已被别处删掉 → 只写 interjection.revoked。
 *    - replan_requested：只写 interjection.revoked（之后提交的补丁由 master 自行放弃；已开的补丁提案用户在收件箱驳回）。
 *    截 40 = 换行换成空格后取前 40 个码点。
 *
 * 三、可撤回范围 revocable(events, interjectionId)：没有被撤回，且
 *    - forwarded：任务还没结束（快照里任务状态不是 done / cancelled）；
 *    - policy_added：总可以；
 *    - replan_requested：这条插话之后本计划还没有 plan.patched（补丁一旦应用就不能用撤回反做，要再插话或重规划）。
 *    tasks 取 deps.store 的快照。活动流用 revocableIds(events, tasks) 给条目带上 revoke。
 */
import type {
  CoworkPlanResult,
  DomainEvent,
  Interjection,
  InterjectionEffect,
  InterjectionKind,
  IsoTime,
  NewDomainEvent,
  Plan,
  PlanId,
  Policy,
  ProjectId,
  SessionId,
  Task,
  TaskId,
} from '../../protocol/index.js'
import type { Ports } from './ports.js'
import type { PlanStore } from './plan-store.js'
import { replanBrief } from './replan.js'

const INTERJECTION_ERROR_CODES = ['unknown', 'already_revoked', 'not_revocable'] as const
export type InterjectionErrorCode = (typeof INTERJECTION_ERROR_CODES)[number]

export class InterjectionError extends Error {
  readonly code: InterjectionErrorCode
  constructor(code: InterjectionErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'InterjectionError'
    this.code = code
  }
}

export interface InterjectionDeps {
  readonly projectId: ProjectId
  readonly ports: Pick<Ports, 'clock' | 'events' | 'publisher' | 'sessions'>
  readonly store: PlanStore
  readonly newInterjectionId: () => string
  readonly newPolicyId: () => string
}

export interface Interjections {
  interject(input: {
    readonly planId: PlanId
    readonly kind: InterjectionKind
    readonly text: string
    readonly taskId?: TaskId
    /** P8（1.7.0）：说这句话的会话（handleCoworkPlan 传 caller.sessionId）；记进 Interjection.sessionId，缺省为 null。 */
    readonly sessionId?: SessionId | null
  }): Promise<CoworkPlanResult>
  revoke(interjectionId: string): Promise<void>
}

function cut40(text: string): string {
  return Array.from(text.replace(/\r\n|\r|\n/g, ' ')).slice(0, 40).join('')
}

function collectInterjectionEvents(events: readonly DomainEvent[]): {
  readonly classified: Array<{ readonly seq: number; readonly interjection: Interjection }>
  readonly revoked: Set<string>
} {
  const classified: Array<{ readonly seq: number; readonly interjection: Interjection }> = []
  const revoked = new Set<string>()
  for (const event of events) {
    if (event.type === 'interjection.classified') classified.push({ seq: event.seq, interjection: event.payload.interjection })
    if (event.type === 'interjection.revoked') revoked.add(event.payload.interjectionId)
  }
  return { classified, revoked }
}

function remainsRevocable(
  entry: { readonly seq: number; readonly interjection: Interjection },
  revoked: ReadonlySet<string>,
  tasks: ReadonlyMap<string, Task>,
  events: readonly DomainEvent[],
): boolean {
  const { interjection } = entry
  if (revoked.has(interjection.interjectionId)) return false
  const effect: InterjectionEffect = interjection.effect
  if (effect.kind === 'forwarded') {
    const status = tasks.get(effect.taskId)?.status
    return status !== 'done' && status !== 'cancelled'
  }
  if (effect.kind === 'replan_requested') {
    const patched = events.some((event) => event.seq > entry.seq && event.type === 'plan.patched' && event.payload.planId === interjection.planId)
    return !patched
  }
  return true
}

/** 第三条：可撤回的插话 id。tasks 用来判断转发的任务是否已结束。 */
export function revocableIds(events: readonly DomainEvent[], tasks: ReadonlyMap<string, Task>): ReadonlySet<string> {
  const result = new Set<string>()
  const { classified, revoked } = collectInterjectionEvents(events)
  for (const entry of classified) {
    if (remainsRevocable(entry, revoked, tasks, events)) result.add(entry.interjection.interjectionId)
  }
  return result
}

type ProjectionSnapshot = Awaited<ReturnType<PlanStore['snapshot']>>
type InterjectionBase = Omit<Interjection, 'effect'>

function failedResult(plan: Plan | undefined, summary: string): CoworkPlanResult {
  return {
    ok: false,
    planId: plan === undefined ? null : plan.planId,
    rev: plan === undefined ? null : plan.rev,
    status: plan === undefined ? null : plan.status,
    summary,
    issues: [],
  }
}

export function createInterjections(deps: InterjectionDeps): Interjections {
  const { projectId, ports, store } = deps

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  const interjectDecision = async (
    plan: Plan,
    ownTask: Task | undefined,
    text: string,
    base: InterjectionBase,
    now: IsoTime,
    snapshot: ProjectionSnapshot,
  ): Promise<CoworkPlanResult> => {
    if (ownTask === undefined) return failedResult(plan, 'decision 要指明本计划的任务')
    const live = [...snapshot.assignments.values()].find(
      (assignment) => assignment.taskId === ownTask.taskId && assignment.state !== 'released' && assignment.sessionId !== null,
    )
    if (live === undefined || live.sessionId === null) return failedResult(plan, `${ownTask.taskId} 没有在跑的主题会话`)
    await ports.sessions.prompt({ sessionId: live.sessionId, text: `【用户原话】${ownTask.taskId}：${text}`, mode: 'steer' })
    const interjection: Interjection = {
      ...base,
      interjectionId: deps.newInterjectionId(),
      effect: { kind: 'forwarded', taskId: ownTask.taskId, sessionId: live.sessionId },
    }
    await append([{ at: now, projectId, type: 'interjection.classified', actor: 'master', payload: { interjection } }])
    return { ok: true, planId: plan.planId, rev: plan.rev, status: plan.status, summary: `已转发给 ${ownTask.taskId} 的主题会话`, issues: [] }
  }

  const interjectPolicy = async (
    plan: Plan,
    text: string,
    base: InterjectionBase,
    now: IsoTime,
  ): Promise<CoworkPlanResult> => {
    const policy: Policy = { policyId: deps.newPolicyId(), text, enforcedBy: null, createdAt: now }
    const interjection: Interjection = {
      ...base,
      interjectionId: deps.newInterjectionId(),
      effect: { kind: 'policy_added', policyId: policy.policyId },
    }
    await append([
      {
        at: now,
        projectId,
        type: 'plan.policy_changed',
        actor: 'master',
        payload: { planId: plan.planId, rev: plan.rev + 1, policiesRev: plan.policiesRev + 1, added: policy, removedPolicyId: null },
      },
      { at: now, projectId, type: 'interjection.classified', actor: 'master', payload: { interjection } },
    ])
    return {
      ok: true,
      planId: plan.planId,
      rev: plan.rev + 1,
      status: plan.status,
      summary: `已记为规则 r${plan.policiesRev + 1}，在跑会话会收到补发`,
      issues: [],
    }
  }

  const interjectRequest = async (
    plan: Plan,
    ownTask: Task | undefined,
    text: string,
    base: InterjectionBase,
    now: IsoTime,
    snapshot: ProjectionSnapshot,
  ): Promise<CoworkPlanResult> => {
    const interjection: Interjection = { ...base, interjectionId: deps.newInterjectionId(), effect: { kind: 'replan_requested' } }
    await append([{ at: now, projectId, type: 'interjection.classified', actor: 'master', payload: { interjection } }])
    const features = [...snapshot.features.values()].filter((feature) => feature.planId === plan.planId)
    const tasks = [...snapshot.tasks.values()].filter((task) => task.planId === plan.planId)
    return {
      ok: true,
      planId: plan.planId,
      rev: plan.rev,
      status: plan.status,
      summary: '已记为新需求。派生 planner 子代理并把 plannerBrief 交给它。',
      issues: [],
      plannerBrief: replanBrief({ plan, features, tasks }, { reason: text, taskIds: ownTask === undefined ? [] : [ownTask.taskId] }),
    }
  }

  return {
    async interject(input) {
      const snapshot = await store.snapshot()
      const plan = snapshot.plans.get(input.planId)
      if (plan === undefined) return failedResult(plan, `计划不存在：${input.planId}`)
      if (plan.status === 'done' || plan.status === 'cancelled') return failedResult(plan, `计划已结束：${plan.status}`)
      const text = input.text.trim()
      if (text === '') return failedResult(plan, '插话内容为空')

      const now = ports.clock.now()
      const taskInPlan = input.taskId === undefined ? undefined : snapshot.tasks.get(input.taskId)
      const ownTask = taskInPlan !== undefined && taskInPlan.planId === plan.planId ? taskInPlan : undefined
      const base: InterjectionBase = {
        interjectionId: '',
        planId: plan.planId,
        kind: input.kind,
        text,
        taskId: input.taskId ?? null,
        createdAt: now,
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
      }

      if (input.kind === 'decision') return interjectDecision(plan, ownTask, text, base, now, snapshot)
      if (input.kind === 'policy') return interjectPolicy(plan, text, base, now)
      return interjectRequest(plan, ownTask, text, base, now, snapshot)
    },

    async revoke(interjectionId) {
      const events = await ports.events.read()
      const classified = events.find(
        (event): event is Extract<DomainEvent, { readonly type: 'interjection.classified' }> =>
          event.type === 'interjection.classified' && event.payload.interjection.interjectionId === interjectionId,
      )
      if (classified === undefined) throw new InterjectionError('unknown', `插话不存在：${interjectionId}`)
      if (events.some((event) => event.type === 'interjection.revoked' && event.payload.interjectionId === interjectionId)) {
        throw new InterjectionError('already_revoked', `插话已撤回：${interjectionId}`)
      }
      const snapshot = await store.snapshot()
      if (!revocableIds(events, snapshot.tasks).has(interjectionId)) {
        throw new InterjectionError('not_revocable', `插话已不能撤回：${interjectionId}`)
      }

      const { interjection } = classified.payload
      const now = ports.clock.now()
      const revoked: NewDomainEvent = { at: now, projectId, type: 'interjection.revoked', actor: 'user', payload: { interjectionId } }
      const effect = interjection.effect
      if (effect.kind === 'forwarded') {
        try {
          await ports.sessions.prompt({
            sessionId: effect.sessionId,
            text: `【撤回】${effect.taskId}：请忽略刚才转发的用户原话「${cut40(interjection.text)}」。`,
            mode: 'steer',
          })
        } catch {
          // 投递失败不挡撤回：撤回本身已记下。
        }
        await append([revoked])
        return
      }
      if (effect.kind === 'policy_added') {
        const plan = snapshot.plans.get(interjection.planId)
        if (plan !== undefined && plan.policies.some((policy) => policy.policyId === effect.policyId)) {
          await append([
            {
              at: now,
              projectId,
              type: 'plan.policy_changed',
              actor: 'user',
              payload: { planId: plan.planId, rev: plan.rev + 1, policiesRev: plan.policiesRev + 1, added: null, removedPolicyId: effect.policyId },
            },
            revoked,
          ])
          return
        }
      }
      await append([revoked])
    },
  }
}
