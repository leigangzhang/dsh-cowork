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

/** 组内排序；null 表示保持计划顺序。activeMinutes 为 null 的行无论升降都排在最后。 */
function sortTasks(
  tasks: readonly Task[],
  observations: ReadonlyMap<TaskId, TaskObservation>,
  sort: SortState | null,
): readonly Task[] {
  if (sort === null) return tasks
  return [...tasks].sort((left, right) => {
    const leftObservation = observations.get(left.taskId)
    const rightObservation = observations.get(right.taskId)
    if (leftObservation === undefined || rightObservation === undefined) return 0
    if (sort.key === 'taskId') {
      return left.taskId.localeCompare(right.taskId, undefined, { numeric: true }) * sort.direction
    }
    if (sort.key === 'status') {
      return (
        TASK_STATUSES.indexOf(leftObservation.status) - TASK_STATUSES.indexOf(rightObservation.status)
      ) * sort.direction
    }
    const leftMinutes = leftObservation.activeMinutes
    const rightMinutes = rightObservation.activeMinutes
    if (leftMinutes === null && rightMinutes === null) return 0
    if (leftMinutes === null) return 1
    if (rightMinutes === null) return -1
    return (leftMinutes - rightMinutes) * sort.direction
  })
}

/** lastProgressAt → 「刚刚 / N 分钟前 / N 小时前 / N 天前」；没有写「—」。 */
function relativeUpdate(at: IsoTime | null, now: IsoTime): string {
  if (at === null) return '—'
  const minutes = (Date.parse(now) - Date.parse(at)) / 60_000
  if (!Number.isFinite(minutes)) return '—'
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${Math.round(minutes)} 分钟前`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / (24 * 60))} 天前`
}

interface TaskGroup {
  readonly featureId: FeatureId
  readonly title: string
  readonly tasks: readonly Task[]
}

/** 按 Feature 顺序分组；任务的 Feature 不在 features 里时按 featureId 补一组，不丢任务。 */
function groupTasks(data: PlanViewData): readonly TaskGroup[] {
  const tasksByFeature = new Map<FeatureId, Task[]>()
  for (const task of data.tasks) {
    const tasks = tasksByFeature.get(task.featureId) ?? []
    tasks.push(task)
    tasksByFeature.set(task.featureId, tasks)
  }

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

function StatusDot({ tone }: { readonly tone: ChipTone }): ReactElement {
  if (tone === 'ok') {
    return (
      <svg className="cwl-pl-status-ic" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="var(--cwk-success)" />
      </svg>
    )
  }
  if (tone === 'accent') {
    return (
      <svg className="cwl-pl-status-ic" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="var(--cwk-accent)" strokeWidth="3" fill="none" />
      </svg>
    )
  }
  if (tone === 'model') {
    return (
      <svg className="cwl-pl-status-ic" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="var(--cwk-model)" strokeWidth="3" fill="none" />
      </svg>
    )
  }
  if (tone === 'danger') {
    return (
      <svg className="cwl-pl-status-ic" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="var(--cwk-danger)" />
      </svg>
    )
  }
  if (tone === 'warn') {
    return (
      <svg className="cwl-pl-status-ic" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="var(--cwk-warn)" />
      </svg>
    )
  }
  return (
    <svg className="cwl-pl-status-ic" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="var(--cwk-soft)" strokeWidth="2" strokeDasharray="3 3" fill="none" />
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

function taskRowBase(task: Task, model: PlanListRowModel): TaskRowBase | null {
  const observation = model.observations.get(task.taskId)
  if (observation === undefined) return null
  const pendingInbox = model.pendingInboxByTask.get(task.taskId) ?? null
  return {
    observation,
    expanded: model.expandedTaskId === task.taskId,
    dependencyText: (model.predecessors.get(task.taskId) ?? [])
      .map((predecessor) => predecessor.taskId)
      .join('、') || '—',
    pendingInbox,
    display: taskListDisplay(observation.status, pendingInbox),
    topic: model.topicByFeature.get(task.featureId) ?? null,
    onCritical: model.criticalSet.has(task.taskId),
    succText: (model.successors.get(task.taskId) ?? []).join('、') || '—',
    isWaiting: observation.status === 'pending' || observation.status === 'ready',
    hasInboxAction: pendingInbox !== null && model.onFocusInbox !== undefined,
  }
}

interface TaskRowMeter {
  readonly overEstimate: boolean
  readonly showMeter: boolean
  readonly meterPct: number
  readonly meterTone: 'warn' | 'accent' | 'idle'
}

function taskRowMeter(observation: TaskObservation, isRunning: boolean): TaskRowMeter {
  const estimateMinutes = observation.estimateMinutes
  const overEstimate = observation.activeMinutes !== null
    && observation.activeMinutes > estimateMinutes
  const showMeter = observation.activeMinutes !== null
    && observation.status !== 'done'
    && observation.status !== 'cancelled'
  const meterPct = observation.activeMinutes === null
    ? 0
    : Math.min(100, Math.round((observation.activeMinutes / estimateMinutes) * 100))
  const meterTone = overEstimate ? 'warn' : isRunning ? 'accent' : 'idle'
  return { overEstimate, showMeter, meterPct, meterTone }
}

function taskContextPct(
  topic: TopicView | null,
  task: Task,
  observation: TaskObservation,
  isWaiting: boolean,
): number | null {
  if (topic === null) return null
  if (topic.currentTaskId !== task.taskId) return null
  if (observation.status === 'done' || observation.status === 'cancelled' || isWaiting) return null
  if (topic.contextTokens === null || topic.contextWindow === null || topic.contextWindow <= 0) return null
  return Math.min(100, Math.round((topic.contextTokens / topic.contextWindow) * 100))
}

interface TaskRowUpdated {
  readonly lastUpdatedAt: IsoTime | null
  readonly updatedText: string
}

function taskRowUpdated(
  observation: TaskObservation,
  pendingInbox: InboxItem | null,
  now: IsoTime,
  utcOffset: number,
): TaskRowUpdated {
  const lastUpdatedAt = latestIso(observation.lastProgressAt, pendingInbox?.createdAt ?? null)
  const updatedText = observation.status === 'done' && observation.finishedAt !== null
    ? formatClock(observation.finishedAt, utcOffset)
    : relativeUpdate(lastUpdatedAt, now)
  return { lastUpdatedAt, updatedText }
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

function renderTaskEntryCell(task: Task, view: TaskRowView, model: PlanListRowModel): ReactElement {
  const pendingInbox = view.pendingInbox
  const focusInbox = model.onFocusInbox
  const documentId = task.documentId
  const sessionId = view.observation.sessionId
  return (
    <td className="cwl-pl-col-entry" data-testid={`plan-list-entry-${task.taskId}`}>
      {pendingInbox !== null && focusInbox !== undefined ? (
        <Button
          variant="ghost"
          className="cwl-btn cwl-plan-open cwl-plan-open-inbox"
          testId={`plan-open-inbox-${task.taskId}`}
          title={pendingInbox.title}
          onClick={(event) => {
            event.stopPropagation()
            focusInbox(pendingInbox.itemId)
          }}
        >
          收件箱
          <span className="cwl-pl-inbox-badge" data-testid={`plan-inbox-count-${task.taskId}`}>
            {model.pendingInboxCountByTask.get(task.taskId) ?? 1}
          </span>
        </Button>
      ) : null}
      {documentId !== null ? (
        <Button
          variant="ghost"
          className={view.hasInboxAction ? 'cwl-btn cwl-plan-open cwl-pl-hover-only' : 'cwl-btn cwl-plan-open'}
          testId={`plan-open-document-${task.taskId}`}
          title={sessionId ?? undefined}
          onClick={(event) => {
            event.stopPropagation()
            openDocument(documentId, task.title)
          }}
        >
          会话
        </Button>
      ) : !view.hasInboxAction && sessionId !== null && view.observation.status !== 'done' && view.observation.status !== 'cancelled' ? (
        <span className="cwl-pl-entry-text" title={sessionId}>会话</span>
      ) : null}
    </td>
  )
}

function renderTaskMainRow(task: Task, view: TaskRowView, model: PlanListRowModel): ReactElement {
  return (
    <tr
      className="cwl-plan-row"
      data-testid={`plan-list-task-${task.taskId}`}
      data-expanded={view.expanded ? 'true' : undefined}
      data-critical={view.onCritical ? 'true' : undefined}
      data-running={view.isRunning ? 'true' : undefined}
      data-waiting={view.isWaiting ? 'true' : undefined}
      onClick={() => model.onToggleTask(task.taskId)}
    >
      <td className="cwl-pl-col-task">
        <Button
          variant="secondary"
          className="cwl-btn cwl-pl-task-btn"
          testId={`plan-list-expand-${task.taskId}`}
          ariaExpanded={view.expanded}
          ariaControls={view.expanded ? `plan-list-detail-${task.taskId}` : undefined}
          onClick={(event) => {
            event.stopPropagation()
            model.onToggleTask(task.taskId)
          }}
        >
          {view.onCritical ? <span className="cwl-pl-cp" aria-hidden="true" /> : null}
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

function usePlanListData(data: PlanViewData): PlanListData {
  const observations = useMemo(
    () => new Map(data.observation.tasks.map((observation) => [observation.taskId, observation])),
    [data.observation.tasks],
  )
  const predecessors = useMemo(
    () => taskPredecessors({ features: data.features, tasks: data.tasks }),
    [data.features, data.tasks],
  )
  const successors = useMemo(() => {
    const map = new Map<TaskId, TaskId[]>()
    for (const task of data.tasks) {
      for (const pred of predecessors.get(task.taskId) ?? []) {
        const list = map.get(pred.taskId) ?? []
        list.push(task.taskId)
        map.set(pred.taskId, list)
      }
    }
    return map
  }, [data.tasks, predecessors])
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
  const matchesTask = (task: Task, groupTitle: string): boolean => {
    const display = taskListDisplay(task.status, data.pendingInboxByTask.get(task.taskId) ?? null)
    if (filter !== 'all' && display.filter !== filter) return false
    if (criticalOnly && !criticalSet.has(task.taskId)) return false
    if (needle.length === 0) return true
    const obs = observations.get(task.taskId)
    const topicTitle = data.topicByFeature.get(task.featureId)?.title ?? ''
    const haystack = [
      task.taskId,
      obs?.title ?? task.title,
      groupTitle,
      topicTitle,
      obs?.topicId ?? '',
      ...task.contract.inScope,
    ]
      .join('\n')
      .toLowerCase()
    return haystack.includes(needle)
  }

  const rawGroups = groupTasks(data)
    .map((group) => ({
      ...group,
      tasks: sortTasks(
        group.tasks.filter((task) => matchesTask(task, group.title)),
        observations,
        sort,
      ),
    }))
    .filter((group) => group.tasks.length > 0)

  const featureTitles = new Map(data.features.map((f) => [f.featureId, f.title]))
  const groups: readonly TaskGroup[] = grouped
    ? rawGroups
    : rawGroups.length === 0
      ? []
      : [{
          featureId: '__all__',
          title: '全部任务',
          tasks: sortTasks(
            data.tasks.filter((task) => matchesTask(task, featureTitles.get(task.featureId) ?? task.featureId)),
            observations,
            sort,
          ),
        }]

  const chooseFilter = (next: TaskFilter): void => {
    setFilter(next)
    setExpandedTaskId(null)
  }

  const toggleSort = (key: SortKey): void => {
    setSort((previous) =>
      previous?.key === key
        ? { key, direction: previous.direction === 1 ? -1 : 1 }
        : { key, direction: 1 },
    )
  }

  const toggleTask = (taskId: TaskId): void => {
    setExpandedTaskId((previous) => (previous === taskId ? null : taskId))
  }

  const toggleGroup = (featureId: FeatureId): void => {
    setCollapsed((previous) => {
      const next = new Set(previous)
      if (next.has(featureId)) next.delete(featureId)
      else next.add(featureId)
      return next
    })
  }

  const sortMark = (key: SortKey): string => {
    if (sort?.key !== key) return ''
    return sort.direction === 1 ? ' ↑' : ' ↓'
  }

  const sortData = (key: SortKey): Readonly<Record<string, string | undefined>> => ({
    'data-sort': sort?.key === key ? (sort.direction === 1 ? 'asc' : 'desc') : undefined,
  })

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
    onFocusInbox,
  }

  const tools = (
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
          onChange={(event) => {
            setQuery(event.target.value)
            setExpandedTaskId(null)
          }}
        />
      </label>
      <Button
        variant="secondary"
        className="cwl-btn cwl-pl-filter cwl-pl-group-mode"
        testId="plan-list-group-mode"
        ariaPressed={!grouped}
        onClick={() => setGrouped((prev) => !prev)}
      >
        {grouped ? '按 Feature 分组 ▾' : '不分组 ▾'}
      </Button>
    </div>
  )

  return (
    <div className="cwl-plan-list" data-testid="plan-list">
      {headerSlot !== null ? createPortal(tools, headerSlot) : null}
      <div className="cwl-pl-filters" data-testid="plan-list-filters" role="group" aria-label="任务状态筛选">
        {FILTERS.map((entry) => (
          <Button
            key={entry.id}
            variant="secondary"
            className="cwl-btn cwl-pl-filter"
            testId={`plan-list-filter-${entry.id}`}
            ariaPressed={filter === entry.id}
            onClick={() => chooseFilter(entry.id)}
          >
            <span>
              {entry.label}{' '}
              <span className="cwl-pl-filter-count" data-testid={`plan-list-count-${entry.id}`}>
                {filterCounts[entry.id]}
              </span>
            </span>
          </Button>
        ))}
        {data.criticalPath.length > 0 ? (
          <Button
            variant="secondary"
            className="cwl-btn cwl-pl-filter cwl-pl-filter-cp"
            testId="plan-list-filter-critical"
            ariaPressed={criticalOnly}
            onClick={() => {
              setCriticalOnly((on) => !on)
              setExpandedTaskId(null)
            }}
          >
            <span className="cwl-pl-cp" aria-hidden="true" />
            <span>只看关键路径</span>
          </Button>
        ) : null}
        {headerSlot === null ? tools : null}
      </div>

      {groups.length === 0 ? (
        <p className="cwl-plan-empty" data-testid="plan-list-filter-empty">
          没有符合条件的任务。
        </p>
      ) : (
        <div className="cwl-pl-scroll" data-testid="plan-list-scroll">
        <table className="cwl-pl-table">
          <thead>
            <tr data-testid="plan-list-head">
              <th className="cwl-pl-col-task">
                <Button
                  variant="secondary"
                  className="cwl-btn cwl-pl-sort"
                  testId="plan-list-sort-taskId"
                  data={sortData('taskId')}
                  onClick={() => toggleSort('taskId')}
                >
                  任务<span className="cwl-pl-sort-mark">{sortMark('taskId')}</span>
                </Button>
              </th>
              <th className="cwl-pl-col-status">
                <Button
                  variant="secondary"
                  className="cwl-btn cwl-pl-sort"
                  testId="plan-list-sort-status"
                  data={sortData('status')}
                  onClick={() => toggleSort('status')}
                >
                  状态<span className="cwl-pl-sort-mark">{sortMark('status')}</span>
                </Button>
              </th>
              <th className="cwl-pl-col-deps">依赖</th>
              <th className="cwl-pl-col-time">
                <Button
                  variant="secondary"
                  className="cwl-btn cwl-pl-sort"
                  testId="plan-list-sort-active"
                  data={sortData('active')}
                  onClick={() => toggleSort('active')}
                >
                  用时 / 预计<span className="cwl-pl-sort-mark">{sortMark('active')}</span>
                </Button>
              </th>
              <th className="cwl-pl-col-context">上下文</th>
              <th className="cwl-pl-col-updated">更新</th>
              <th className="cwl-pl-col-entry" aria-label="操作" />
            </tr>
          </thead>
          {groups.map((group) => {
            const groupCollapsed = grouped && collapsed.has(group.featureId)
            const done = group.tasks.filter((task) => observations.get(task.taskId)?.status === 'done').length
            const topic = grouped ? (data.topicByFeature.get(group.featureId) ?? null) : null
            const groupLabel = `${groupCollapsed ? '▸' : '▾'} ${group.title}${
              topic === null
                ? ' '
                : ` · 主题「${topic.title}」${topic.resumeCount > 0 ? `续 ${topic.resumeCount} ` : ''}`
            }· ${done}/${group.tasks.length} 完成`
            return (
              <tbody
                className="cwl-plan-group"
                data-testid={grouped ? `plan-list-group-${group.featureId}` : 'plan-list-flat'}
                key={group.featureId}
              >
                {grouped ? (
                  <tr className="cwl-pl-group-row">
                    <td colSpan={7}>
                      <Button
                        variant="secondary"
                        className="cwl-btn cwl-pl-group-toggle"
                        testId={`plan-list-group-toggle-${group.featureId}`}
                        ariaExpanded={!groupCollapsed}
                        ariaControls={groupCollapsed ? undefined : `plan-list-rows-${group.featureId}`}
                        onClick={() => toggleGroup(group.featureId)}
                      >
                        <span className="cwl-pl-group-label">{groupLabel}</span>
                      </Button>
                    </td>
                  </tr>
                ) : null}
                {groupCollapsed ? null : group.tasks.map((task) => renderTaskRow(task, rowModel))}
              </tbody>
            )
          })}
        </table>
        </div>
      )}

      <div className="cwl-pl-legend" data-testid="plan-list-legend">
        <span className="cwl-pl-legend-item">
          <span className="cwl-pl-cp" aria-hidden="true" />
          <span>关键路径</span>
        </span>
        <span>超出预计时用时变琥珀色</span>
      </div>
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
