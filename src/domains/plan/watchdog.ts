/**
 * 看门狗：每个 tick 和进程启动时，比较期望状态（assignment、任务）与观察状态（session/list），
 * 只产生信号，不直接改业务状态。不重启宿主、不中止运行中的回合、不强制归档会话。纯函数；
 * 规则以 tests/domains/plan/watchdog.test.mjs 为准（P2）。
 *
 * 处置阶梯（由调用方按 finding.action 执行）：
 * 1. status_query：向主题 steer 一条状态询问，要求它调用 cowork_task_report；
 * 2. mark_suspect：询问后仍无响应，任务标为 suspect，经消息总线以 high 优先级上报 master；
 * 3. reclaim：会话丢失，调度器回收租约；幂等任务回到 ready，非幂等任务交规划器。
 * 另有 alert（写一条收件箱告警，kind alert）和 resend_policies（向会话补发变更的 policies）。
 * dry-run（P2 默认先开）由调用方实现：只写 watchdog.signal 事件，不执行 action。
 *
 * 一、候选：assignments 里 state 为 dispatched 或 running 的，按输入顺序逐个评估。
 *    任务找不到，或任务状态为 done / cancelled 的跳过。session = sessions 里 sessionId 相同的一行。
 *    下文「已处理」= finding.key 在 input.handledKeys 里（告警的收件箱条目未关闭、或已补发过 policies）。
 *    elapsed(t) = now − t（分钟）；时限比较都是「≥ 时限」即触发。
 *
 * 二、每个 assignment 按顺序检查，命中即停（第 4 步之后的 overrun、policies_behind 可以同时出现）：
 *  1. lost_session → reclaim：sessionId 为 null，或 sessions 里没有这一行，或该行 archived。
 *     key = `lost_session:<assignmentId>`。任务是 blocked / suspect 也照样产生。
 *  2. 审批挂起：session.pendingApprovalSince 不为 null 时，本 assignment 不再做第 3 步之后的任何检查
 *     （审批期间不注入、时限暂停）。若 elapsed(pendingApprovalSince) ≥ APPROVAL_ALERT_AFTER_MINUTES
 *     且未处理 → approval_pending / alert，key = `approval_pending:<assignmentId>`。
 *     收件箱条目带会话直达入口，不代答。
 *  3. 任务状态为 blocked（定时器暂停租约计时）、reported、in_review、merge_ready（主题已交付，
 *     评审方的问题由对账处理）时，不再检查。
 *  4. 时限信号（取第一个成立的）：
 *     a. stale_dispatch：state = dispatched，会话不在跑，elapsed(dispatchedAt ?? reservedAt) ≥ dispatchToStartMinutes。
 *     b. silent_idle：state = running，会话不在跑，lastEventAt 不为 null，lastProgressAt 为 null 或早于
 *        lastEventAt（空闲后没有上报），elapsed(lastEventAt) ≥ reportGraceMinutes。
 *     c. stalled：state = running，会话在跑，elapsed(lastProgressAt ?? startedAt ?? dispatchedAt ?? reservedAt)
 *        ≥ heartbeatMinutes。
 *     成立时按阶梯（key = `<信号>:<assignmentId>`）：
 *       - 任务已是 suspect：不产生（已上报，等 master 或用户处置）；
 *       - openQueries 里有本 assignment 的询问：elapsed(询问时间) ≥ reportGraceMinutes → mark_suspect；否则不产生；
 *       - 没有询问：本会话最近 60 分钟内（at > now − 60 分钟）的注入 ≥ INJECTIONS_PER_HOUR 次 → mark_suspect
 *         （限频，不再注入）；否则最近一次注入在 INJECTION_COOLDOWN_MINUTES 分钟内（at > now − 冷却）→ 不产生；
 *         否则 → status_query。
 *     第 4 步有信号成立（无论是否产生 finding）时，本 assignment 不再做第 5、6 步。
 *  5. overrun → alert：state = running，startedAt 不为 null，活跃时间 activeMinutes(startedAt, now, input.suspensions)
 *     ≥ startToDoneMinutes，未处理。key = `overrun:<assignmentId>`。P3：宿主睡眠（host.suspended）不计入，
 *     用例在 tests/domains/plan/active-time.test.mjs；其余时限仍按墙钟（唤醒后第一个 tick 是 dry-run 宽限）。
 *  6. policies_behind → resend_policies：任务所在计划的 policiesRev > 任务契约的 policiesRev，未处理，
 *     且注入不受限（同第 4 步：60 分钟内 < INJECTIONS_PER_HOUR 次，且不在冷却内）。
 *     key = `policies_behind:<assignmentId>@<计划 policiesRev>`。计划找不到时跳过。
 *
 * 三、finding 字段：kind、key、assignmentId、taskId、sessionId（assignment 的，可为 null）、action、evidence。
 *    evidence 是给人看的一句话，用例不比对。孤儿评审（orphan_reviewer）不在这里判断，由对账按评审记录处理。
 */
import type {
  Assignment,
  AssignmentId,
  IsoTime,
  Plan,
  PlanId,
  SessionId,
  Task,
  TaskId,
  WatchdogAction,
  WatchdogSignalKind,
} from '../../protocol/index.js'
export type { WatchdogAction } from '../../protocol/index.js'
import type { ObservedSession } from './ports.js'
import { activeMinutes, type Suspension } from './plan-observe.js'

/** 审批挂起多久后进收件箱（分钟）；与设计稿 R4 对齐为 3（T-0015）。 */
const APPROVAL_ALERT_AFTER_MINUTES = 3
/** 两次注入同一会话的最小间隔（分钟）。 */
const INJECTION_COOLDOWN_MINUTES = 10
/** 同一会话每 60 分钟最多注入次数；超过就不再注入，直接上报。 */
const INJECTIONS_PER_HOUR = 3

export interface WatchdogQuery {
  readonly assignmentId: AssignmentId
  readonly at: IsoTime
}

export interface WatchdogInjection {
  readonly sessionId: SessionId
  readonly at: IsoTime
}

export interface WatchdogInput {
  readonly now: IsoTime
  readonly plans: readonly Plan[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly sessions: readonly ObservedSession[]
  /** 已经发过状态询问、还没回应的 assignment（主题上报后由调用方移除）。 */
  readonly openQueries: readonly WatchdogQuery[]
  /** 最近对主题会话的注入（状态询问、补发 policies），用于冷却与限频。 */
  readonly injections: readonly WatchdogInjection[]
  /** 已处理的 finding key：告警条目未关闭，或已补发过的 policies 版本。 */
  readonly handledKeys: readonly string[]
  /** 宿主睡眠区间（P3，来自 host.suspended 事件），overrun 按活跃时间算。 */
  readonly suspensions: readonly Suspension[]
}

export interface WatchdogFinding {
  readonly kind: WatchdogSignalKind
  /** 去重键，见文件头。 */
  readonly key: string
  readonly assignmentId: AssignmentId
  readonly taskId: TaskId
  readonly sessionId: SessionId | null
  /** 下一步处置。 */
  readonly action: WatchdogAction
  readonly evidence: string
}

const MINUTE_MS = 60_000

/** 不计时的任务状态：主题已交付，时限暂停。 */
const UNTIMED_TASK_STATUSES: ReadonlySet<Task['status']> = new Set(['blocked', 'reported', 'in_review', 'merge_ready'])

function elapsedMinutes(now: IsoTime, at: IsoTime): number {
  return (Date.parse(now) - Date.parse(at)) / MINUTE_MS
}

/** 时限比较：elapsed ≥ limit 即触发。 */
function reached(now: IsoTime, at: IsoTime, limitMinutes: number): boolean {
  return elapsedMinutes(now, at) >= limitMinutes
}

/** 滑动窗口：at > now − windowMinutes（严格大于）。 */
function withinWindow(now: IsoTime, at: IsoTime, windowMinutes: number): boolean {
  return Date.parse(at) > Date.parse(now) - windowMinutes * MINUTE_MS
}

/** 证据里的分钟数；不用精确到毫秒。 */
function formatMinutes(minutes: number): string {
  return `${Math.round(minutes * 10) / 10}`
}

interface LeaseSignal {
  readonly kind: WatchdogSignalKind
  /** 用来算 elapsed 的时间点。 */
  readonly at: IsoTime
  readonly limitMinutes: number
}

/** 第 4 步 a：投递后迟迟没开工。 */
function staleDispatchSignal(
  assignment: Assignment,
  session: ObservedSession,
  now: IsoTime,
  dispatchedAt: IsoTime,
): LeaseSignal | null {
  if (assignment.state !== 'dispatched' || session.running) return null
  if (!reached(now, dispatchedAt, assignment.deadlines.dispatchToStartMinutes)) return null
  return { kind: 'stale_dispatch', at: dispatchedAt, limitMinutes: assignment.deadlines.dispatchToStartMinutes }
}

/** 第 4 步 b：会话空闲，且空闲后没有上报进展。 */
function silentIdleSignal(assignment: Assignment, session: ObservedSession, now: IsoTime): LeaseSignal | null {
  if (assignment.state !== 'running' || session.running || session.lastEventAt === null) return null
  const idleSince = session.lastEventAt
  const reportedAfterIdle =
    assignment.lastProgressAt !== null && Date.parse(assignment.lastProgressAt) >= Date.parse(idleSince)
  if (reportedAfterIdle || !reached(now, idleSince, assignment.deadlines.reportGraceMinutes)) return null
  return { kind: 'silent_idle', at: idleSince, limitMinutes: assignment.deadlines.reportGraceMinutes }
}

/** 第 4 步 c：会话在跑但心跳超时。 */
function stalledSignal(
  assignment: Assignment,
  session: ObservedSession,
  now: IsoTime,
  dispatchedAt: IsoTime,
): LeaseSignal | null {
  if (assignment.state !== 'running' || !session.running) return null
  const lastProgressAt = assignment.lastProgressAt ?? assignment.startedAt ?? dispatchedAt
  if (!reached(now, lastProgressAt, assignment.deadlines.heartbeatMinutes)) return null
  return { kind: 'stalled', at: lastProgressAt, limitMinutes: assignment.deadlines.heartbeatMinutes }
}

/** 第 4 步：取第一个成立的时限信号。 */
function leaseSignal(assignment: Assignment, session: ObservedSession, now: IsoTime): LeaseSignal | null {
  const dispatchedAt = assignment.dispatchedAt ?? assignment.reservedAt
  return (
    staleDispatchSignal(assignment, session, now, dispatchedAt)
    ?? silentIdleSignal(assignment, session, now)
    ?? stalledSignal(assignment, session, now, dispatchedAt)
  )
}

/** 注入限频：60 分钟内 ≥ INJECTIONS_PER_HOUR 次。 */
function injectionCapReached(now: IsoTime, sessionId: SessionId, injections: WatchdogInput['injections']): boolean {
  const recentCount = injections.filter(
    (injection) => injection.sessionId === sessionId && withinWindow(now, injection.at, 60),
  ).length
  return recentCount >= INJECTIONS_PER_HOUR
}

/** 冷却内：最近一次注入在 INJECTION_COOLDOWN_MINUTES 分钟内。 */
function inInjectionCooldown(now: IsoTime, sessionId: SessionId, injections: WatchdogInput['injections']): boolean {
  const lastAt = mostRecentAt(
    injections.filter((injection) => injection.sessionId === sessionId).map((injection) => injection.at),
  )
  return lastAt !== null && withinWindow(now, lastAt, INJECTION_COOLDOWN_MINUTES)
}

function mostRecentAt(times: readonly IsoTime[]): IsoTime | null {
  let latest: IsoTime | null = null
  for (const at of times) {
    if (latest === null || Date.parse(at) > Date.parse(latest)) latest = at
  }
  return latest
}

interface FindingBase {
  readonly assignmentId: AssignmentId
  readonly taskId: TaskId
  readonly sessionId: SessionId | null
}

interface LeaseContext {
  readonly now: IsoTime
  readonly handled: ReadonlySet<string>
  readonly openQueries: WatchdogInput['openQueries']
  readonly injections: WatchdogInput['injections']
  readonly suspensions: WatchdogInput['suspensions']
  readonly plansById: ReadonlyMap<PlanId, Plan>
}

/** 一、候选：只看 dispatched / running。 */
function isLeaseCandidate(assignment: Assignment): boolean {
  return assignment.state === 'dispatched' || assignment.state === 'running'
}

/** 任务必须存在且未结束。 */
function isActiveTask(task: Task | undefined): task is Task {
  return task !== undefined && task.status !== 'done' && task.status !== 'cancelled'
}

/** 二.1 会话丢失。 */
function lostSessionFinding(base: FindingBase): WatchdogFinding {
  return {
    kind: 'lost_session',
    key: `lost_session:${base.assignmentId}`,
    ...base,
    action: 'reclaim',
    evidence: `会话 ${base.sessionId ?? '（未绑定）'} 不存在或已归档，回收租约`,
  }
}

/** 二.2 审批挂起：只告警，不再做后续检查。 */
function approvalPendingFinding(
  base: FindingBase,
  sessionId: SessionId,
  pendingSince: IsoTime,
  now: IsoTime,
  handled: ReadonlySet<string>,
): WatchdogFinding | null {
  const key = `approval_pending:${base.assignmentId}`
  const waiting = elapsedMinutes(now, pendingSince)
  if (waiting < APPROVAL_ALERT_AFTER_MINUTES || handled.has(key)) return null
  return {
    kind: 'approval_pending',
    key,
    ...base,
    action: 'alert',
    evidence: `会话 ${sessionId} 审批挂起 ${formatMinutes(waiting)} 分钟（≥ ${APPROVAL_ALERT_AFTER_MINUTES} 分钟）`,
  }
}

/** 二.4 时限信号对应的 finding。 */
function leaseSignalFinding(
  base: FindingBase,
  signal: LeaseSignal,
  action: WatchdogAction,
  now: IsoTime,
): WatchdogFinding {
  return {
    kind: signal.kind,
    key: `${signal.kind}:${base.assignmentId}`,
    ...base,
    action,
    evidence: `${signal.kind}：距 ${signal.at} 已 ${formatMinutes(elapsedMinutes(now, signal.at))} 分钟（≥ ${signal.limitMinutes} 分钟）`,
  }
}

/** 二.5 overrun（按活跃时间，扣除宿主睡眠）。 */
function overrunFinding(
  base: FindingBase,
  assignment: Assignment,
  now: IsoTime,
  suspensions: WatchdogInput['suspensions'],
  handled: ReadonlySet<string>,
): WatchdogFinding | null {
  if (assignment.state !== 'running' || assignment.startedAt === null) return null
  const key = `overrun:${base.assignmentId}`
  const running = activeMinutes(assignment.startedAt, now, suspensions)
  if (running < assignment.deadlines.startToDoneMinutes || handled.has(key)) return null
  return {
    kind: 'overrun',
    key,
    ...base,
    action: 'alert',
    evidence: `开工 ${formatMinutes(running)} 分钟未完成（≥ ${assignment.deadlines.startToDoneMinutes} 分钟）`,
  }
}

/** 二.6 计划 policies 比任务契约新，且注入不受限。 */
function policiesBehindFinding(
  base: FindingBase,
  task: Task,
  plan: Plan,
  sessionId: SessionId,
  now: IsoTime,
  injections: WatchdogInput['injections'],
  handled: ReadonlySet<string>,
): WatchdogFinding | null {
  if (plan.policiesRev <= task.contract.policiesRev) return null
  const key = `policies_behind:${base.assignmentId}@${plan.policiesRev}`
  const limited = injectionCapReached(now, sessionId, injections) || inInjectionCooldown(now, sessionId, injections)
  if (handled.has(key) || limited) return null
  return {
    kind: 'policies_behind',
    key,
    ...base,
    action: 'resend_policies',
    evidence: `计划 policies 版本 ${plan.policiesRev} 比契约 ${task.contract.policiesRev} 新`,
  }
}

/** 二、按顺序检查一个 assignment；命中即停的检查返回后不再做后续步骤。 */
function evaluateAssignment(
  context: LeaseContext,
  assignment: Assignment,
  task: Task,
  sessionId: SessionId | null,
  session: ObservedSession | undefined,
): WatchdogFinding[] {
  const base: FindingBase = { assignmentId: assignment.assignmentId, taskId: task.taskId, sessionId }
  if (sessionId === null || session === undefined || session.archived) return [lostSessionFinding(base)]
  if (session.pendingApprovalSince !== null) {
    const finding = approvalPendingFinding(base, sessionId, session.pendingApprovalSince, context.now, context.handled)
    return finding === null ? [] : [finding]
  }
  if (UNTIMED_TASK_STATUSES.has(task.status)) return []
  const signal = leaseSignal(assignment, session, context.now)
  if (signal !== null) {
    if (task.status === 'suspect') return []
    const action = decideLadderAction(assignment, sessionId, context.now, context.openQueries, context.injections)
    return action === null ? [] : [leaseSignalFinding(base, signal, action, context.now)]
  }
  const overrun = overrunFinding(base, assignment, context.now, context.suspensions, context.handled)
  const plan = context.plansById.get(task.planId)
  const policies = plan === undefined
    ? null
    : policiesBehindFinding(base, task, plan, sessionId, context.now, context.injections, context.handled)
  return [overrun, policies].filter((finding): finding is WatchdogFinding => finding !== null)
}

export function evaluateLeases(input: WatchdogInput): readonly WatchdogFinding[] {
  const { now, handledKeys, openQueries, injections } = input
  const handled = new Set(handledKeys)
  const tasksById = new Map(input.tasks.map((task) => [task.taskId, task]))
  const plansById = new Map(input.plans.map((plan) => [plan.planId, plan]))
  const sessionsById = new Map(input.sessions.map((session) => [session.sessionId, session]))
  const context: LeaseContext = {
    now,
    handled,
    openQueries,
    injections,
    suspensions: input.suspensions,
    plansById,
  }
  const findings: WatchdogFinding[] = []

  for (const assignment of input.assignments) {
    if (!isLeaseCandidate(assignment)) continue
    const task = tasksById.get(assignment.taskId)
    if (!isActiveTask(task)) continue
    const sessionId = assignment.sessionId
    const session = sessionId === null ? undefined : sessionsById.get(sessionId)
    for (const finding of evaluateAssignment(context, assignment, task, sessionId, session)) {
      findings.push(finding)
    }
  }

  return findings
}

/** 第 4 步的阶梯：null 表示本次不产生 finding。 */
function decideLadderAction(
  assignment: Assignment,
  sessionId: SessionId,
  now: IsoTime,
  openQueries: WatchdogInput['openQueries'],
  injections: WatchdogInput['injections'],
): WatchdogAction | null {
  const queryAt = mostRecentAt(
    openQueries.filter((item) => item.assignmentId === assignment.assignmentId).map((item) => item.at),
  )
  if (queryAt !== null) {
    // 询问后已过宽限期仍无回应：升级为 suspect；否则等回应。
    return reached(now, queryAt, assignment.deadlines.reportGraceMinutes) ? 'mark_suspect' : null
  }
  // 限频超出：不再注入，直接上报；冷却内：等待下一次注入机会。
  if (injectionCapReached(now, sessionId, injections)) return 'mark_suspect'
  if (inInjectionCooldown(now, sessionId, injections)) return null
  return 'status_query'
}
