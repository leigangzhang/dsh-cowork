/**
 * 编排器：把派发轮、上报处理、评审结果接到端口上。规则以 tests/domains/plan/orchestrator.test.mjs 为准。
 * 所有事件 projectId = deps.projectId，at = clock.now()；actor：派发与评审为 'plugin'，上报沿用 handleTaskReport 的 'topic'。
 * 每次 append 后把写入的每条事件经 publisher.publish(projectId, { type: 'event', event }) 推送。
 *
 * runRound()：
 * 1. snapshot = store.snapshot()。对 status 为 active 的计划里、status 为 pending 或 ready、且所属 Feature 未绑定主题（topicId 为 null）
 *    的任务，按快照顺序调用 topics.score(task, feature) 得到 candidates；其他任务不打分。
 * 2. round = planDispatchRound({ projectId, now, params, 快照里的 plans / features / tasks / assignments（按快照顺序），
 *    topics: topics.list(), runtime: topics.runtime(), candidates, newAssignmentId })。events 非空时一次 append。
 * 3. 按 dispatches 顺序逐个投递，text = renderDispatchText({ masterSessionId, plan, feature, task, previousHandoff: null })：
 *    - create：topicId = topics.create(route.profile)；sessionId = sessions.createTopicSession({ topicId, title: profile.title, seed: text })；
 *      topics.bindSession(topicId, sessionId)；事件：feature.topic_bound { featureId, topicId }、
 *      assignment.dispatched { assignmentId, topicId, sessionId, route: 'create' }、task.status_changed reserved → dispatched（delivered）。
 *    - rotate：sessionId = sessions.createTopicSession({ topicId, title: 该主题现有 title, seed: text })；topics.bindSession；
 *      事件：assignment.dispatched（route 'rotate'）、reserved → dispatched（delivered）。
 *    - reuse：sessions.prompt({ sessionId: route.sessionId, text, mode: 'queue' })；事件：assignment.dispatched（route 'reuse'）、
 *      reserved → dispatched（delivered）。
 *    - 任何一步抛错：事件 assignment.released { reason: 'dispatch_failed' }、task.status_changed reserved → ready
 *      （cause dispatch_failed，note = 错误的 message）；继续下一个投递。
 *    P3：assignment.dispatched 的 sessionTokens = 投递成功后 sessions.listSessions() 里该 sessionId 那一行的 totalTokens
 *    （没有该行为 null）；用例在 tests/domains/plan/plan-observe.test.mjs。
 *    每个投递的事件一次 append。
 * 4. 计划收尾（tests/domains/plan/plan-completion.test.mjs）：本轮投递完成后，对每个 status 为 active 的计划（按快照顺序，重新取快照），
 *    若它至少有一个任务、且全部任务都是 done 或 cancelled，则 store.setPlanStatus(planId, 'done', 'all_tasks_done')。
 *    全部 cancelled（没有 done）时不改，留给 master 决定。
 * 5. 返回 { dispatched: [{ taskId, assignmentId, topicId, sessionId, route: route.kind }], failed: [{ taskId, assignmentId, error }],
 *    waiting, skipped }（waiting、skipped 取派发轮的）。
 *
 * taskReport(caller, report)：
 *    snapshot；handleTaskReport({ task: 快照里的任务或 null, assignments: 该任务的全部 assignment, sessionTokens: sessions.listSessions()
 *    里 caller.sessionId 那一行的 totalTokens（没有该行为 null）, newMsgId, newInboxItemId, … })；TaskReportError 原样抛出、不写事件。
 *    事件一次 append；wakeMaster 为 true 时 sessions.wakeMaster(`【任务上报】<taskId> <kind>：<body>`)。返回 outcome.result。
 *
 * recordReview(taskId, verdict, note)（P1 简化：评审通过即视为已合并）：
 *    任务不存在或不是 in_review → 抛 IllegalTransitionError(当前状态或 'missing', 目标状态)，不写事件。
 *    两种结论都先写 review.recorded（taskId、verdict、note、指派的 topicId、topics.list() 里该主题的 title、sessionId），同一次 append。
 *    pass：in_review → merge_ready（review_pass）、merge_ready → done（merged）、assignment.released { reason: 'done' }（该任务未释放的那条）。
 *      P7：deps.deferMerge 为 true 时只写 in_review → merge_ready（review_pass），任务留在 merge_ready 等 merge-flow.ts 合并，
 *      assignment 不释放（合并成功时由合并流程释放）。
 *    needs_revision：in_review → running（needs_revision，note）；再 sessions.prompt({ sessionId: 该 assignment 的 sessionId,
 *      text: `【评审退回】<taskId>：<note>`, mode: 'queue' })。
 */
import type {
  AssignmentId,
  CoworkTaskReportParams,
  CoworkTaskReportResult,
  Feature,
  InboxItemId,
  IsoTime,
  MessageId,
  NewDomainEvent,
  ProjectId,
  SessionId,
  Task,
  TaskId,
  TaskStatus,
  TopicId,
  TopicProfile,
} from '../../protocol/index.js'
import type { Ports, TopicDirectory } from './ports.js'
import { renderDispatchText } from './contract-text.js'
import {
  planDispatchRound,
  type DispatchRound,
  type DispatchRoundInput,
  type PlannedDispatch,
} from './dispatch-round.js'
import { IllegalTransitionError } from './errors.js'
import type { Projection } from './plan-projection.js'
import type { PlanStore } from './plan-store.js'
import type { RouteCandidateScore } from './router.js'
import { handleTaskReport } from './task-report.js'

export interface OrchestratorDeps {
  readonly projectId: ProjectId
  readonly ports: Ports
  readonly store: PlanStore
  readonly topics: TopicDirectory
  /** master 会话 id，写在投递正文首行。 */
  readonly masterSessionId: string
  readonly params: DispatchRoundInput['params']
  readonly newAssignmentId: () => AssignmentId
  readonly newMsgId: () => MessageId
  readonly newInboxItemId: () => InboxItemId
  /** P7：评审通过后停在 merge_ready，交给合并流程（merge-flow.ts）。缺省 false（P1 简化：通过即合并）。 */
  readonly deferMerge?: boolean
}

export interface RoundReport {
  readonly dispatched: readonly {
    readonly taskId: TaskId
    readonly assignmentId: AssignmentId
    readonly topicId: TopicId
    readonly sessionId: SessionId
    readonly route: 'reuse' | 'create' | 'rotate'
  }[]
  readonly failed: readonly { readonly taskId: TaskId; readonly assignmentId: AssignmentId; readonly error: string }[]
  readonly waiting: DispatchRound['waiting']
  readonly skipped: DispatchRound['skipped']
}

interface DeliveryContext {
  readonly featureId: Feature['featureId']
  readonly text: string
  readonly now: IsoTime
  readonly topicList: readonly TopicProfile[]
}

interface DispatchDelivery {
  readonly topicId: TopicId
  readonly sessionId: SessionId
  /** 投递过程中已经确定、尚未写盘的事件（create 时有 feature.topic_bound）。 */
  readonly events: NewDomainEvent[]
}

type DispatchOutcome =
  | {
      readonly ok: true
      readonly taskId: TaskId
      readonly assignmentId: AssignmentId
      readonly topicId: TopicId
      readonly sessionId: SessionId
      readonly route: PlannedDispatch['route']['kind']
    }
  | {
      readonly ok: false
      readonly taskId: TaskId
      readonly assignmentId: AssignmentId
      readonly error: string
    }

export interface Orchestrator {
  runRound(): Promise<RoundReport>
  taskReport(caller: { readonly topicId: TopicId; readonly sessionId: SessionId }, report: CoworkTaskReportParams): Promise<CoworkTaskReportResult>
  recordReview(taskId: TaskId, verdict: 'pass' | 'needs_revision', note: string): Promise<void>
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  const { projectId, ports, store, topics, masterSessionId, params } = deps

  /** 一次 append；写入后把每条事件逐条推给面板。空批不调用 append。 */
  const appendAndPublish = async (events: readonly NewDomainEvent[]): Promise<void> => {
    if (events.length === 0) return
    const written = await ports.events.append(events)
    for (const event of written) ports.publisher.publish(projectId, { type: 'event', event })
  }

  const statusChanged = (
    at: string,
    taskId: TaskId,
    from: TaskStatus,
    to: TaskStatus,
    cause: 'delivered' | 'dispatch_failed' | 'review_pass' | 'merged' | 'needs_revision',
    note: string | null = null,
  ): NewDomainEvent => ({
    at,
    projectId,
    type: 'task.status_changed',
    actor: 'plugin',
    payload: { taskId, from, to, cause, note },
  })

  // 只给 active 计划里待调度、且所属 Feature 未绑定主题的任务打分，按快照顺序逐个调用。
  const collectCandidates = async (
    snapshot: Projection,
    tasks: readonly Task[],
  ): Promise<Record<TaskId, readonly RouteCandidateScore[]>> => {
    const activePlanIds = new Set(
      [...snapshot.plans.values()].filter((plan) => plan.status === 'active').map((plan) => plan.planId),
    )
    const candidates: Record<TaskId, readonly RouteCandidateScore[]> = {}
    for (const task of tasks) {
      if (task.status !== 'pending' && task.status !== 'ready') continue
      if (!activePlanIds.has(task.planId)) continue
      const feature = snapshot.features.get(task.featureId)
      if (feature === undefined || feature.topicId !== null) continue
      candidates[task.taskId] = await topics.score(task, feature)
    }
    return candidates
  }

  const createDelivery = async (
    route: Extract<PlannedDispatch['route'], { readonly kind: 'create' }>,
    context: DeliveryContext,
  ): Promise<DispatchDelivery> => {
    const topicId = await topics.create(route.profile)
    const sessionId = await ports.sessions.createTopicSession({
      topicId,
      title: route.profile.title,
      seed: context.text,
    })
    await topics.bindSession(topicId, sessionId)
    return {
      topicId,
      sessionId,
      events: [{
        at: context.now,
        projectId,
        type: 'feature.topic_bound',
        actor: 'plugin',
        payload: { featureId: context.featureId, topicId },
      }],
    }
  }

  const rotateDelivery = async (
    route: Extract<PlannedDispatch['route'], { readonly kind: 'rotate' }>,
    context: DeliveryContext,
  ): Promise<DispatchDelivery> => {
    const topicId = route.topicId
    const existing = context.topicList.find((topic) => topic.topicId === topicId)
    if (existing === undefined) throw new Error(`主题不存在：${topicId}`)
    const sessionId = await ports.sessions.createTopicSession({ topicId, title: existing.title, seed: context.text })
    await topics.bindSession(topicId, sessionId)
    return { topicId, sessionId, events: [] }
  }

  const reuseDelivery = async (
    route: Extract<PlannedDispatch['route'], { readonly kind: 'reuse' }>,
    context: DeliveryContext,
  ): Promise<DispatchDelivery> => {
    const { topicId, sessionId } = route
    await ports.sessions.prompt({ sessionId, text: context.text, mode: 'queue' })
    return { topicId, sessionId, events: [] }
  }

  const deliver = async (
    dispatch: PlannedDispatch,
    context: DeliveryContext,
  ): Promise<DispatchDelivery> => {
    if (dispatch.route.kind === 'create') return createDelivery(dispatch.route, context)
    if (dispatch.route.kind === 'rotate') return rotateDelivery(dispatch.route, context)
    return reuseDelivery(dispatch.route, context)
  }

  const dispatchOne = async (
    dispatch: PlannedDispatch,
    snapshot: Projection,
    now: IsoTime,
    topicList: readonly TopicProfile[],
  ): Promise<DispatchOutcome> => {
    const { taskId, assignmentId, featureId } = dispatch
    try {
      const task = snapshot.tasks.get(taskId)
      const feature = snapshot.features.get(featureId)
      if (task === undefined) throw new Error(`任务不存在：${taskId}`)
      if (feature === undefined) throw new Error(`Feature 不存在：${featureId}`)
      const plan = snapshot.plans.get(task.planId)
      if (plan === undefined) throw new Error(`计划不存在：${task.planId}`)
      const text = renderDispatchText({ masterSessionId, plan, feature, task, previousHandoff: null })

      const delivery = await deliver(dispatch, { featureId: feature.featureId, text, now, topicList })

      // 投递成功后记会话的累计用量，作为按任务记账的起点。
      const observed = (await ports.sessions.listSessions()).find((item) => item.sessionId === delivery.sessionId)
      delivery.events.push({
        at: now,
        projectId,
        type: 'assignment.dispatched',
        actor: 'plugin',
        payload: {
          assignmentId,
          topicId: delivery.topicId,
          sessionId: delivery.sessionId,
          route: dispatch.route.kind,
          sessionTokens: observed?.totalTokens ?? null,
        },
      })
      delivery.events.push(statusChanged(now, taskId, 'reserved', 'dispatched', 'delivered'))
      await appendAndPublish(delivery.events)
      return {
        ok: true,
        taskId,
        assignmentId,
        topicId: delivery.topicId,
        sessionId: delivery.sessionId,
        route: dispatch.route.kind,
      }
    } catch (error) {
      // 失败只回滚这一条：释放指派、退回 ready；后面的投递继续。
      const message = errorMessage(error)
      await appendAndPublish([
        {
          at: now,
          projectId,
          type: 'assignment.released',
          actor: 'plugin',
          payload: { assignmentId, reason: 'dispatch_failed' },
        },
        statusChanged(now, taskId, 'reserved', 'ready', 'dispatch_failed', message),
      ])
      return { ok: false, taskId, assignmentId, error: message }
    }
  }

  // 计划收尾：重新取快照，全部任务都已结束（且至少一个 done）的 active 计划置为 done。
  // 全部 cancelled 说明没人正常完成，留给 master 决定。
  const completeFinishedPlans = async (): Promise<void> => {
    const after = await store.snapshot()
    for (const plan of after.plans.values()) {
      if (plan.status !== 'active') continue
      const planTasks = [...after.tasks.values()].filter((task) => task.planId === plan.planId)
      if (planTasks.length === 0) continue
      if (!planTasks.every((task) => task.status === 'done' || task.status === 'cancelled')) continue
      if (!planTasks.some((task) => task.status === 'done')) continue
      await store.setPlanStatus(plan.planId, 'done', 'all_tasks_done')
    }
  }

  const runRound = async (): Promise<RoundReport> => {
    const snapshot = await store.snapshot()
    const plans = [...snapshot.plans.values()]
    const features = [...snapshot.features.values()]
    const tasks = [...snapshot.tasks.values()]
    const assignments = [...snapshot.assignments.values()]
    const now = ports.clock.now()

    const candidates = await collectCandidates(snapshot, tasks)

    const topicList = await topics.list()
    const round = planDispatchRound({
      projectId,
      now,
      params,
      plans,
      features,
      tasks,
      assignments,
      topics: topicList,
      runtime: await topics.runtime(),
      candidates,
      newAssignmentId: deps.newAssignmentId,
    })
    await appendAndPublish(round.events)

    const dispatched: RoundReport['dispatched'][number][] = []
    const failed: RoundReport['failed'][number][] = []

    for (const dispatch of round.dispatches) {
      const outcome = await dispatchOne(dispatch, snapshot, now, topicList)
      if (outcome.ok) {
        dispatched.push({
          taskId: outcome.taskId,
          assignmentId: outcome.assignmentId,
          topicId: outcome.topicId,
          sessionId: outcome.sessionId,
          route: outcome.route,
        })
      } else {
        failed.push({ taskId: outcome.taskId, assignmentId: outcome.assignmentId, error: outcome.error })
      }
    }

    await completeFinishedPlans()

    return { dispatched, failed, waiting: round.waiting, skipped: round.skipped }
  }

  const taskReport = async (
    caller: { readonly topicId: TopicId; readonly sessionId: SessionId },
    report: CoworkTaskReportParams,
  ): Promise<CoworkTaskReportResult> => {
    const snapshot = await store.snapshot()
    const task = snapshot.tasks.get(report.taskId) ?? null
    const assignments = [...snapshot.assignments.values()].filter((assignment) => assignment.taskId === report.taskId)
    const session = (await ports.sessions.listSessions()).find((row) => row.sessionId === caller.sessionId)
    // TaskReportError 在写事件前抛出，原样传给主题会话。
    const outcome = handleTaskReport({
      projectId,
      now: ports.clock.now(),
      report,
      caller,
      task,
      assignments,
      sessionTokens: session?.totalTokens ?? null,
      newMsgId: deps.newMsgId,
      newInboxItemId: deps.newInboxItemId,
    })
    await appendAndPublish(outcome.events)
    if (outcome.wakeMaster) {
      await ports.sessions.wakeMaster(`【任务上报】${report.taskId} ${report.kind}：${report.body}`)
    }
    return outcome.result
  }

  const recordReview = async (
    taskId: TaskId,
    verdict: 'pass' | 'needs_revision',
    note: string,
  ): Promise<void> => {
    const snapshot = await store.snapshot()
    const task = snapshot.tasks.get(taskId)
    const target: TaskStatus = verdict === 'pass' ? 'merge_ready' : 'running'
    if (task === undefined) throw new IllegalTransitionError('missing', target)
    if (task.status !== 'in_review') throw new IllegalTransitionError(task.status, target)

    const assignment = [...snapshot.assignments.values()].find(
      (candidate) => candidate.taskId === taskId && candidate.state !== 'released',
    )
    if (assignment === undefined) throw new Error(`任务 ${taskId} 没有未释放的指派`)
    const sessionId = assignment.sessionId
    if (verdict === 'needs_revision' && sessionId === null) {
      throw new Error(`任务 ${taskId} 的指派没有会话，无法退回`)
    }

    const now = ports.clock.now()
    const topicName = (await topics.list()).find((topic) => topic.topicId === assignment.topicId)?.title ?? null
    const events: NewDomainEvent[] = [{
      at: now,
      projectId,
      type: 'review.recorded',
      actor: 'plugin',
      payload: { taskId, verdict, note, topicId: assignment.topicId, topicName, sessionId },
    }]
    if (verdict === 'pass') {
      // P1 简化：评审通过即视为已合并，两次状态转换一次写完；P7 deferMerge 时停在 merge_ready。
      events.push(statusChanged(now, taskId, 'in_review', 'merge_ready', 'review_pass'))
      if (deps.deferMerge !== true) {
        events.push(statusChanged(now, taskId, 'merge_ready', 'done', 'merged'))
        events.push({
          at: now,
          projectId,
          type: 'assignment.released',
          actor: 'plugin',
          payload: { assignmentId: assignment.assignmentId, reason: 'done' },
        })
      }
    } else {
      events.push(statusChanged(now, taskId, 'in_review', 'running', 'needs_revision', note))
    }
    await appendAndPublish(events)

    if (verdict === 'needs_revision' && sessionId !== null) {
      await ports.sessions.prompt({ sessionId, text: `【评审退回】${taskId}：${note}`, mode: 'queue' })
    }
  }

  return { runRound, taskReport, recordReview }
}
