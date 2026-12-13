/**
 * 收件箱操作（P2）：面板 `POST /inbox/:itemId/resolve` 的后端。用户在收件箱里选了一个操作 →
 * 关闭条目、按操作推进任务或计划、必要时给主题会话投一句话。规则以 tests/domains/plan/inbox-resolve.test.mjs 为准。
 *
 * createInboxResolver(deps).resolve({ itemId, actionId, note })：
 * 一、拒绝（按此顺序检查，命中即抛 InboxResolveError，不写事件、不调宿主）：
 *    unknown_item（快照里没有这个条目）→ already_resolved（resolvedAt 不为 null）→
 *    unknown_action（actionId 不在条目的 actions 里）→ note_required（answer 而 note 去首尾空白后为空）→
 *    illegal_state（下表要做的状态转换不在 TASK_TRANSITIONS / PLAN_TRANSITIONS 里，或需要任务、计划而找不到）。
 *    1.10.0：actionId 是 allow_once / reject 时，先调 sessions.decideApproval({ sessionId, requestId, decision: actionId })，
 *    再写事件；条目缺 approval / sessionId 或宿主没实现 → illegal_state；返回 false → approval_gone（不写事件，条目保持打开）。
 * 二、事件（projectId，actor = 'user'，at = clock.now()），全部一次 append，写入后逐条推送：
 *    先 inbox.item_resolved { itemId, resolution }，resolution = note 非空时 `<actionId>：<note>`，否则 actionId；
 *    再按 actionId（task = 条目 taskId 对应的任务；live = 该任务在快照里最后一条 state ≠ released 的 assignment，可能没有）：
 *
 * | actionId              | 事件（按顺序）                                                                       | 投给主题会话（append 之后） |
 * |-----------------------|--------------------------------------------------------------------------------------|-----------------------------|
 * | approve               | 计划 draft → approved → active（plan.status_changed，rev = 计划 rev，reason 'inbox_approved'）；计划已是 approved 时只做 approved → active | — |
 * | open、open_session    | 无                                                                                   | — |
 * | answer                | 任务 blocked → running（answered，note）；任务不是 blocked 时不改状态                 | live 有会话：queue `【用户回复】<taskId>：<note>` |
 * | cancel                | live 存在 → assignment.released（cancelled）；任务 → cancelled（cancelled，note）      | live 有会话：steer `【取消】<taskId>：用户在收件箱取消了这个任务，请停止相关工作，不用再上报。` |
 * | requeue               | live 存在 → assignment.released（requeued）；任务 → ready（requeued，note）            | live 有会话：同 cancel 的 steer 文本 |
 * | accept                | 任务 suspect → running（answered）→ reported（reported_done）→ reviewPolicy 为 none：done（accepted）且 live 存在时 assignment.released（done）；否则 in_review（review_requested） | — |
 * | revise                | 任务 suspect → running（needs_revision，note）                                         | live 有会话：queue `【退回修改】<taskId>：<note>`；note 为空时用 `请按复核意见修改后重新上报 done。` |
 * | 其他                  | 无                                                                                   | — |
 *
 *    task.status_changed 的 note：表里写了 note 的用 note（为空时 null），其余 null。
 *    投递抛错吞掉（条目已关闭）。
 * 三、返回 { ok: true }。
 */
import {
  PLAN_TRANSITIONS,
  type Assignment,
  type InboxItem,
  type InboxItemId,
  type IsoTime,
  type NewDomainEvent,
  type Plan,
  type PlanStatus,
  type ProjectId,
  type SessionId,
  type Task,
  type TaskStatus,
  type TaskTransitionCause,
} from '../../protocol/index.js'
import type { DeliveryMode, Ports } from './ports.js'
import { InboxResolveError } from './errors.js'
import type { PlanStore } from './plan-store.js'
import { canTransition } from './task-state.js'

export interface InboxResolverDeps {
  readonly projectId: ProjectId
  readonly ports: Ports
  readonly store: PlanStore
}

export interface InboxResolveInput {
  readonly itemId: InboxItemId
  readonly actionId: string
  readonly note?: string
}

export interface InboxResolver {
  resolve(input: InboxResolveInput): Promise<{ readonly ok: true }>
}

const DEFAULT_REVISE_NOTE = '请按复核意见修改后重新上报 done。'

/** 收件箱条目对应的任务在快照里的最后一条未释放 assignment。 */
function liveAssignment(assignments: readonly Assignment[], taskId: Task['taskId']): Assignment | undefined {
  return assignments.filter((assignment) => assignment.taskId === taskId && assignment.state !== 'released').at(-1)
}

function taskTransition(
  projectId: ProjectId,
  at: IsoTime,
  taskId: Task['taskId'],
  from: TaskStatus,
  to: TaskStatus,
  cause: TaskTransitionCause,
  note: string | null,
): NewDomainEvent {
  return {
    at,
    projectId,
    type: 'task.status_changed',
    actor: 'user',
    payload: { taskId, from, to, cause, note },
  }
}

function planTransition(
  projectId: ProjectId,
  at: IsoTime,
  plan: Plan,
  from: PlanStatus,
  to: PlanStatus,
): NewDomainEvent {
  return {
    at,
    projectId,
    type: 'plan.status_changed',
    actor: 'user',
    payload: { planId: plan.planId, rev: plan.rev, from, to, reason: 'inbox_approved' },
  }
}

function releaseAssignment(
  projectId: ProjectId,
  at: IsoTime,
  assignment: Assignment,
  reason: 'cancelled' | 'requeued' | 'done',
): NewDomainEvent {
  return {
    at,
    projectId,
    type: 'assignment.released',
    actor: 'user',
    payload: { assignmentId: assignment.assignmentId, reason },
  }
}

function illegal(detail: string): never {
  throw new InboxResolveError('illegal_state', detail)
}

interface SessionPrompt {
  readonly sessionId: SessionId
  readonly text: string
  readonly mode: DeliveryMode
}

interface ActionContext {
  readonly projectId: ProjectId
  readonly at: IsoTime
  readonly task: Task | undefined
  readonly live: Assignment | undefined
  readonly plan: Plan | undefined
  readonly note: string
  readonly noteOrNull: string | null
}

/** 一个 action 产生的事件（按顺序）与要投给主题会话的一句话。 */
interface ActionEffect {
  readonly events: readonly NewDomainEvent[]
  readonly prompt?: SessionPrompt
}

function resolvedEvent(
  projectId: ProjectId,
  at: IsoTime,
  item: InboxItem,
  actionId: string,
  note: string,
): NewDomainEvent {
  return {
    at,
    projectId,
    type: 'inbox.item_resolved',
    actor: 'user',
    payload: { itemId: item.itemId, resolution: note === '' ? actionId : `${actionId}：${note}` },
  }
}

function approvePlan(context: ActionContext): ActionEffect {
  const { projectId, at, plan } = context
  if (plan === undefined) illegal('批准计划需要条目带有效的计划')
  const steps: [PlanStatus, PlanStatus][] = []
  if (plan.status === 'draft') steps.push(['draft', 'approved'])
  else if (plan.status !== 'approved') illegal(`计划状态 ${plan.status} 不能批准`)
  steps.push(['approved', 'active'])
  for (const [from, to] of steps) {
    if (!PLAN_TRANSITIONS[from].includes(to)) illegal(`计划状态 ${from} 不能转到 ${to}`)
  }
  return { events: steps.map(([from, to]) => planTransition(projectId, at, plan, from, to)) }
}

function answerTask(context: ActionContext): ActionEffect {
  const { projectId, at, task, live, note, noteOrNull } = context
  if (task === undefined) illegal('回复需要条目带有效的任务')
  const events: NewDomainEvent[] = []
  if (task.status === 'blocked') {
    if (!canTransition('blocked', 'running')) illegal('任务状态不能回到 running')
    events.push(taskTransition(projectId, at, task.taskId, 'blocked', 'running', 'answered', noteOrNull))
  }
  const prompt: SessionPrompt | undefined =
    live !== undefined && live.sessionId !== null
      ? { sessionId: live.sessionId, mode: 'queue', text: `【用户回复】${task.taskId}：${note}` }
      : undefined
  return { events, prompt }
}

function cancelTask(context: ActionContext): ActionEffect {
  const { projectId, at, task, live, noteOrNull } = context
  if (task === undefined) illegal('取消任务需要条目带有效的任务')
  if (!canTransition(task.status, 'cancelled')) illegal(`任务状态 ${task.status} 不能取消`)
  const events: NewDomainEvent[] = []
  if (live !== undefined) events.push(releaseAssignment(projectId, at, live, 'cancelled'))
  events.push(taskTransition(projectId, at, task.taskId, task.status, 'cancelled', 'cancelled', noteOrNull))
  const prompt: SessionPrompt | undefined =
    live !== undefined && live.sessionId !== null
      ? {
          sessionId: live.sessionId,
          mode: 'steer',
          text: `【取消】${task.taskId}：用户在收件箱取消了这个任务，请停止相关工作，不用再上报。`,
        }
      : undefined
  return { events, prompt }
}

function requeueTask(context: ActionContext): ActionEffect {
  const { projectId, at, task, live, noteOrNull } = context
  if (task === undefined) illegal('重新派发需要条目带有效的任务')
  if (!canTransition(task.status, 'ready')) illegal(`任务状态 ${task.status} 不能回到 ready`)
  const events: NewDomainEvent[] = []
  if (live !== undefined) events.push(releaseAssignment(projectId, at, live, 'requeued'))
  events.push(taskTransition(projectId, at, task.taskId, task.status, 'ready', 'requeued', noteOrNull))
  const prompt: SessionPrompt | undefined =
    live !== undefined && live.sessionId !== null
      ? {
          sessionId: live.sessionId,
          mode: 'steer',
          text: `【取消】${task.taskId}：用户在收件箱取消了这个任务，请停止相关工作，不用再上报。`,
        }
      : undefined
  return { events, prompt }
}

function acceptTask(context: ActionContext): ActionEffect {
  const { projectId, at, task, live } = context
  if (task === undefined || task.status !== 'suspect') illegal('接受复核结果要求任务是 suspect')
  const review = task.contract.reviewPolicy
  const final: TaskStatus = review === 'none' ? 'done' : 'in_review'
  const events: NewDomainEvent[] = [
    taskTransition(projectId, at, task.taskId, 'suspect', 'running', 'answered', null),
    taskTransition(projectId, at, task.taskId, 'running', 'reported', 'reported_done', null),
  ]
  if (final === 'done') {
    events.push(taskTransition(projectId, at, task.taskId, 'reported', 'done', 'accepted', null))
    if (live !== undefined) events.push(releaseAssignment(projectId, at, live, 'done'))
  } else {
    events.push(taskTransition(projectId, at, task.taskId, 'reported', 'in_review', 'review_requested', null))
  }
  return { events }
}

function reviseTask(context: ActionContext): ActionEffect {
  const { projectId, at, task, live, note, noteOrNull } = context
  if (task === undefined || task.status !== 'suspect') illegal('退回修改要求任务是 suspect')
  if (!canTransition('suspect', 'running')) illegal('任务状态不能回到 running')
  const events: NewDomainEvent[] = [
    taskTransition(projectId, at, task.taskId, 'suspect', 'running', 'needs_revision', noteOrNull),
  ]
  const prompt: SessionPrompt | undefined =
    live !== undefined && live.sessionId !== null
      ? {
          sessionId: live.sessionId,
          mode: 'queue',
          text: `【退回修改】${task.taskId}：${note === '' ? DEFAULT_REVISE_NOTE : note}`,
        }
      : undefined
  return { events, prompt }
}

/** 1.10.0：审批类 action 先把决定交给宿主；条目缺审批、会话或宿主不支持时按 illegal_state 拒绝。 */
async function submitApprovalDecision(
  ports: Ports,
  item: InboxItem,
  actionId: 'allow_once' | 'reject',
): Promise<void> {
  const decide = ports.sessions.decideApproval?.bind(ports.sessions)
  if (decide === undefined || item.approval === undefined || item.sessionId === undefined || item.sessionId === null) {
    illegal('这个条目不能在收件箱里审批')
  }
  const decided = await decide({ sessionId: item.sessionId, requestId: item.approval.requestId, decision: actionId })
  if (!decided) throw new InboxResolveError('approval_gone', `审批请求已不在挂起中：${item.approval.requestId}`)
}

async function appendAndPublish(
  ports: Ports,
  projectId: ProjectId,
  events: readonly NewDomainEvent[],
): Promise<void> {
  const written = await ports.events.append(events)
  for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
}

async function deliverPrompt(ports: Ports, prompt: SessionPrompt | undefined): Promise<void> {
  if (prompt === undefined) return
  try {
    await ports.sessions.prompt(prompt)
  } catch {
    // 条目已关闭；投递失败不回滚，也不改变结果。
  }
}

export function createInboxResolver(deps: InboxResolverDeps): InboxResolver {
  const { projectId, ports, store } = deps

  return {
    resolve: async (input) => {
      const snapshot = await store.snapshot()
      const item: InboxItem | undefined = snapshot.inbox.get(input.itemId)
      if (item === undefined) throw new InboxResolveError('unknown_item', `收件箱条目不存在：${input.itemId}`)
      if (item.resolvedAt !== null) throw new InboxResolveError('already_resolved', `收件箱条目已关闭：${input.itemId}`)

      const action = item.actions.find((candidate) => candidate.actionId === input.actionId)
      if (action === undefined) {
        throw new InboxResolveError('unknown_action', `条目 ${input.itemId} 没有操作 ${input.actionId}`)
      }

      const note = input.note?.trim() ?? ''
      if (input.actionId === 'answer' && note === '') {
        throw new InboxResolveError('note_required', '回复必须带正文')
      }

      if (input.actionId === 'allow_once' || input.actionId === 'reject') {
        await submitApprovalDecision(ports, item, input.actionId)
      }

      const now = ports.clock.now()
      const task = item.taskId === null ? undefined : snapshot.tasks.get(item.taskId)
      const live = task === undefined ? undefined : liveAssignment([...snapshot.assignments.values()], task.taskId)
      const plan = item.planId === null ? undefined : snapshot.plans.get(item.planId)
      const context: ActionContext = {
        projectId,
        at: now,
        task,
        live,
        plan,
        note,
        noteOrNull: note === '' ? null : note,
      }
      let effect: ActionEffect

      switch (input.actionId) {
        case 'approve':
          effect = approvePlan(context)
          break
        case 'answer':
          effect = answerTask(context)
          break
        case 'cancel':
          effect = cancelTask(context)
          break
        case 'requeue':
          effect = requeueTask(context)
          break
        case 'accept':
          effect = acceptTask(context)
          break
        case 'revise':
          effect = reviseTask(context)
          break
        default:
          effect = { events: [] }
          break
      }

      const events: NewDomainEvent[] = [resolvedEvent(projectId, now, item, input.actionId, note), ...effect.events]
      await appendAndPublish(ports, projectId, events)
      await deliverPrompt(ports, effect.prompt)
      return { ok: true }
    },
  }
}
