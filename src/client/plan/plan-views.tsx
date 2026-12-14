/**
 * 计划视图容器（T-0027；按设计稿 PlanList / PlanGantt / PlanDag 对齐）：
 * - 单行头部：标题「计划 v<rev> · <goal>」+ 分段切换 [DAG | 列表 | 甘特] + 当前视图的头部扩展槽（搜索/分组、预计完成/刻度等）。
 * - 下方：DAG（默认）/ 列表 / 甘特；运行观测区独立在计划卡片下方（左下栏），对齐设计稿四栏结构。
 */
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Button } from '../ui/button.tsx'
import { PlanDag } from './plan-dag.tsx'
import { PlanGantt } from './plan-gantt.tsx'
import { PlanList } from './plan-list.tsx'
import type { PlanViewData, PlanViewId } from './plan-view-data.ts'

/**
 * 运行总览的紧凑计划区：计划列在 600–959px 时用 Main 画板的紧凑 DAG
 * （120×60 节点、单行任务摘要条）；更窄仍用原来的堆叠详情，更宽用 PlanDag 画板的全尺寸布局。
 */
const OVERVIEW_MIN = 600
const OVERVIEW_MAX = 960

/** 设计稿顺序：DAG（默认） | 列表 | 甘特。 */
const SEGMENT_VIEWS: ReadonlyArray<{ readonly id: PlanViewId; readonly label: string }> = [
  { id: 'dag', label: 'DAG' },
  { id: 'list', label: '列表' },
  { id: 'gantt', label: '甘特' },
]

export interface PlanViewsProps {
  readonly data: PlanViewData
  /** P5：DAG 补丁预览里的批准 / 驳回，走收件箱同一个操作（apply_patch / reject_patch）。 */
  readonly onResolveInbox?: (itemId: string, actionId: string) => void
  /** P7：从工作室 / 主题 / 收件箱跳来时要选中的任务。 */
  readonly focusTaskId?: string | null
  readonly focusNonce?: number
  /** P7：列表 / 甘特 / DAG 里的「收件箱」入口，聚焦并展开对应条目。 */
  readonly onFocusInbox?: (itemId: string) => void
}

function isOverviewWidth(width: number): boolean {
  return width >= OVERVIEW_MIN && width < OVERVIEW_MAX
}

function overviewAttr(overview: boolean): 'true' | undefined {
  return overview ? 'true' : undefined
}

function PlanViewTabs({
  view,
  onSelect,
}: {
  readonly view: PlanViewId
  readonly onSelect: (next: PlanViewId) => void
}): ReactElement {
  return (
    <div className="cwl-plan-seg" role="tablist" aria-label="计划视图">
      {SEGMENT_VIEWS.map((item) => (
        <Button
          key={item.id}
          role="tab"
          className="cwl-plan-seg-btn"
          variant="ghost"
          testId={`plan-view-tab-${item.id}`}
          ariaSelected={view === item.id}
          ariaControls={`plan-view-${item.id}`}
          onClick={() => onSelect(item.id)}
        >
          {item.label}
        </Button>
      ))}
    </div>
  )
}

interface ActivePlanViewProps {
  readonly view: PlanViewId
  readonly overview: boolean
  readonly data: PlanViewData
  readonly onResolveInbox?: (itemId: string, actionId: string) => void
  readonly focusTaskId: string | null
  readonly focusNonce: number
  readonly onFocusInbox?: (itemId: string) => void
  readonly headerSlot: HTMLDivElement | null
}

function ActivePlanView(props: ActivePlanViewProps): ReactElement {
  const { view, overview, data } = props
  const { onResolveInbox, focusTaskId, focusNonce, onFocusInbox, headerSlot } = props
  if (view === 'list') {
    return (
      <PlanList
        data={data}
        focusTaskId={focusTaskId}
        focusNonce={focusNonce}
        onFocusInbox={onFocusInbox}
        headerSlot={headerSlot}
      />
    )
  }
  if (view === 'gantt') {
    return <PlanGantt data={data} onFocusInbox={onFocusInbox} headerSlot={headerSlot} />
  }
  return (
    <PlanDag
      data={data}
      onResolveInbox={onResolveInbox}
      focusTaskId={focusTaskId}
      focusNonce={focusNonce}
      onFocusInbox={onFocusInbox}
      headerSlot={headerSlot}
      compact={overview}
    />
  )
}

export function PlanViews({
  data,
  onResolveInbox,
  focusTaskId = null,
  focusNonce = 0,
  onFocusInbox,
}: PlanViewsProps): ReactElement {
  const [view, setView] = useState<PlanViewId>('dag')
  const [headerSlot, setHeaderSlot] = useState<HTMLDivElement | null>(null)
  const sectionRef = useRef<HTMLElement | null>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = sectionRef.current
    if (element === null) return undefined
    const measure = (): void => setWidth(element.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const overview = isOverviewWidth(width)

  return (
    <section
      className="cwl-plan-quad"
      data-testid="plan-views"
      data-overview={overviewAttr(overview)}
      data-view={view}
      aria-label="计划视图"
      ref={sectionRef}
    >
      <header className="cwl-plan-head">
        <h1 className="cwl-plan-title" title={data.plan.goal}>
          计划 v{data.plan.rev} · {data.plan.goal}
        </h1>
        <span className="cwl-plan-planner">规划器 · {data.plan.autonomy}</span>
        <PlanViewTabs view={view} onSelect={setView} />
        <div className="cwl-plan-head-extra" ref={setHeaderSlot} />
      </header>
      <div
        className="cwl-plan-view"
        id={`plan-view-${view}`}
        role="tabpanel"
        data-testid={`plan-view-${view}`}
      >
        <ActivePlanView
          view={view}
          overview={overview}
          data={data}
          onResolveInbox={onResolveInbox}
          focusTaskId={focusTaskId}
          focusNonce={focusNonce}
          onFocusInbox={onFocusInbox}
          headerSlot={headerSlot}
        />
      </div>
    </section>
  )
}
