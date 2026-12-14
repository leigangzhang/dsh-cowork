/**
 * 派发轮：把调度器和路由器接起来，算出一轮要写的事件和要执行的投递。纯函数，只做决定；
 * 建会话、投递、写 assignment.dispatched 由调用方（编排器）经端口执行。
 *
 * 规则（tests/domains/plan/dispatch-round.test.mjs 的表格用例是规则的可执行版本，以用例为准）：
 *
 * 1. 先跑 scheduleRound（now、params、plans、features、tasks、assignments 原样传入）。
 * 2. 每个 promotion 追加 task.status_changed { from: 'pending', to: 'ready', cause: 'deps_met', note: null }，
 *    按 promotions 顺序，排在所有其他事件之前。
 * 3. 按 reservations 顺序逐个路由：routeTask({ task, feature, topics, runtime, candidates: candidates[taskId] ?? [],
 *    params: { rotation, safetyMarginTokens } })。
 *    - wait：记入 waiting { taskId, topicId, reason }，不写事件、不消耗 assignmentId。
 *    - reuse / create / rotate：assignmentId = newAssignmentId()，依次追加
 *      a. assignment.reserved，assignment = {
 *           assignmentId, taskId, topicId: create 为 null、否则取路由结果的 topicId, sessionId: null,
 *           documentId: task.documentId, state: 'reserved', lockedPaths: reservation.lockedPaths,
 *           reservedAt: now, dispatchedAt: null, startedAt: null,
 *           leaseUntil: now + params.deadlines.dispatchToStartMinutes 分钟（ISO，毫秒精度，同 Date#toISOString）,
 *           deadlines: { ...params.deadlines, startToDoneMinutes: taskEstimateMinutes(estimate) × 2（P8：规划器给了 minutes 就用它） },
 *           lastProgressAt: null, stalls: 0, resets: 0, tokensAtStart: null, tokensAtEnd: null, releasedAt: null }
 *      b. task.status_changed { from: 'ready', to: 'reserved', cause: 'scheduled', note: null }
 *      并记入 dispatches { assignmentId, taskId, featureId, route }。
 * 4. 同一轮内占用：一个主题被 reuse 或 rotate 之后，本轮后续路由把它当作正在运行（runtime.running = true；
 *    runtime 里没有该主题时补一条：running true、pendingReview false、上下文 null、inFlightPaths 空）。
 * 5. 所有事件 projectId = input.projectId，actor = 'plugin'，at = now。
 * 6. 输出：events 按上面的顺序；dispatches、waiting 按 reservations 顺序；skipped 原样取调度器的。
 */
import {
  type Assignment,
  type AssignmentId,
  type Feature,
  type IsoTime,
  type NewDomainEvent,
  type Plan,
  type ProjectId,
  type RunParams,
  type Task,
  type TaskId,
  type TopicId,
  type TopicProfile,
  type TopicRuntime,
} from '../../protocol/index.js'
import type { RouteCandidateScore, RouteDecision } from './router.js'
import { routeTask } from './router.js'
import { taskEstimateMinutes } from './plan-observe.js'
import { scheduleRound, type SchedulerDecision } from './scheduler.js'

export interface DispatchRoundInput {
  readonly projectId: ProjectId
  readonly now: IsoTime
  readonly params: Pick<RunParams, 'maxActiveTopics' | 'blackoutWindows' | 'utcOffsetMinutes' | 'deadlines' | 'rotation'> & {
    readonly safetyMarginTokens: number
  }
  readonly plans: readonly Plan[]
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly assignments: readonly Assignment[]
  readonly topics: readonly TopicProfile[]
  readonly runtime: readonly TopicRuntime[]
  /** 现有结构化匹配器对每个任务给出的分数；没有的任务按空列表。 */
  readonly candidates: Readonly<Record<TaskId, readonly RouteCandidateScore[]>>
  readonly newAssignmentId: () => AssignmentId
}

export interface PlannedDispatch {
  readonly assignmentId: AssignmentId
  readonly taskId: TaskId
  readonly featureId: Feature['featureId']
  readonly route: Exclude<RouteDecision, { readonly kind: 'wait' }>
}

export interface DispatchRound {
  readonly events: readonly NewDomainEvent[]
  readonly dispatches: readonly PlannedDispatch[]
  readonly waiting: readonly { readonly taskId: TaskId; readonly topicId: TopicId; readonly reason: 'busy' | 'pending_review' | 'path_conflict' }[]
  readonly skipped: SchedulerDecision['skipped']
}

export function planDispatchRound(input: DispatchRoundInput): DispatchRound {
  const decision = scheduleRound({
    now: input.now,
    params: {
      maxActiveTopics: input.params.maxActiveTopics,
      blackoutWindows: input.params.blackoutWindows,
      utcOffsetMinutes: input.params.utcOffsetMinutes,
    },
    plans: input.plans,
    features: input.features,
    tasks: input.tasks,
    assignments: input.assignments,
  })

  const taskById = new Map(input.tasks.map((task) => [task.taskId, task]))
  const featureById = new Map(input.features.map((feature) => [feature.featureId, feature]))
  const events: NewDomainEvent[] = []
  const dispatches: PlannedDispatch[] = []
  const waiting: { taskId: TaskId; topicId: TopicId; reason: 'busy' | 'pending_review' | 'path_conflict' }[] = []

  // 本轮内的运行态副本：reuse / rotate 之后同一主题对后续任务算忙，但不改输入。
  const runtime = input.runtime.map((entry) => ({ ...entry }))
  const markBusy = (topicId: TopicId): void => {
    const index = runtime.findIndex((entry) => entry.topicId === topicId)
    const current = runtime[index]
    if (current === undefined) {
      runtime.push({
        topicId,
        running: true,
        pendingReview: false,
        contextTokens: null,
        contextWindow: null,
        inFlightPaths: [],
      })
    } else {
      runtime[index] = { ...current, running: true }
    }
  }

  for (const taskId of decision.promotions) {
    events.push({
      at: input.now,
      projectId: input.projectId,
      type: 'task.status_changed',
      actor: 'plugin',
      payload: { taskId, from: 'pending', to: 'ready', cause: 'deps_met', note: null },
    })
  }

  for (const reservation of decision.reservations) {
    const task = taskById.get(reservation.taskId)
    const feature = featureById.get(reservation.featureId)
    if (task === undefined || feature === undefined) {
      throw new Error(`调度结果引用了不存在的任务或 Feature：${reservation.taskId}`)
    }

    const route = routeTask({
      task,
      feature,
      topics: input.topics,
      runtime,
      candidates: input.candidates[task.taskId] ?? [],
      params: {
        rotation: input.params.rotation,
        safetyMarginTokens: input.params.safetyMarginTokens,
      },
    })

    if (route.kind === 'wait') {
      waiting.push({ taskId: task.taskId, topicId: route.topicId, reason: route.reason })
      continue
    }

    const assignmentId = input.newAssignmentId()
    const leaseUntil = new Date(
      Date.parse(input.now) + input.params.deadlines.dispatchToStartMinutes * 60_000,
    ).toISOString()
    const assignment: Assignment = {
      assignmentId,
      taskId: task.taskId,
      topicId: route.kind === 'create' ? null : route.topicId,
      sessionId: null,
      documentId: task.documentId,
      state: 'reserved',
      lockedPaths: reservation.lockedPaths,
      reservedAt: input.now,
      dispatchedAt: null,
      startedAt: null,
      leaseUntil,
      deadlines: {
        ...input.params.deadlines,
        startToDoneMinutes: taskEstimateMinutes(task.contract.estimate) * 2,
      },
      lastProgressAt: null,
      stalls: 0,
      resets: 0,
      tokensAtStart: null,
      tokensAtEnd: null,
      releasedAt: null,
    }

    events.push({
      at: input.now,
      projectId: input.projectId,
      type: 'assignment.reserved',
      actor: 'plugin',
      payload: { assignment },
    })
    events.push({
      at: input.now,
      projectId: input.projectId,
      type: 'task.status_changed',
      actor: 'plugin',
      payload: { taskId: task.taskId, from: 'ready', to: 'reserved', cause: 'scheduled', note: null },
    })
    dispatches.push({ assignmentId, taskId: task.taskId, featureId: reservation.featureId, route })

    if (route.kind === 'reuse' || route.kind === 'rotate') markBusy(route.topicId)
  }

  return { events, dispatches, waiting, skipped: decision.skipped }
}
