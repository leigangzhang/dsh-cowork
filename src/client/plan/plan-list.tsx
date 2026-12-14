/**
 * 列表视图（T-0027；T-0051 补筛选 / 列 / 行展开 / 排序；P7 对齐设计稿 PlanList.dc.html）：
 *
 * 筛选 chip 按 TASK_STATUS 归类（组头计数跟着筛选变）：
 * - 全部 / 运行中 / 待你审核 / 异常 / 排队 / 已完成 + 只看关键路径 + 搜索（任务/主题/路径）+ 分组切换。
 *
 * 七列：任务 / 状态 / 依赖 / 用时 / 预计 / 上下文 / 更新 / 行尾入口（会话 / 收件箱）。
 * 开工 / 完成 / token 收进行展开；同一时刻只展开一行，组头可折叠。
 * 排序只作用于组内：点表头的任务 / 状态 / 用时，再点反向；默认保持计划顺序。
 *
 * 协议/数据缺口（PlanViewData / TaskObservation 尚未提供，先诚实留空或保持已有文案）：
 * - 「上下文」列：TaskObservation 只有总 token 与预计 token，缺实时会话 contextTokens / contextWindow，暂显示「—」；
 * - 组头「主题名 / 续 N」：Feature 无 topicTitle 与轮换计数，仍显示 Feature 标题与「完成 X / Y」。
 * 窄屏（容器 ≤ 360px）只留任务、状态、用时 / 预计；操作入口悬停浮层显示。
 */
import {
  Fragment,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactElement,
  type SetStateAction,
} from 'react'
import { createPortal } from 'react-dom'
import {
  DEFAULT_RUN_PARAMS,
  TASK_STATUSES,
  type FeatureId,
  type InboxItem,
  type IsoTime,
  type Task,
  type TaskId,
  type TopicView,
} from '../../protocol/index.ts'
import { taskPredecessors, type TaskObservation } from '../../domains/plan/plan-observe.ts'
import { effectiveRunParams } from '../../domains/plan/run-params.ts'
import { openDocument } from './host-actions.ts'
import { Button } from '../ui/button.tsx'
import type { ChipTone } from '../ui/chip.tsx'
import {
  formatClock,
  formatMinutes,
  formatTokens,
  taskListDisplay,
  type PlanListFilterId,
  type PlanViewData,
  type TaskListDisplay,
} from './plan-view-data.ts'
import { ensurePlanListStyles } from './plan-list-styles.ts'

ensurePlanListStyles()

const FILTERS: ReadonlyArray<{ readonly id: PlanListFilterId; readonly label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '运行中' },
  { id: 'review', label: '待你审核' },
  { id: 'attention', label: '异常' },
  { id: 'waiting', label: '排队' },
  { id: 'done', label: '已完成' },
]
type TaskFilter = PlanListFilterId

function latestIso(first: IsoTime | null, second: IsoTime | null): IsoTime | null {
  if (first === null) return second
  if (second === null) return first
  return Date.parse(second) > Date.parse(first) ? second : first
}

type SortKey = 'taskId' | 'status' | 'active'
interface SortState {
  readonly key: SortKey
  /** 1 升序，-1 降序。 */
  readonly direction: 1 | -1
}

function compareNullableMinutes(
  left: number | null,
  right: number | null,
  direction: number,
): number {
  if (left === null) return right === null ? 0 : 1
  if (right === null) return -1
  return (left - right) * direction
}

function compareTaskIds(left: Task, right: Task, direction: number): number {
  return left.taskId.localeCompare(right.taskId, undefined, { numeric: true }) * direction
}

function compareTaskStatus(
  left: TaskObservation,
  right: TaskObservation,
  direction: number,
): number {
  return (TASK_STATUSES.indexOf(left.status) - TASK_STATUSES.indexOf(right.status)) * direction
}

function compareResolvedTasks(
  left: Task,
  right: Task,
  leftObservation: TaskObservation,
  rightObservation: TaskObservation,
  sort: SortState,
): number {
  if (sort.key === 'taskId') return compareTaskIds(left, right, sort.direction)
  if (sort.key === 'status') return compareTaskStatus(leftObservation, rightObservation, sort.direction)
  return compareNullableMinutes(leftObservation.activeMinutes, rightObservation.activeMinutes, sort.direction)
}

function compareTaskPair(
  left: Task,
  right: Task,
  observations: ReadonlyMap<TaskId, TaskObservation>,
  sort: SortState,
): number {
  const leftObservation = observations.get(left.taskId)
  const rightObservation = observations.get(right.taskId)
  if (leftObservation === undefined || rightObservation === undefined) return 0
  return compareResolvedTasks(left, right, leftObservation, rightObservation, sort)
}

/** 组内排序；null 表示保持计划顺序。activeMinutes 为 null 的行无论升降都排在最后。 */
function sortTasks(
  tasks: readonly Task[],
  observations: ReadonlyMap<TaskId, TaskObservation>,
  sort: SortState | null,
): readonly Task[] {
  if (sort === null) return tasks
  return [...tasks].sort((left, right) => compareTaskPair(left, right, observations, sort))
}

function relativeLongUpdateLabel(minutes: number): string {
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / (24 * 60))} 天前`
}

function relativeUpdateLabel(minutes: number): string {
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${Math.round(minutes)} 分钟前`
  return relativeLongUpdateLabel(minutes)
}

/** lastProgressAt → 「刚刚 / N 分钟前 / N 小时前 / N 天前」；没有写「—」。 */
function relativeUpdate(at: IsoTime | null, now: IsoTime): string {
  if (at === null) return '—'
  const minutes = (Date.parse(now) - Date.parse(at)) / 60_000
  if (!Number.isFinite(minutes)) return '—'
  return relativeUpdateLabel(minutes)
}

interface TaskGroup {
  readonly featureId: FeatureId
  readonly title: string
  readonly tasks: readonly Task[]
}

function tasksByFeatureOf(tasks: readonly Task[]): Map<FeatureId, Task[]> {
  const tasksByFeature = new Map<FeatureId, Task[]>()
  for (const task of tasks) {
    const group = tasksByFeature.get(task.featureId) ?? []
    group.push(task)
    tasksByFeature.set(task.featureId, group)
  }
  return tasksByFeature
}

/** 按 Feature 顺序分组；任务的 Feature 不在 features 里时按 featureId 补一组，不丢任务。 */
function groupTasks(data: PlanViewData): readonly TaskGroup[] {
  const tasksByFeature = tasksByFeatureOf(data.tasks)
  const groups: TaskGroup[] = []
  for (const feature of data.features) {
    const tasks = tasksByFeature.get(feature.featureId)
    if (tasks === undefined) continue
    tasksByFeature.delete(feature.featureId)
    groups.push({ featureId: feature.featureId, title: feature.title, tasks })
  }
  for (const [featureId, tasks] of tasksByFeature) {
    groups.push({ featureId, title: featureId, tasks })
  }
  return groups
}

function planFilterCounts(data: PlanViewData): Record<TaskFilter, number> {
  const counts: Record<TaskFilter, number> = {
    all: data.tasks.length,
    active: 0,
    review: 0,
    attention: 0,
    waiting: 0,
    done: 0,
  }
  for (const task of data.tasks) {
    const bucket = taskListDisplay(task.status, data.pendingInboxByTask.get(task.taskId) ?? null).filter
    if (bucket !== null) counts[bucket] += 1
  }
  return counts
}

const STATUS_DOT_CIRCLES: Readonly<Record<ChipTone, ReactElement>> = {
  ok: <circle cx="12" cy="12" r="10" fill="var(--cwk-success)" />,
  accent: <circle cx="12" cy="12" r="9" stroke="var(--cwk-accent)" strokeWidth="3" fill="none" />,
  model: <circle cx="12" cy="12" r="9" stroke="var(--cwk-model)" strokeWidth="3" fill="none" />,
  danger: <circle cx="12" cy="12" r="10" fill="var(--cwk-danger)" />,
  warn: <circle cx="12" cy="12" r="10" fill="var(--cwk-warn)" />,
  neutral: <circle cx="12" cy="12" r="9" stroke="var(--cwk-soft)" strokeWidth="2" strokeDasharray="3 3" fill="none" />,
}

function StatusDot({ tone }: { readonly tone: ChipTone }): ReactElement {
  return (
    <svg className="cwl-pl-status-ic" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
      {STATUS_DOT_CIRCLES[tone]}
    </svg>
  )
}

interface PlanListRowModel {
  readonly observations: ReadonlyMap<TaskId, TaskObservation>
  readonly predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>
  readonly successors: ReadonlyMap<TaskId, readonly TaskId[]>
  readonly criticalSet: ReadonlySet<TaskId>
  readonly pendingInboxByTask: PlanViewData['pendingInboxByTask']
  readonly pendingInboxCountByTask: PlanViewData['pendingInboxCountByTask']
  readonly topicByFeature: PlanViewData['topicByFeature']
  readonly now: IsoTime
  readonly utcOffset: number
  readonly expandedTaskId: TaskId | null
  readonly onToggleTask: (taskId: TaskId) => void
  readonly onToggleGroup: (featureId: FeatureId) => void
  readonly onFocusInbox?: (itemId: string) => void
}

interface TaskRowBase {
  readonly observation: TaskObservation
  readonly expanded: boolean
  readonly dependencyText: string
  readonly pendingInbox: InboxItem | null
  readonly display: TaskListDisplay
  readonly topic: TopicView | null
  readonly onCritical: boolean
  readonly succText: string
  readonly isWaiting: boolean
  readonly hasInboxAction: boolean
}

function taskDependencyText(
  predecessors: PlanListRowModel['predecessors'],
  taskId: TaskId,
): string {
  return (predecessors.get(taskId) ?? [])
    .map((predecessor) => predecessor.taskId)
    .join('、') || '—'
}

function taskSuccessorText(successors: PlanListRowModel['successors'], taskId: TaskId): string {
  return (successors.get(taskId) ?? []).join('、') || '—'
}

function taskIsWaiting(observation: TaskObservation): boolean {
  return observation.status === 'pending' || observation.status === 'ready'
}

function taskHasInboxAction(
  pendingInbox: InboxItem | null,
  model: PlanListRowModel,
): boolean {
  return pendingInbox !== null && model.onFocusInbox !== undefined
}

function taskRowBase(task: Task, model: PlanListRowModel): TaskRowBase | null {
  const observation = model.observations.get(task.taskId)
  if (observation === undefined) return null
  const pendingInbox = model.pendingInboxByTask.get(task.taskId) ?? null
  return {
    observation,
    expanded: model.expandedTaskId === task.taskId,
    dependencyText: taskDependencyText(model.predecessors, task.taskId),
    pendingInbox,
    display: taskListDisplay(observation.status, pendingInbox),
    topic: model.topicByFeature.get(task.featureId) ?? null,
    onCritical: model.criticalSet.has(task.taskId),
    succText: taskSuccessorText(model.successors, task.taskId),
    isWaiting: taskIsWaiting(observation),
    hasInboxAction: taskHasInboxAction(pendingInbox, model),
  }
}

interface TaskRowMeter {
  readonly overEstimate: boolean
  readonly showMeter: boolean
  readonly meterPct: number
  readonly meterTone: 'warn' | 'accent' | 'idle'
}

function overEstimateOf(observation: TaskObservation): boolean {
  return observation.activeMinutes !== null && observation.activeMinutes > observation.estimateMinutes
}

function showMeterOf(observation: TaskObservation): boolean {
  return observation.activeMinutes !== null
    && observation.status !== 'done'
    && observation.status !== 'cancelled'
}

function meterPctOf(observation: TaskObservation): number {
  if (observation.activeMinutes === null) return 0
  return Math.min(100, Math.round((observation.activeMinutes / observation.estimateMinutes) * 100))
}

function meterToneOf(overEstimate: boolean, isRunning: boolean): TaskRowMeter['meterTone'] {
  if (overEstimate) return 'warn'
  if (isRunning) return 'accent'
  return 'idle'
}

function taskRowMeter(observation: TaskObservation, isRunning: boolean): TaskRowMeter {
  const overEstimate = overEstimateOf(observation)
  return {
    overEstimate,
    showMeter: showMeterOf(observation),
    meterPct: meterPctOf(observation),
    meterTone: meterToneOf(overEstimate, isRunning),
  }
}

function contextStatusEligible(observation: TaskObservation, isWaiting: boolean): boolean {
  if (isWaiting) return false
  if (observation.status === 'done') return false
  if (observation.status === 'cancelled') return false
  return true
}

function contextValuesOf(topic: TopicView): { readonly tokens: number; readonly window: number } | null {
  if (topic.contextTokens === null || topic.contextWindow === null) return null
  if (topic.contextWindow <= 0) return null
  return { tokens: topic.contextTokens, window: topic.contextWindow }
}

function topicForTask(topic: TopicView | null, taskId: TaskId): TopicView | null {
  if (topic === null) return null
  if (topic.currentTaskId !== taskId) return null
  return topic
}

function taskContextPct(
  topic: TopicView | null,
  task: Task,
  observation: TaskObservation,
  isWaiting: boolean,
): number | null {
  const activeTopic = topicForTask(topic, task.taskId)
  if (activeTopic === null) return null
  if (!contextStatusEligible(observation, isWaiting)) return null
  const values = contextValuesOf(activeTopic)
  if (values === null) return null
  return Math.min(100, Math.round((values.tokens / values.window) * 100))
}

interface TaskRowUpdated {
  readonly lastUpdatedAt: IsoTime | null
  readonly updatedText: string
}

function lastUpdatedAtOf(
  observation: TaskObservation,
  pendingInbox: InboxItem | null,
): IsoTime | null {
  return latestIso(observation.lastProgressAt, pendingInbox?.createdAt ?? null)
}

function updatedTextOf(
  observation: TaskObservation,
  lastUpdatedAt: IsoTime | null,
  now: IsoTime,
  utcOffset: number,
): string {
  if (observation.status === 'done' && observation.finishedAt !== null) {
    return formatClock(observation.finishedAt, utcOffset)
  }
  return relativeUpdate(lastUpdatedAt, now)
}

function taskRowUpdated(
  observation: TaskObservation,
  pendingInbox: InboxItem | null,
  now: IsoTime,
  utcOffset: number,
): TaskRowUpdated {
  const lastUpdatedAt = lastUpdatedAtOf(observation, pendingInbox)
  return {
    lastUpdatedAt,
    updatedText: updatedTextOf(observation, lastUpdatedAt, now, utcOffset),
  }
}

interface TaskRowView extends TaskRowBase, TaskRowMeter, TaskRowUpdated {
  readonly isRunning: boolean
  readonly contextPct: number | null
}

function taskRowView(task: Task, model: PlanListRowModel): TaskRowView | null {
  const base = taskRowBase(task, model)
  if (base === null) return null
  const isRunning = base.display.running
  return {
    ...base,
    ...taskRowMeter(base.observation, isRunning),
    ...taskRowUpdated(base.observation, base.pendingInbox, model.now, model.utcOffset),
    isRunning,
    contextPct: taskContextPct(base.topic, task, base.observation, base.isWaiting),
  }
}

function renderTaskTimeCell(view: TaskRowView): ReactElement {
  return (
    <td className="cwl-pl-col-time">
      <span className="cwl-pl-time-cell">
        {view.showMeter ? (
          <span className="cwl-pl-meter" aria-hidden="true">
            <span
              className="cwl-pl-meter-fill"
              data-tone={view.meterTone}
              style={{ width: `${view.meterPct}%` }}
            />
          </span>
        ) : null}
        <span
          className="cwl-pl-sub cwl-pl-time-text"
          data-over={view.overEstimate ? 'true' : undefined}
          title={`${formatMinutes(view.observation.activeMinutes)} / ${formatMinutes(view.observation.estimateMinutes)}`}
        >
          <span
            className="cwl-pl-time"
            data-over={view.overEstimate ? 'true' : undefined}
            data-testid={`plan-list-time-${view.observation.taskId}`}
          >
            {formatMinutes(view.observation.activeMinutes)}
          </span>
          <span className="cwl-pl-time-sep"> / </span>
          <span className="cwl-pl-estimate" data-testid={`plan-list-estimate-${view.observation.taskId}`}>
            {formatMinutes(view.observation.estimateMinutes)}
          </span>
        </span>
      </span>
    </td>
  )
}

function renderTaskContextCell(view: TaskRowView): ReactElement {
  return (
    <td className="cwl-pl-col-context" data-testid={`plan-list-context-${view.observation.taskId}`}>
      {view.contextPct !== null ? (
        <>
          <span className="cwl-pl-meter" aria-hidden="true">
            <span
              className="cwl-pl-meter-fill"
              data-tone={view.isRunning ? 'accent' : 'idle'}
              style={{ width: `${view.contextPct}%` }}
            />
          </span>
          <span className="cwl-pl-sub">{view.contextPct}%</span>
        </>
      ) : (
        <span className="cwl-pl-sub">—</span>
      )}
    </td>
  )
}

function entryHoverClass(hasInboxAction: boolean): string {
  return hasInboxAction ? 'cwl-btn cwl-plan-open cwl-pl-hover-only' : 'cwl-btn cwl-plan-open'
}

function entryTextVisible(view: TaskRowView, hasInboxAction: boolean): boolean {
  const status = view.observation.status
  const sessionId = view.observation.sessionId
  return !hasInboxAction && sessionId !== null && status !== 'done' && status !== 'cancelled'
}

function optionalTitle(value: string | null): string | undefined {
  return value ?? undefined
}

function EntryInboxButton({
  taskId,
  pendingInbox,
  focusInbox,
  inboxCountByTask,
}: {
  readonly taskId: TaskId
  readonly pendingInbox: InboxItem | null
  readonly focusInbox?: (itemId: string) => void
  readonly inboxCountByTask: PlanViewData['pendingInboxCountByTask']
}): ReactElement | null {
  if (pendingInbox === null || focusInbox === undefined) return null
  return (
    <Button
      variant="ghost"
      className="cwl-btn cwl-plan-open cwl-plan-open-inbox"
      testId={`plan-open-inbox-${taskId}`}
      title={pendingInbox.title}
      onClick={(event) => {
        event.stopPropagation()
        focusInbox(pendingInbox.itemId)
      }}
    >
      收件箱
      <span className="cwl-pl-inbox-badge" data-testid={`plan-inbox-count-${taskId}`}>
        {inboxCountByTask.get(taskId) ?? 1}
      </span>
    </Button>
  )
}

function EntryDocumentButton({
  taskId,
  documentId,
  title,
  sessionId,
  hasInboxAction,
}: {
  readonly taskId: TaskId
  readonly documentId: string
  readonly title: string
  readonly sessionId: string | null
  readonly hasInboxAction: boolean
}): ReactElement {
  return (
    <Button
      variant="ghost"
      className={entryHoverClass(hasInboxAction)}
      testId={`plan-open-document-${taskId}`}
      title={optionalTitle(sessionId)}
      onClick={(event) => {
        event.stopPropagation()
        openDocument(documentId, title)
      }}
    >
      会话
    </Button>
  )
}

function EntryDocumentOrText({
  task,
  view,
}: {
  readonly task: Task
  readonly view: TaskRowView
}): ReactElement | null {
  if (task.documentId !== null) {
    return (
      <EntryDocumentButton
        taskId={task.taskId}
        documentId={task.documentId}
        title={task.title}
        sessionId={view.observation.sessionId}
        hasInboxAction={view.hasInboxAction}
      />
    )
  }
  if (entryTextVisible(view, view.hasInboxAction)) {
    return (
      <span className="cwl-pl-entry-text" title={optionalTitle(view.observation.sessionId)}>会话</span>
    )
  }
  return null
}

function renderTaskEntryCell(task: Task, view: TaskRowView, model: PlanListRowModel): ReactElement {
  return (
    <td className="cwl-pl-col-entry" data-testid={`plan-list-entry-${task.taskId}`}>
      <EntryInboxButton
        taskId={task.taskId}
        pendingInbox={view.pendingInbox}
        focusInbox={model.onFocusInbox}
        inboxCountByTask={model.pendingInboxCountByTask}
      />
      <EntryDocumentOrText task={task} view={view} />
    </td>
  )
}

function flagAttr(on: boolean): 'true' | undefined {
  return on ? 'true' : undefined
}

function detailControlsId(expanded: boolean, taskId: TaskId): string | undefined {
  return expanded ? `plan-list-detail-${taskId}` : undefined
}

function CriticalPathMarker({ on }: { readonly on: boolean }): ReactElement | null {
  return on ? <span className="cwl-pl-cp" aria-hidden="true" /> : null
}

function renderTaskMainRow(task: Task, view: TaskRowView, model: PlanListRowModel): ReactElement {
  return (
    <tr
      className="cwl-plan-row"
      data-testid={`plan-list-task-${task.taskId}`}
      data-expanded={flagAttr(view.expanded)}
      data-critical={flagAttr(view.onCritical)}
      data-running={flagAttr(view.isRunning)}
      data-waiting={flagAttr(view.isWaiting)}
      onClick={() => model.onToggleTask(task.taskId)}
    >
      <td className="cwl-pl-col-task">
        <Button
          variant="secondary"
          className="cwl-btn cwl-pl-task-btn"
          testId={`plan-list-expand-${task.taskId}`}
          ariaExpanded={view.expanded}
          ariaControls={detailControlsId(view.expanded, task.taskId)}
          onClick={(event) => {
            event.stopPropagation()
            model.onToggleTask(task.taskId)
          }}
        >
          <CriticalPathMarker on={view.onCritical} />
          <span className="cwl-pl-title" title={`${task.taskId} ${view.observation.title}`}>
            {task.taskId} {view.observation.title}
          </span>
        </Button>
      </td>
      <td className="cwl-pl-col-status" data-testid={`plan-list-status-${task.taskId}`}>
        <span className="cwl-pl-status" data-tone={view.display.tone}>
          <StatusDot tone={view.display.tone} />
          <span>{view.display.label}</span>
        </span>
      </td>
      <td
        className="cwl-pl-sub cwl-pl-col-deps"
        title={view.dependencyText}
        data-testid={`plan-list-deps-${task.taskId}`}
      >
        {view.dependencyText}
      </td>
      {renderTaskTimeCell(view)}
      {renderTaskContextCell(view)}
      <td
        className="cwl-pl-sub cwl-pl-col-updated"
        title={view.lastUpdatedAt ?? undefined}
        data-testid={`plan-list-updated-${task.taskId}`}
      >
        {view.updatedText}
      </td>
      {renderTaskEntryCell(task, view, model)}
    </tr>
  )
}

function renderTaskDetailRow(task: Task, view: TaskRowView, model: PlanListRowModel): ReactElement {
  const observation = view.observation
  return (
    <tr
      className="cwl-pl-detail-row"
      id={`plan-list-detail-${task.taskId}`}
      data-testid={`plan-list-detail-${task.taskId}`}
    >
      <td colSpan={7}>
        <div className="cwl-pl-detail">
          <dl className="cwl-pl-facts">
            <Fact label="会话" value={observation.sessionId ?? '—'} />
            <Fact label="开工" value={formatClock(observation.dispatchedAt, model.utcOffset)} />
            <Fact label="完成" value={formatClock(observation.finishedAt, model.utcOffset)} />
            <Fact label="活跃耗时" value={formatMinutes(observation.activeMinutes)} />
            <Fact
              label="token"
              value={`${formatTokens(observation.tokens)} / ${formatTokens(observation.estimateTokens)}`}
            />
            <Fact label="派发" value={`${observation.attempts} 次`} />
            <Fact label="后继" value={view.succText} />
          </dl>
        </div>
      </td>
    </tr>
  )
}

function renderTaskRow(task: Task, model: PlanListRowModel): ReactElement | null {
  const view = taskRowView(task, model)
  if (view === null) return null
  return (
    <Fragment key={task.taskId}>
      {renderTaskMainRow(task, view, model)}
      {view.expanded ? renderTaskDetailRow(task, view, model) : null}
    </Fragment>
  )
}

interface PlanListData {
  readonly observations: ReadonlyMap<TaskId, TaskObservation>
  readonly predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>
  readonly successors: ReadonlyMap<TaskId, readonly TaskId[]>
  readonly criticalSet: ReadonlySet<TaskId>
}

function predecessorsOfTask(
  predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>,
  taskId: TaskId,
): readonly { readonly taskId: TaskId }[] {
  return predecessors.get(taskId) ?? []
}

function buildSuccessors(
  tasks: readonly Task[],
  predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>,
): Map<TaskId, TaskId[]> {
  const map = new Map<TaskId, TaskId[]>()
  for (const task of tasks) {
    for (const pred of predecessorsOfTask(predecessors, task.taskId)) {
      const list = map.get(pred.taskId) ?? []
      list.push(task.taskId)
      map.set(pred.taskId, list)
    }
  }
  return map
}

function usePlanListData(data: PlanViewData): PlanListData {
  const observations = useMemo(
    () => new Map(data.observation.tasks.map((observation) => [observation.taskId, observation])),
    [data.observation.tasks],
  )
  const predecessors = useMemo(
    () => taskPredecessors({ features: data.features, tasks: data.tasks }),
    [data.features, data.tasks],
  )
  const successors = useMemo(() => buildSuccessors(data.tasks, predecessors), [data.tasks, predecessors])
  const criticalSet = useMemo(() => new Set(data.criticalPath), [data.criticalPath])
  return { observations, predecessors, successors, criticalSet }
}

interface PlanListState {
  readonly filter: TaskFilter
  readonly setFilter: Dispatch<SetStateAction<TaskFilter>>
  readonly criticalOnly: boolean
  readonly setCriticalOnly: Dispatch<SetStateAction<boolean>>
  readonly query: string
  readonly setQuery: Dispatch<SetStateAction<string>>
  readonly grouped: boolean
  readonly setGrouped: Dispatch<SetStateAction<boolean>>
  readonly sort: SortState | null
  readonly setSort: Dispatch<SetStateAction<SortState | null>>
  readonly expandedTaskId: TaskId | null
  readonly setExpandedTaskId: Dispatch<SetStateAction<TaskId | null>>
  readonly collapsed: ReadonlySet<FeatureId>
  readonly setCollapsed: Dispatch<SetStateAction<ReadonlySet<FeatureId>>>
}

function usePlanListState(focusTaskId: string | null, focusNonce: number): PlanListState {
  const [filter, setFilter] = useState<TaskFilter>('all')
  const [criticalOnly, setCriticalOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [grouped, setGrouped] = useState(true)
  const [sort, setSort] = useState<SortState | null>(null)
  const [expandedTaskId, setExpandedTaskId] = useState<TaskId | null>(null)
  const [collapsed, setCollapsed] = useState<ReadonlySet<FeatureId>>(new Set())

  useEffect(() => {
    if (focusNonce > 0 && focusTaskId !== null) {
      setFilter('all')
      setCriticalOnly(false)
      setQuery('')
      setExpandedTaskId(focusTaskId)
    }
  }, [focusTaskId, focusNonce])

  return {
    filter,
    setFilter,
    criticalOnly,
    setCriticalOnly,
    query,
    setQuery,
    grouped,
    setGrouped,
    sort,
    setSort,
    expandedTaskId,
    setExpandedTaskId,
    collapsed,
    setCollapsed,
  }
}

export interface PlanListProps {
  readonly data: PlanViewData
  readonly focusTaskId?: string | null
  readonly focusNonce?: number
  readonly onFocusInbox?: (itemId: string) => void
  readonly headerSlot?: HTMLElement | null
}

interface TaskMatchInput {
  readonly filter: TaskFilter
  readonly criticalOnly: boolean
  readonly needle: string
  readonly criticalSet: ReadonlySet<TaskId>
  readonly observations: ReadonlyMap<TaskId, TaskObservation>
  readonly data: PlanViewData
}

function inboxForTask(data: PlanViewData, taskId: TaskId): InboxItem | null {
  return data.pendingInboxByTask.get(taskId) ?? null
}

function filterMatches(task: Task, filter: TaskFilter, data: PlanViewData): boolean {
  if (filter === 'all') return true
  return taskListDisplay(task.status, inboxForTask(data, task.taskId)).filter === filter
}

function criticalMatches(task: Task, criticalOnly: boolean, criticalSet: ReadonlySet<TaskId>): boolean {
  return !criticalOnly || criticalSet.has(task.taskId)
}

function observationTitleOf(observation: TaskObservation | undefined, task: Task): string {
  return observation?.title ?? task.title
}

function observationTopicIdOf(observation: TaskObservation | undefined): string {
  return observation?.topicId ?? ''
}

function featureTopicTitleOf(data: PlanViewData, featureId: FeatureId): string {
  const topic = data.topicByFeature.get(featureId)
  return topic?.title ?? ''
}

function taskHaystack(
  task: Task,
  groupTitle: string,
  data: PlanViewData,
  observations: ReadonlyMap<TaskId, TaskObservation>,
): string {
  const obs = observations.get(task.taskId)
  return [
    task.taskId,
    observationTitleOf(obs, task),
    groupTitle,
    featureTopicTitleOf(data, task.featureId),
    observationTopicIdOf(obs),
    ...task.contract.inScope,
  ]
    .join('\n')
    .toLowerCase()
}

function taskMatches(task: Task, groupTitle: string, input: TaskMatchInput): boolean {
  if (!filterMatches(task, input.filter, input.data)) return false
  if (!criticalMatches(task, input.criticalOnly, input.criticalSet)) return false
  if (input.needle.length === 0) return true
  return taskHaystack(task, groupTitle, input.data, input.observations).includes(input.needle)
}

interface PlanGroupInput {
  readonly data: PlanViewData
  readonly grouped: boolean
  readonly match: TaskMatchInput
  readonly observations: ReadonlyMap<TaskId, TaskObservation>
  readonly sort: SortState | null
}

function featureTitlesOf(data: PlanViewData): Map<FeatureId, string> {
  return new Map(data.features.map((feature) => [feature.featureId, feature.title]))
}

function taskGroupTitle(task: Task, featureTitles: ReadonlyMap<FeatureId, string>): string {
  return featureTitles.get(task.featureId) ?? task.featureId
}

function ungroupedTaskGroups(input: PlanGroupInput, empty: boolean): readonly TaskGroup[] {
  if (empty) return []
  const featureTitles = featureTitlesOf(input.data)
  const tasks = sortTasks(
    input.data.tasks.filter((task) => taskMatches(task, taskGroupTitle(task, featureTitles), input.match)),
    input.observations,
    input.sort,
  )
  return [{ featureId: '__all__', title: '全部任务', tasks }]
}

function filteredTaskGroups(input: PlanGroupInput): readonly TaskGroup[] {
  const rawGroups = groupTasks(input.data)
    .map((group) => ({
      ...group,
      tasks: sortTasks(
        group.tasks.filter((task) => taskMatches(task, group.title, input.match)),
        input.observations,
        input.sort,
      ),
    }))
    .filter((group) => group.tasks.length > 0)
  if (input.grouped) return rawGroups
  return ungroupedTaskGroups(input, rawGroups.length === 0)
}

function nextSortState(previous: SortState | null, key: SortKey): SortState {
  if (previous?.key !== key) return { key, direction: 1 }
  return { key, direction: previous.direction === 1 ? -1 : 1 }
}

function sortMarkOf(sort: SortState | null, key: SortKey): string {
  if (sort?.key !== key) return ''
  return sort.direction === 1 ? ' ↑' : ' ↓'
}

function sortAttrsOf(sort: SortState | null, key: SortKey): Readonly<Record<string, string | undefined>> {
  if (sort?.key !== key) return { 'data-sort': undefined }
  return { 'data-sort': sort.direction === 1 ? 'asc' : 'desc' }
}

function nextExpandedTask(previous: TaskId | null, taskId: TaskId): TaskId | null {
  return previous === taskId ? null : taskId
}

function toggledFeatureSet(
  previous: ReadonlySet<FeatureId>,
  featureId: FeatureId,
): ReadonlySet<FeatureId> {
  const next = new Set(previous)
  if (next.has(featureId)) next.delete(featureId)
  else next.add(featureId)
  return next
}

function PlanListTools({
  query,
  grouped,
  onQueryChange,
  onToggleGrouped,
}: {
  readonly query: string
  readonly grouped: boolean
  readonly onQueryChange: (value: string) => void
  readonly onToggleGrouped: () => void
}): ReactElement {
  return (
    <div className="cwl-pl-tools">
      <label className="cwl-pl-search">
        <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="11" cy="11" r="6" />
          <path d="M16 16l4 4" />
        </svg>
        <input
          type="search"
          className="cwl-pl-search-input"
          aria-label="搜索任务"
          placeholder="搜索任务、主题、路径"
          value={query}
          data-testid="plan-list-search"
          onChange={(event) => onQueryChange(event.target.value)}
        />
      </label>
      <Button
        variant="secondary"
        className="cwl-btn cwl-pl-filter cwl-pl-group-mode"
        testId="plan-list-group-mode"
        ariaPressed={!grouped}
        onClick={onToggleGrouped}
      >
        {grouped ? '按 Feature 分组 ▾' : '不分组 ▾'}
      </Button>
    </div>
  )
}

function PlanListFilterButtons({
  filterCounts,
  filter,
  onChooseFilter,
}: {
  readonly filterCounts: Record<TaskFilter, number>
  readonly filter: TaskFilter
  readonly onChooseFilter: (next: TaskFilter) => void
}): ReactElement {
  return (
    <>
      {FILTERS.map((entry) => (
        <Button
          key={entry.id}
          variant="secondary"
          className="cwl-btn cwl-pl-filter"
          testId={`plan-list-filter-${entry.id}`}
          ariaPressed={filter === entry.id}
          onClick={() => onChooseFilter(entry.id)}
        >
          <span>
            {entry.label}{' '}
            <span className="cwl-pl-filter-count" data-testid={`plan-list-count-${entry.id}`}>
              {filterCounts[entry.id]}
            </span>
          </span>
        </Button>
      ))}
    </>
  )
}

function PlanListCriticalFilter({
  criticalPathLength,
  criticalOnly,
  onToggleCritical,
}: {
  readonly criticalPathLength: number
  readonly criticalOnly: boolean
  readonly onToggleCritical: () => void
}): ReactElement | null {
  if (criticalPathLength === 0) return null
  return (
    <Button
      variant="secondary"
      className="cwl-btn cwl-pl-filter cwl-pl-filter-cp"
      testId="plan-list-filter-critical"
      ariaPressed={criticalOnly}
      onClick={onToggleCritical}
    >
      <span className="cwl-pl-cp" aria-hidden="true" />
      <span>只看关键路径</span>
    </Button>
  )
}

function PlanListHeaderSlot({
  headerSlot,
  tools,
}: {
  readonly headerSlot: HTMLElement | null
  readonly tools: ReactElement
}): ReactElement | null {
  if (headerSlot === null) return null
  return createPortal(tools, headerSlot)
}

function PlanListFilters({
  data,
  filterCounts,
  filter,
  onChooseFilter,
  criticalOnly,
  onToggleCritical,
  headerSlot,
  tools,
}: {
  readonly data: PlanViewData
  readonly filterCounts: Record<TaskFilter, number>
  readonly filter: TaskFilter
  readonly onChooseFilter: (next: TaskFilter) => void
  readonly criticalOnly: boolean
  readonly onToggleCritical: () => void
  readonly headerSlot: HTMLElement | null
  readonly tools: ReactElement
}): ReactElement {
  return (
    <div className="cwl-pl-filters" data-testid="plan-list-filters" role="group" aria-label="任务状态筛选">
      <PlanListFilterButtons filterCounts={filterCounts} filter={filter} onChooseFilter={onChooseFilter} />
      <PlanListCriticalFilter
        criticalPathLength={data.criticalPath.length}
        criticalOnly={criticalOnly}
        onToggleCritical={onToggleCritical}
      />
      {headerSlot === null ? tools : null}
    </div>
  )
}

function isDoneTask(
  taskId: TaskId,
  observations: ReadonlyMap<TaskId, TaskObservation>,
): boolean {
  return observations.get(taskId)?.status === 'done'
}

function groupDoneCount(
  group: TaskGroup,
  observations: ReadonlyMap<TaskId, TaskObservation>,
): number {
  return group.tasks.filter((task) => isDoneTask(task.taskId, observations)).length
}

function groupCollapsedOf(
  group: TaskGroup,
  grouped: boolean,
  collapsed: ReadonlySet<FeatureId>,
): boolean {
  return grouped && collapsed.has(group.featureId)
}

function groupTopicOf(data: PlanViewData, group: TaskGroup, grouped: boolean): TopicView | null {
  if (!grouped) return null
  return data.topicByFeature.get(group.featureId) ?? null
}

function resumeSuffixOf(topic: TopicView): string {
  return topic.resumeCount > 0 ? `续 ${topic.resumeCount} ` : ''
}

function groupTopicSuffix(topic: TopicView | null): string {
  if (topic === null) return ' '
  return ` · 主题「${topic.title}」${resumeSuffixOf(topic)}`
}

function groupLabelOf(
  group: TaskGroup,
  groupCollapsed: boolean,
  topic: TopicView | null,
  done: number,
): string {
  const marker = groupCollapsed ? '▸' : '▾'
  return `${marker} ${group.title}${groupTopicSuffix(topic)}· ${done}/${group.tasks.length} 完成`
}

function groupRowsId(groupCollapsed: boolean, featureId: FeatureId): string | undefined {
  return groupCollapsed ? undefined : `plan-list-rows-${featureId}`
}

function PlanGroupSection({
  group,
  grouped,
  collapsed,
  data,
  observations,
  rowModel,
}: {
  readonly group: TaskGroup
  readonly grouped: boolean
  readonly collapsed: ReadonlySet<FeatureId>
  readonly data: PlanViewData
  readonly observations: ReadonlyMap<TaskId, TaskObservation>
  readonly rowModel: PlanListRowModel
}): ReactElement {
  const groupCollapsed = groupCollapsedOf(group, grouped, collapsed)
  const done = groupDoneCount(group, observations)
  const topic = groupTopicOf(data, group, grouped)
  const groupLabel = groupLabelOf(group, groupCollapsed, topic, done)
  return (
    <tbody
      className="cwl-plan-group"
      data-testid={grouped ? `plan-list-group-${group.featureId}` : 'plan-list-flat'}
    >
      {grouped ? (
        <tr className="cwl-pl-group-row">
          <td colSpan={7}>
            <Button
              variant="secondary"
              className="cwl-btn cwl-pl-group-toggle"
              testId={`plan-list-group-toggle-${group.featureId}`}
              ariaExpanded={!groupCollapsed}
              ariaControls={groupRowsId(groupCollapsed, group.featureId)}
              onClick={() => rowModel.onToggleGroup(group.featureId)}
            >
              <span className="cwl-pl-group-label">{groupLabel}</span>
            </Button>
          </td>
        </tr>
      ) : null}
      {groupCollapsed ? null : group.tasks.map((task) => renderTaskRow(task, rowModel))}
    </tbody>
  )
}

interface PlanListContentProps {
  readonly groups: readonly TaskGroup[]
  readonly grouped: boolean
  readonly collapsed: ReadonlySet<FeatureId>
  readonly data: PlanViewData
  readonly observations: ReadonlyMap<TaskId, TaskObservation>
  readonly rowModel: PlanListRowModel
  readonly sort: SortState | null
  readonly onToggleSort: (key: SortKey) => void
}

function PlanListTable({
  groups,
  grouped,
  collapsed,
  data,
  observations,
  rowModel,
  sort,
  onToggleSort,
}: PlanListContentProps): ReactElement {
  return (
    <div className="cwl-pl-scroll" data-testid="plan-list-scroll">
      <table className="cwl-pl-table">
        <thead>
          <tr data-testid="plan-list-head">
            <th className="cwl-pl-col-task">
              <Button
                variant="secondary"
                className="cwl-btn cwl-pl-sort"
                testId="plan-list-sort-taskId"
                data={sortAttrsOf(sort, 'taskId')}
                onClick={() => onToggleSort('taskId')}
              >
                任务<span className="cwl-pl-sort-mark">{sortMarkOf(sort, 'taskId')}</span>
              </Button>
            </th>
            <th className="cwl-pl-col-status">
              <Button
                variant="secondary"
                className="cwl-btn cwl-pl-sort"
                testId="plan-list-sort-status"
                data={sortAttrsOf(sort, 'status')}
                onClick={() => onToggleSort('status')}
              >
                状态<span className="cwl-pl-sort-mark">{sortMarkOf(sort, 'status')}</span>
              </Button>
            </th>
            <th className="cwl-pl-col-deps">依赖</th>
            <th className="cwl-pl-col-time">
              <Button
                variant="secondary"
                className="cwl-btn cwl-pl-sort"
                testId="plan-list-sort-active"
                data={sortAttrsOf(sort, 'active')}
                onClick={() => onToggleSort('active')}
              >
                用时 / 预计<span className="cwl-pl-sort-mark">{sortMarkOf(sort, 'active')}</span>
              </Button>
            </th>
            <th className="cwl-pl-col-context">上下文</th>
            <th className="cwl-pl-col-updated">更新</th>
            <th className="cwl-pl-col-entry" aria-label="操作" />
          </tr>
        </thead>
        {groups.map((group) => (
          <PlanGroupSection
            key={group.featureId}
            group={group}
            grouped={grouped}
            collapsed={collapsed}
            data={data}
            observations={observations}
            rowModel={rowModel}
          />
        ))}
      </table>
    </div>
  )
}

function PlanListBody({
  groups,
  grouped,
  collapsed,
  data,
  observations,
  rowModel,
  sort,
  onToggleSort,
}: PlanListContentProps): ReactElement {
  if (groups.length === 0) {
    return (
      <p className="cwl-plan-empty" data-testid="plan-list-filter-empty">
        没有符合条件的任务。
      </p>
    )
  }
  return (
    <PlanListTable
      groups={groups}
      grouped={grouped}
      collapsed={collapsed}
      data={data}
      observations={observations}
      rowModel={rowModel}
      sort={sort}
      onToggleSort={onToggleSort}
    />
  )
}

function PlanListLegend(): ReactElement {
  return (
    <div className="cwl-pl-legend" data-testid="plan-list-legend">
      <span className="cwl-pl-legend-item">
        <span className="cwl-pl-cp" aria-hidden="true" />
        <span>关键路径</span>
      </span>
      <span>超出预计时用时变琥珀色</span>
    </div>
  )
}

export function PlanList({
  data,
  focusTaskId = null,
  focusNonce = 0,
  onFocusInbox,
  headerSlot = null,
}: PlanListProps): ReactElement {
  const utcOffset = effectiveRunParams(DEFAULT_RUN_PARAMS, data.plan).params.utcOffsetMinutes
  const { observations, predecessors, successors, criticalSet } = usePlanListData(data)
  const {
    filter,
    setFilter,
    criticalOnly,
    setCriticalOnly,
    query,
    setQuery,
    grouped,
    setGrouped,
    sort,
    setSort,
    expandedTaskId,
    setExpandedTaskId,
    collapsed,
    setCollapsed,
  } = usePlanListState(focusTaskId, focusNonce)

  if (data.tasks.length === 0) {
    return (
      <p className="cwl-plan-empty" data-testid="plan-list-empty">
        这个计划还没有任务。
      </p>
    )
  }

  const filterCounts = planFilterCounts(data)
  const needle = query.trim().toLowerCase()
  const match: TaskMatchInput = { filter, criticalOnly, needle, criticalSet, observations, data }
  const groups = filteredTaskGroups({ data, grouped, match, observations, sort })

  const chooseFilter = (next: TaskFilter): void => {
    setFilter(next)
    setExpandedTaskId(null)
  }

  const toggleSort = (key: SortKey): void => {
    setSort((previous) => nextSortState(previous, key))
  }

  const toggleTask = (taskId: TaskId): void => {
    setExpandedTaskId((previous) => nextExpandedTask(previous, taskId))
  }

  const toggleGroup = (featureId: FeatureId): void => {
    setCollapsed((previous) => toggledFeatureSet(previous, featureId))
  }

  const onQueryChange = (value: string): void => {
    setQuery(value)
    setExpandedTaskId(null)
  }

  const onToggleCritical = (): void => {
    setCriticalOnly((on) => !on)
    setExpandedTaskId(null)
  }

  const onToggleGrouped = (): void => {
    setGrouped((prev) => !prev)
  }

  const rowModel: PlanListRowModel = {
    observations,
    predecessors,
    successors,
    criticalSet,
    pendingInboxByTask: data.pendingInboxByTask,
    pendingInboxCountByTask: data.pendingInboxCountByTask,
    topicByFeature: data.topicByFeature,
    now: data.now,
    utcOffset,
    expandedTaskId,
    onToggleTask: toggleTask,
    onToggleGroup: toggleGroup,
    onFocusInbox,
  }

  const tools = (
    <PlanListTools
      query={query}
      grouped={grouped}
      onQueryChange={onQueryChange}
      onToggleGrouped={onToggleGrouped}
    />
  )

  return (
    <div className="cwl-plan-list" data-testid="plan-list">
      <PlanListHeaderSlot headerSlot={headerSlot} tools={tools} />
      <PlanListFilters
        data={data}
        filterCounts={filterCounts}
        filter={filter}
        onChooseFilter={chooseFilter}
        criticalOnly={criticalOnly}
        onToggleCritical={onToggleCritical}
        headerSlot={headerSlot}
        tools={tools}
      />
      <PlanListBody
        groups={groups}
        grouped={grouped}
        collapsed={collapsed}
        data={data}
        observations={observations}
        rowModel={rowModel}
        sort={sort}
        onToggleSort={toggleSort}
      />
      <PlanListLegend />
    </div>
  )
}

function Fact({ label, value }: { readonly label: string; readonly value: string }): ReactElement {
  return (
    <div className="cwl-pl-fact">
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  )
}
