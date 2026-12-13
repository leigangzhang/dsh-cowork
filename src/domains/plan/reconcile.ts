/**
 * 对账（P2）：进程启动时和每个看门狗 tick 调一次。读快照、session/list 和看门狗自己的历史信号，
 * 调 evaluateLeases，再把每条 finding 写成事件并执行处置。规则以 tests/domains/plan/reconcile.test.mjs 为准。
 * 不重启宿主、不中止回合、不归档会话；只经 SessionHost.prompt（steer）向主题会话注入。
 *
 * 一、watchdogLedger(input)（纯函数）：从历史 watchdog.signal 事件还原 evaluateLeases 的三个去重输入。
 *    只看 type 为 watchdog.signal、且 payload.dryRun 等于 input.dryRun 的事件，按 seq 顺序（P2 T-0024：dry-run 与实跑各记各的，
 *    dry-run 期间不重复记同一信号，切到实跑后也不会因为 dry-run 的「询问」直接升级成 mark_suspect）。
 *    - openQueries：action = status_query 的信号，每个 assignment 只留最晚一条 { assignmentId, at: 事件 at }；
 *      该 assignment 在快照里已 released、或 lastProgressAt 不早于询问时间（已回应）的不算。
 *    - injections：action 为 status_query 或 resend_policies、且 sessionId 非 null 的信号 → { sessionId, at: 事件 at }，按 seq 顺序。
 *    - handledKeys：action = resend_policies 的 key；action = alert 的 key，当它的 inboxItemId 为 null（dry-run）
 *      或该收件箱条目在快照里还没 resolved（resolvedAt 为 null）时。去重，按首次出现的顺序。
 *    mark_suspect、reclaim 的信号不进 ledger（任务状态与 assignment 已表达）。
 *
 * 二、createReconciler(deps).reconcile({ dryRun })：
 *  1. now = clock.now()；snapshot = store.snapshot()；sessions = sessions.listSessions()；events = events.read()。
 *  1a. P3：options.resumedFrom 非 null 且早于 now 时，先单独 append 一条 host.suspended { from: resumedFrom, to: now }
 *     （actor 'watchdog'，at = now；dry-run 也写，这是事实不是处置）并推送，再读事件。宿主在 watchdogTickMode 返回
 *     resumed 且上次 tick 时间非 null 时传 resumedFrom = 上次 tick 时间；缺省为 null。用例在 tests/domains/plan/active-time.test.mjs。
 *  2. findings = evaluateLeases({ now, 快照里的 plans / tasks / assignments（按快照顺序）, sessions, ...watchdogLedger(…),
 *     suspensions: suspensionsFrom(events) })。
 *  3. 按 findings 顺序逐条处理，每条的事件一次 append（actor = 'watchdog'，at = now，projectId = deps.projectId），
 *     写入后逐条经 publisher.publish(projectId, { type: 'event', event }) 推送。第一条事件总是
 *     watchdog.signal { kind, taskId, assignmentId, evidence, key, action, sessionId, dryRun, inboxItemId }。
 *     inboxItemId：不是 dry-run 且这条处置会写收件箱条目（alert；mark_suspect；reclaim 写任务）时 = newInboxItemId()，否则 null。
 *     dry-run 时只写这一条事件，不执行下面的处置、不调宿主。
 *  4. 处置（task = 快照里的任务）：
 *     - status_query：append 后 sessions.prompt({ sessionId, mode: 'steer', text:
 *         `【状态询问】<taskId>：看门狗发现 <kind>。请调用 cowork_task_report 报告当前状态（progress / blocked / done）。` })。
 *     - resend_policies：append 后 sessions.prompt({ sessionId, mode: 'steer', text:
 *         `【规则更新】policies rev <计划 policiesRev>：` + 每条 policy 一行 `\n- <text>` })。
 *       两种 prompt 抛错都吞掉（信号已记下，冷却照常生效），继续下一条。
 *     - mark_suspect：task.status_changed <当前> → suspect（cause lease_expired，note = evidence）；收件箱条目「疑似停滞」。
 *     - reclaim：assignment.released { reason: 'session_lost' }；然后
 *         只读任务（contract.inScope 为空）：当前状态能直接到 ready → ready（session_lost）；否则先 → suspect（session_lost）再 → ready（session_lost）。
 *         写任务：当前状态不是 suspect 且能到 suspect → suspect（session_lost）；不改别的；收件箱条目「会话丢失」。
 *         「能到」按 TASK_TRANSITIONS。
 *     - alert：收件箱条目，approval_pending 标签「审批挂起」，overrun 标签「超时」。
 *  5. 收件箱条目：inbox.item_added { item }，item = { itemId: inboxItemId, kind: 'alert', priority: 'high',
 *     title: `<taskId> <标签>：<evidence 第一行去首尾空白后截到 40 码点>`, body: evidence, planId: task.planId, taskId,
 *     msgId: null, sessionId: finding.sessionId, actions, createdAt: now, resolvedAt: null }。actions：
 *       审批挂起 → [open_session「打开会话」主操作]；
 *       例外（1.10.0）：会话带 pendingApproval 且宿主实现了 decideApproval 时，kind = 'approval'，item 加 approval = pendingApproval，
 *       actions = [allow_once「允许一次」主操作, reject「拒绝」, open_session「打开会话」]；
 *       超时 → [open_session「打开会话」主操作, cancel「取消任务」]；
 *       疑似停滞、会话丢失 → [requeue「重新派发」主操作, cancel「取消任务」]。
 *     事件顺序：watchdog.signal → assignment.released（reclaim）→ task.status_changed（按发生顺序）→ inbox.item_added。
 *  6. 返回 { dryRun, findings }。
 */
import type {
  ApprovalRequest,
  Assignment,
  AssignmentId,
  DomainEvent,
  InboxAction,
  InboxItem,
  InboxItemId,
  IsoTime,
  NewDomainEvent,
  Plan,
  ProjectId,
  SessionId,
  Task,
  TaskStatus,
} from '../../protocol/index.js'
import type { ObservedSession, Ports } from './ports.js'
import { evaluateLeases, type WatchdogFinding, type WatchdogInput } from './watchdog.js'
import { suspensionsFrom } from './plan-observe.js'
import { canTransition } from './task-state.js'
import type { PlanStore } from './plan-store.js'

export interface LedgerInput {
  /** 事件日志（可以含其他类型，只看 watchdog.signal）。 */
  readonly events: readonly DomainEvent[]
  readonly assignments: readonly Assignment[]
  readonly inbox: readonly InboxItem[]
  /** 本次对账的模式：只计同模式的历史信号。 */
  readonly dryRun: boolean
}

export type WatchdogLedger = Pick<WatchdogInput, 'openQueries' | 'injections' | 'handledKeys'>

type WatchdogSignalEvent = Extract<DomainEvent, { readonly type: 'watchdog.signal' }>
type WatchdogSignalPayload = WatchdogSignalEvent['payload']

interface LedgerAccumulator {
  readonly latestQueries: Map<AssignmentId, { readonly assignmentId: AssignmentId; readonly at: IsoTime }>
  readonly injections: { readonly sessionId: SessionId; readonly at: IsoTime }[]
  readonly handled: Set<string>
  readonly handledKeys: string[]
}

/** dry-run 与实跑各记各的：切到实跑后不继承 dry-run 的询问与注入计数。 */
function signalEvents(events: readonly DomainEvent[], dryRun: boolean): WatchdogSignalEvent[] {
  return events
    .filter((event): event is WatchdogSignalEvent =>
      event.type === 'watchdog.signal' && event.payload.dryRun === dryRun)
    .sort((left, right) => left.seq - right.seq)
}

function markHandled(accumulator: LedgerAccumulator, key: string): void {
  if (accumulator.handled.has(key)) return
  accumulator.handled.add(key)
  accumulator.handledKeys.push(key)
}

function recordStatusQuery(
  accumulator: LedgerAccumulator,
  event: WatchdogSignalEvent,
  payload: WatchdogSignalPayload,
): void {
  if (payload.assignmentId === null) return
  accumulator.latestQueries.set(payload.assignmentId, { assignmentId: payload.assignmentId, at: event.at })
  if (payload.sessionId !== null) accumulator.injections.push({ sessionId: payload.sessionId, at: event.at })
}

function recordResendPolicies(
  accumulator: LedgerAccumulator,
  event: WatchdogSignalEvent,
  payload: WatchdogSignalPayload,
): void {
  if (payload.sessionId !== null) accumulator.injections.push({ sessionId: payload.sessionId, at: event.at })
  markHandled(accumulator, payload.key)
}

function recordAlert(
  accumulator: LedgerAccumulator,
  inboxById: ReadonlyMap<InboxItemId, InboxItem>,
  payload: WatchdogSignalPayload,
): void {
  if (payload.inboxItemId === null) {
    // dry-run 没有收件箱条目，但信号仍算已处理，避免下一 tick 重复记录。
    markHandled(accumulator, payload.key)
    return
  }
  const item = inboxById.get(payload.inboxItemId)
  if (item !== undefined && item.resolvedAt === null) markHandled(accumulator, payload.key)
}

function recordSignal(
  accumulator: LedgerAccumulator,
  inboxById: ReadonlyMap<InboxItemId, InboxItem>,
  event: WatchdogSignalEvent,
): void {
  const payload = event.payload
  if (payload.action === 'status_query') recordStatusQuery(accumulator, event, payload)
  else if (payload.action === 'resend_policies') recordResendPolicies(accumulator, event, payload)
  else if (payload.action === 'alert') recordAlert(accumulator, inboxById, payload)
}

function openQueriesFor(
  latestQueries: ReadonlyMap<AssignmentId, { readonly assignmentId: AssignmentId; readonly at: IsoTime }>,
  assignmentsById: ReadonlyMap<AssignmentId, Assignment>,
): { readonly assignmentId: AssignmentId; readonly at: IsoTime }[] {
  const openQueries: { readonly assignmentId: AssignmentId; readonly at: IsoTime }[] = []
  for (const query of latestQueries.values()) {
    const assignment = assignmentsById.get(query.assignmentId)
    if (assignment === undefined || assignment.state === 'released') continue
    // 询问之后有进展（lastProgressAt 不早于询问时间）视为已回应。
    if (assignment.lastProgressAt !== null && Date.parse(assignment.lastProgressAt) >= Date.parse(query.at)) continue
    openQueries.push(query)
  }
  return openQueries
}

export function watchdogLedger(input: LedgerInput): WatchdogLedger {
  const assignmentsById = new Map(input.assignments.map((assignment) => [assignment.assignmentId, assignment]))
  const inboxById = new Map(input.inbox.map((item) => [item.itemId, item]))
  const accumulator: LedgerAccumulator = {
    latestQueries: new Map(),
    injections: [],
    handled: new Set(),
    handledKeys: [],
  }

  for (const event of signalEvents(input.events, input.dryRun)) recordSignal(accumulator, inboxById, event)

  return {
    openQueries: openQueriesFor(accumulator.latestQueries, assignmentsById),
    injections: accumulator.injections,
    handledKeys: accumulator.handledKeys,
  }
}

/**
 * 看门狗 tick 的模式（P2 T-0024，纯函数；侦察 probes/P2-a.md）：宿主在启动和每个 tick 调一次，再按结果调 reconcile。
 * resumed = lastTickAt 为 null（进程刚启动）或 now − lastTickAt > max(2 × tickSeconds, 120) 秒（刚从睡眠醒来或卡住过）；
 * dryRun = 配置的 dryRun 或 resumed（宽限 tick 只记信号，不注入、不回收）。调用方每次调用后把 lastTickAt 记成 now。
 */
export interface TickModeInput {
  readonly lastTickAt: IsoTime | null
  readonly now: IsoTime
  readonly tickSeconds: number
  readonly dryRun: boolean
}

export function watchdogTickMode(input: TickModeInput): { readonly dryRun: boolean; readonly resumed: boolean } {
  const gapSeconds = input.lastTickAt === null
    ? Number.POSITIVE_INFINITY
    : (Date.parse(input.now) - Date.parse(input.lastTickAt)) / 1000
  const resumed = input.lastTickAt === null || gapSeconds > Math.max(2 * input.tickSeconds, 120)
  return { dryRun: input.dryRun || resumed, resumed }
}

export interface ReconcileDeps {
  readonly projectId: ProjectId
  readonly ports: Ports
  readonly store: PlanStore
  readonly newInboxItemId: () => InboxItemId
}

export interface ReconcileReport {
  readonly dryRun: boolean
  readonly findings: readonly WatchdogFinding[]
}

export interface Reconciler {
  reconcile(options: { readonly dryRun: boolean; readonly resumedFrom?: IsoTime | null }): Promise<ReconcileReport>
}

const APPROVAL_ACTIONS: readonly InboxAction[] = [
  { actionId: 'allow_once', label: '允许一次', primary: true },
  { actionId: 'reject', label: '拒绝', primary: false },
  { actionId: 'open_session', label: '打开会话', primary: false },
]

const INBOX_ACTIONS: Readonly<Record<'open_session' | 'requeue' | 'cancel', InboxAction>> = {
  open_session: { actionId: 'open_session', label: '打开会话', primary: true },
  requeue: { actionId: 'requeue', label: '重新派发', primary: true },
  cancel: { actionId: 'cancel', label: '取消任务', primary: false },
}

/** 该处置是否会写收件箱条目；只读任务的 reclaim 不写。 */
function writesInbox(finding: WatchdogFinding, task: Task): boolean {
  if (finding.action === 'alert' || finding.action === 'mark_suspect') return true
  if (finding.action === 'reclaim') return task.contract.inScope.length > 0
  return false
}

const ALERT_LABELS: Readonly<Partial<Record<WatchdogFinding['kind'], string>>> = {
  approval_pending: '审批挂起',
  overrun: '超时',
}

function inboxLabel(finding: WatchdogFinding): string {
  if (finding.action === 'mark_suspect') return '疑似停滞'
  if (finding.action === 'reclaim') return '会话丢失'
  return ALERT_LABELS[finding.kind] ?? '告警'
}

function inboxActions(finding: WatchdogFinding): readonly InboxAction[] {
  if (finding.action === 'alert') {
    if (finding.kind === 'approval_pending') return [INBOX_ACTIONS.open_session]
    return [INBOX_ACTIONS.open_session, INBOX_ACTIONS.cancel]
  }
  return [INBOX_ACTIONS.requeue, INBOX_ACTIONS.cancel]
}

/** 收件箱一行标题：evidence 第一行去首尾空白后截到 40 个码点。 */
function titleFor(finding: WatchdogFinding): string {
  const firstLine = (finding.evidence.split('\n')[0] ?? '').trim()
  return `${finding.taskId} ${inboxLabel(finding)}：${[...firstLine].slice(0, 40).join('')}`
}

function statusEvent(
  projectId: ProjectId,
  at: string,
  taskId: Task['taskId'],
  from: TaskStatus,
  to: TaskStatus,
  cause: 'lease_expired' | 'session_lost',
  note: string | null,
): NewDomainEvent {
  return {
    at,
    projectId,
    type: 'task.status_changed',
    actor: 'watchdog',
    payload: { taskId, from, to, cause, note },
  }
}

function isResumed(resumedFrom: IsoTime | null | undefined, now: IsoTime): resumedFrom is IsoTime {
  return resumedFrom !== undefined && resumedFrom !== null && Date.parse(resumedFrom) < Date.parse(now)
}

function suspendedEvent(projectId: ProjectId, now: IsoTime, from: IsoTime): NewDomainEvent {
  return {
    at: now,
    projectId,
    type: 'host.suspended',
    actor: 'watchdog',
    payload: { from, to: now },
  }
}

/** 该 finding 的处置是否会写收件箱条目；只读任务的 reclaim 不写。 */
function inboxItemIdFor(
  finding: WatchdogFinding,
  task: Task | undefined,
  dryRun: boolean,
  newInboxItemId: () => InboxItemId,
): InboxItemId | null {
  if (dryRun || task === undefined || !writesInbox(finding, task)) return null
  return newInboxItemId()
}

interface DispositionContext {
  readonly projectId: ProjectId
  readonly now: IsoTime
  readonly dryRun: boolean
  readonly inboxItemId: InboxItemId | null
  readonly sessionHost: Ports['sessions']
  readonly observedSessions: readonly ObservedSession[]
}

function watchdogSignalEvent(finding: WatchdogFinding, context: DispositionContext): NewDomainEvent {
  return {
    at: context.now,
    projectId: context.projectId,
    type: 'watchdog.signal',
    actor: 'watchdog',
    payload: {
      kind: finding.kind,
      taskId: finding.taskId,
      assignmentId: finding.assignmentId,
      evidence: finding.evidence,
      key: finding.key,
      action: finding.action,
      sessionId: finding.sessionId,
      dryRun: context.dryRun,
      inboxItemId: context.inboxItemId,
    },
  }
}

function markSuspectEvents(
  task: Task,
  finding: WatchdogFinding,
  context: DispositionContext,
): NewDomainEvent[] {
  if (!canTransition(task.status, 'suspect')) return []
  return [
    statusEvent(context.projectId, context.now, task.taskId, task.status, 'suspect', 'lease_expired', finding.evidence),
  ]
}

function readOnlyReclaimEvents(task: Task, context: DispositionContext): NewDomainEvent[] {
  // 只读任务不占写集合，能回 ready 就直接回；表不允许时经 suspect 中转。
  if (canTransition(task.status, 'ready')) {
    return [
      statusEvent(context.projectId, context.now, task.taskId, task.status, 'ready', 'session_lost', null),
    ]
  }
  if (canTransition(task.status, 'suspect') && canTransition('suspect', 'ready')) {
    return [
      statusEvent(context.projectId, context.now, task.taskId, task.status, 'suspect', 'session_lost', null),
      statusEvent(context.projectId, context.now, task.taskId, 'suspect', 'ready', 'session_lost', null),
    ]
  }
  return []
}

function reclaimEvents(
  task: Task,
  finding: WatchdogFinding,
  context: DispositionContext,
): NewDomainEvent[] {
  const released: NewDomainEvent = {
    at: context.now,
    projectId: context.projectId,
    type: 'assignment.released',
    actor: 'watchdog',
    payload: { assignmentId: finding.assignmentId, reason: 'session_lost' },
  }
  if (task.contract.inScope.length === 0) {
    return [released, ...readOnlyReclaimEvents(task, context)]
  }
  if (task.status !== 'suspect' && canTransition(task.status, 'suspect')) {
    return [
      released,
      statusEvent(context.projectId, context.now, task.taskId, task.status, 'suspect', 'session_lost', null),
    ]
  }
  return [released]
}

function approvalFor(finding: WatchdogFinding, context: DispositionContext): ApprovalRequest | null {
  if (finding.kind !== 'approval_pending' || context.sessionHost.decideApproval === undefined) return null
  return context.observedSessions.find((session) => session.sessionId === finding.sessionId)?.pendingApproval ?? null
}

function inboxItemEvent(
  finding: WatchdogFinding,
  task: Task,
  approval: ApprovalRequest | null,
  inboxItemId: InboxItemId,
  context: DispositionContext,
): NewDomainEvent {
  const item: InboxItem = {
    itemId: inboxItemId,
    kind: approval === null ? 'alert' : 'approval',
    priority: 'high',
    title: titleFor(finding),
    body: finding.evidence,
    planId: task.planId,
    taskId: task.taskId,
    msgId: null,
    sessionId: finding.sessionId,
    actions: approval === null ? inboxActions(finding) : APPROVAL_ACTIONS,
    ...(approval === null ? {} : { approval }),
    createdAt: context.now,
    resolvedAt: null,
  }
  return {
    at: context.now,
    projectId: context.projectId,
    type: 'inbox.item_added',
    actor: 'watchdog',
    payload: { item },
  }
}

function eventsForFinding(
  finding: WatchdogFinding,
  task: Task | undefined,
  context: DispositionContext,
): NewDomainEvent[] {
  const batch: NewDomainEvent[] = [watchdogSignalEvent(finding, context)]
  if (context.dryRun || task === undefined) return batch

  if (finding.action === 'mark_suspect') {
    batch.push(...markSuspectEvents(task, finding, context))
  } else if (finding.action === 'reclaim') {
    batch.push(...reclaimEvents(task, finding, context))
  }

  if (context.inboxItemId !== null) {
    batch.push(inboxItemEvent(finding, task, approvalFor(finding, context), context.inboxItemId, context))
  }
  return batch
}

async function promptFinding(
  finding: WatchdogFinding,
  task: Task | undefined,
  plans: ReadonlyMap<Plan['planId'], Plan>,
  sessionHost: Ports['sessions'],
): Promise<void> {
  if (finding.action === 'status_query' && finding.sessionId !== null) {
    try {
      await sessionHost.prompt({
        sessionId: finding.sessionId,
        mode: 'steer',
        text: `【状态询问】${finding.taskId}：看门狗发现 ${finding.kind}。请调用 cowork_task_report 报告当前状态（progress / blocked / done）。`,
      })
    } catch {
      // 信号已经落库，注入失败不影响冷却与下一次对账，继续下一条。
    }
    return
  }
  if (finding.action !== 'resend_policies' || finding.sessionId === null || task === undefined) return
  const plan = plans.get(task.planId)
  if (plan === undefined) return
  const text = `【规则更新】policies rev ${plan.policiesRev}：`
    + plan.policies.map((policy) => `\n- ${policy.text}`).join('')
  try {
    await sessionHost.prompt({ sessionId: finding.sessionId, mode: 'steer', text })
  } catch {
    // 同上：信号已记下；补发失败留给下一次策略版本或后续对账。
  }
}

export function createReconciler(deps: ReconcileDeps): Reconciler {
  const { projectId, ports, store } = deps

  const appendAndPublish = async (events: readonly NewDomainEvent[]): Promise<void> => {
    if (events.length === 0) return
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  return {
    reconcile: async ({ dryRun, resumedFrom }) => {
      const now = ports.clock.now()
      const snapshot = await store.snapshot()
      const sessions = await ports.sessions.listSessions()
      // 1a. 宿主刚睡醒：先把睡眠区间记成事实（dry-run 也写），再按含这段的事实读事件。
      if (isResumed(resumedFrom, now)) {
        await appendAndPublish([suspendedEvent(projectId, now, resumedFrom)])
      }
      const events = await ports.events.read()
      const assignments = [...snapshot.assignments.values()]
      const findings = evaluateLeases({
        now,
        plans: [...snapshot.plans.values()],
        tasks: [...snapshot.tasks.values()],
        assignments,
        sessions,
        ...watchdogLedger({ events, assignments, inbox: [...snapshot.inbox.values()], dryRun }),
        suspensions: suspensionsFrom(events),
      })

      for (const finding of findings) {
        const task = snapshot.tasks.get(finding.taskId)
        const inboxItemId = inboxItemIdFor(finding, task, dryRun, () => deps.newInboxItemId())
        const context: DispositionContext = {
          projectId,
          now,
          dryRun,
          inboxItemId,
          sessionHost: ports.sessions,
          observedSessions: sessions,
        }
        await appendAndPublish(eventsForFinding(finding, task, context))
        if (!dryRun) await promptFinding(finding, task, snapshot.plans, ports.sessions)
      }

      return { dryRun, findings }
    },
  }
}
