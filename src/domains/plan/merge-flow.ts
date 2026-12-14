/**
 * 合并流程（P7）：把合并许可接进 done → merge_ready → done。规则以 tests/domains/plan/merge-flow.test.mjs（模块 merge-flow）为准。
 * lab 里合并锁与 git 由 MergeHost 端口模拟（MemoryMergeHost）；真实合并迁回 dsh-cowork 时换宿主适配器。
 *
 * 前提：评审通过后任务停在 merge_ready（orchestrator 的 deferMerge = true，见 orchestrator.ts 文件头）。
 * 主题（或 lab 的模拟）带着 head、改动路径、门禁结果调 merge(request)。request 同 merge-permit 的 MergeRequest。
 *
 * createMergeFlow(deps).merge(request) → MergeOutcome。事件 projectId = deps.projectId，at = clock.now()，一次 append，
 * 写入后逐条推送；task = 快照里的 request.task.taskId（不用 request.task 的旧副本判断状态）。
 * 1. 任务不存在或不是 merge_ready → 抛 IllegalTransitionError(当前状态或 'missing', 'done')，不写事件。
 * 2. decision = mergePermit({ ...request, task: 快照里的任务 })。
 * 3. fix → task.status_changed merge_ready → blocked（blocker，note `合并前要处理：<reasons 用「、」连接>`）；
 *    返回 { status: 'fix', reasons }。
 * 4. escalate → inbox.item_added { item: { itemId: newInboxItemId(), kind: target = user ? 'merge-high-risk' : 'conflict',
 *    priority: target = user ? 'normal' : 'high', title: `合并待定：<taskId> <task.title>`,
 *    body: `原因：<reasons 用「、」连接>`，有 crossTopic 时再接一行 `交叉：<paths 用「、」连接>；建议 <sequence 排序 / integration 集成任务>`，
 *    planId: task.planId, taskId, msgId: null, actions: [{ actionId: 'open', label: '查看', primary: true }],
 *    createdAt: now, resolvedAt: null } }（actor 'plugin'）；任务留在 merge_ready。返回 { status: 'escalated', target, reasons, inboxItemId }。
 * 5. merge：mergeHost.acquire(taskId) 为 false → 返回 { status: 'locked' }，不写事件。
 *    拿到锁后 mergeHost.merge({ taskId, head })（head 一定非空，许可已查过），无论结果都 release：
 *    - ok → task.status_changed merge_ready → done（merged，note `合并 <commit>`），再对该任务未释放的 assignment
 *      写 assignment.released { reason: 'done' }（没有就不写）；返回 { status: 'merged', commit }。
 *    - 冲突 → task.status_changed merge_ready → blocked（blocker，note `合并冲突：<conflicts 用「、」连接>`）；
 *      返回 { status: 'conflict', conflicts }。
 *    - refused（仓库状态不满足前提，不是任务的问题）→ 不写事件，任务留在 merge_ready；返回 { status: 'refused', reason }。
 *    事件 actor 'plugin'。
 */
import type { Assignment, InboxItem, InboxItemId, IsoTime, NewDomainEvent, ProjectId, RepoPath, Task, TaskId } from '../../protocol/index.js'
import type { MergeHost, Ports } from './ports.js'
import { IllegalTransitionError } from './errors.js'
import { mergePermit, type MergeBlockReason, type MergeDecision, type MergeRequest } from './merge-permit.js'
import type { PlanStore } from './plan-store.js'

export interface MergeFlowDeps {
  readonly projectId: ProjectId
  readonly ports: Pick<Ports, 'clock' | 'events' | 'publisher'>
  readonly store: PlanStore
  readonly mergeHost: MergeHost
  readonly newInboxItemId: () => InboxItemId
}

export type MergeOutcome =
  | { readonly status: 'merged'; readonly commit: string }
  | { readonly status: 'locked' }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'conflict'; readonly conflicts: readonly RepoPath[] }
  | { readonly status: 'fix'; readonly reasons: readonly MergeBlockReason[] }
  | {
      readonly status: 'escalated'
      readonly target: 'master' | 'user'
      readonly reasons: readonly MergeBlockReason[]
      readonly inboxItemId: InboxItemId
    }

export interface MergeFlow {
  merge(request: MergeRequest): Promise<MergeOutcome>
}

function escalationItem(
  decision: Extract<MergeDecision, { readonly kind: 'escalate' }>,
  task: Task,
  itemId: InboxItemId,
  now: IsoTime,
): InboxItem {
  const lines = [`原因：${decision.reasons.join('、')}`]
  if (decision.crossTopic !== null) {
    const suggestion = decision.crossTopic.suggestion === 'sequence' ? '排序' : '集成任务'
    lines.push(`交叉：${decision.crossTopic.paths.join('、')}；建议 ${suggestion}`)
  }
  return {
    itemId,
    kind: decision.target === 'user' ? 'merge-high-risk' : 'conflict',
    priority: decision.target === 'user' ? 'normal' : 'high',
    title: `合并待定：${task.taskId} ${task.title}`,
    body: lines.join('\n'),
    planId: task.planId,
    taskId: task.taskId,
    msgId: null,
    actions: [{ actionId: 'open', label: '查看', primary: true }],
    createdAt: now,
    resolvedAt: null,
  }
}

function mergedEvents(
  projectId: ProjectId,
  taskId: TaskId,
  assignments: readonly Assignment[],
  now: IsoTime,
  commit: string,
): NewDomainEvent[] {
  const events: NewDomainEvent[] = [{
    at: now,
    projectId,
    type: 'task.status_changed',
    actor: 'plugin',
    payload: { taskId, from: 'merge_ready', to: 'done', cause: 'merged', note: `合并 ${commit}` },
  }]
  const live = assignments.find(
    (assignment) => assignment.taskId === taskId && assignment.state !== 'released',
  )
  if (live !== undefined) {
    events.push({
      at: now,
      projectId,
      type: 'assignment.released',
      actor: 'plugin',
      payload: { assignmentId: live.assignmentId, reason: 'done' },
    })
  }
  return events
}

export function createMergeFlow(deps: MergeFlowDeps): MergeFlow {
  const { projectId, ports, store, mergeHost } = deps

  const append = async (events: readonly NewDomainEvent[]): Promise<void> => {
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  const blocked = (taskId: TaskId, note: string): NewDomainEvent => ({
    at: ports.clock.now(),
    projectId,
    type: 'task.status_changed',
    actor: 'plugin',
    payload: { taskId, from: 'merge_ready', to: 'blocked', cause: 'blocker', note },
  })

  return {
    async merge(request) {
      const snapshot = await store.snapshot()
      const taskId = request.task.taskId
      const task = snapshot.tasks.get(taskId)
      if (task === undefined) throw new IllegalTransitionError('missing', 'done')
      if (task.status !== 'merge_ready') throw new IllegalTransitionError(task.status, 'done')

      const decision = mergePermit({ ...request, task })
      if (decision.kind === 'fix') {
        await append([blocked(taskId, `合并前要处理：${decision.reasons.join('、')}`)])
        return { status: 'fix', reasons: decision.reasons }
      }
      if (decision.kind === 'escalate') {
        const now = ports.clock.now()
        const itemId = deps.newInboxItemId()
        const item = escalationItem(decision, task, itemId, now)
        await append([{ at: now, projectId, type: 'inbox.item_added', actor: 'plugin', payload: { item } }])
        return { status: 'escalated', target: decision.target, reasons: decision.reasons, inboxItemId: itemId }
      }

      if (!(await mergeHost.acquire(taskId))) return { status: 'locked' }
      let result
      try {
        result = await mergeHost.merge({ taskId, head: request.head ?? '' })
      } finally {
        await mergeHost.release(taskId)
      }
      if (!result.ok && 'refused' in result) return { status: 'refused', reason: result.refused }
      if (!result.ok) {
        await append([blocked(taskId, `合并冲突：${result.conflicts.join('、')}`)])
        return { status: 'conflict', conflicts: result.conflicts }
      }
      await append(mergedEvents(projectId, taskId, [...snapshot.assignments.values()], ports.clock.now(), result.commit))
      return { status: 'merged', commit: result.commit }
    },
  }
}
