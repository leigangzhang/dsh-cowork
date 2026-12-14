/**
 * DAG 视图（P3，按 PlanDag.dc.html 对齐）：React Flow 只当引擎（画布、平移缩放、边、键盘选中），
 * 泳道、节点、边与右侧详情栏的外观由我们的类与 --cwk-* / --cwl-* token 画；布局来自核心 dagLayout。
 *
 * - 泳道：每条 Feature 一行（含主题名），节点按 dagLayout 层级横向排布。
 * - 节点：148×64 卡片，左侧 16×16 状态图标，右侧两行（任务号 + 标题 / 状态与进度或耗时）。
 * - 选中节点：右侧详情栏展示开工、心跳、上下文、本任务 token、合并队列、依赖与底部入口。
 *   按 Escape 或点空白处取消选中。
 * - 补丁预览（P5）：头部「补丁 vN 预览」按钮切换；打开时显示补丁条并叠加增删改节点与边。
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactElement,
  type SetStateAction,
} from 'react'
import { createPortal } from 'react-dom'
import {
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  type Edge,
  type Node,
  type NodeProps,
  type Viewport,
} from '@xyflow/react'
import {
  DEFAULT_RUN_PARAMS,
  type Feature,
  type FeatureId,
  type InboxItem,
  type IsoTime,
  type PatchProposal,
  type Task,
  type TaskStatus,
  type TopicView,
} from '../../protocol/index.ts'
import { dagLayout, taskEstimateMinutes, taskPredecessors, type TaskObservation } from '../../domains/plan/plan-observe.ts'
import { effectiveRunParams } from '../../domains/plan/run-params.ts'
import { openCoworkPanel, openDocument } from './host-actions.ts'
import { patchOverlay, type NodeDiff, type PatchOverlay } from './patch-preview.ts'
import { ensurePlanDagStyles } from './plan-dag-styles.ts'
import { Button } from '../ui/button.tsx'
import { Chip } from '../ui/chip.tsx'

import {
  formatClock,
  formatMinutes,
  formatTokens,
  taskListDisplay,
  taskRunning,
  TASK_STATUS_LABEL,
  type PlanViewData,
  type TaskListDisplay,
} from './plan-view-data.ts'

ensurePlanDagStyles()

export interface PlanDagProps {
  readonly data: PlanViewData
  readonly onResolveInbox?: (itemId: string, actionId: string) => void
  readonly focusTaskId?: string | null
  readonly focusNonce?: number
  readonly onFocusInbox?: (itemId: string) => void
  readonly headerSlot?: HTMLDivElement | null
  /** 运行总览的紧凑模式：120×60 节点、96 高泳道、单行任务摘要条（Main 画板）。 */
  readonly compact?: boolean
}

const DIFF_LABEL: Readonly<Record<NodeDiff, string>> = { added: '补丁新增', changed: '补丁修改', removed: '补丁取消' }

function patchTitle(reason: string): string {
  const line = reason.split('\n')[0]?.trim() ?? ''
  return line === '' ? '未说明原因' : line
}

function relativeUpdate(at: IsoTime | null, now: IsoTime): string {
  if (at === null) return '—'
  const minutes = (Date.parse(now) - Date.parse(at)) / 60_000
  if (!Number.isFinite(minutes)) return '—'
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${Math.round(minutes)} 分钟前`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / (24 * 60))} 天前`
}

function progressPercent(obs: TaskObservation): number | null {
  if (obs.status === 'done') return 100
  if (obs.activeMinutes === null || obs.estimateMinutes <= 0) return null
  return Math.max(0, Math.min(100, Math.round((obs.activeMinutes / obs.estimateMinutes) * 100)))
}

const NODE_W = 148
const NODE_H = 64
const COL_STRIDE = 200
const NODE_X_OFFSET = 4
const LANE_TOP_PAD = 32
const LANE_BOTTOM_PAD = 16
const SUBROW_GAP = 12
const LANE_GAP = 8
const MIN_LANE_W = 756

/** 紧凑模式右侧详情栏的宽度与间距（同 plan-dag-styles.ts）。 */
const DETAIL_W = 260
const DETAIL_GAP = 16

/** 运行总览（Main 画板）的紧凑尺寸：120×60 节点、164 列距、96 高泳道、4px 泳道间距。 */
const COMPACT = {
  nodeW: 120,
  nodeH: 60,
  colStride: 164,
  xOffset: 8,
  laneTop: 26,
  laneBottom: 10,
  subrowGap: 12,
  laneGap: 4,
  minLaneW: 628,
} as const

type TaskNodeData = {
  readonly obs: TaskObservation
  readonly display: TaskListDisplay
  readonly metaText: string
  readonly progressPct: number | null
  readonly dim: boolean
  readonly diff: NodeDiff | null
  readonly critical: boolean
  readonly compact: boolean
  readonly current: boolean
}
type LaneNodeData = {
  readonly label: string
}
type TaskNode = Node<TaskNodeData, 'task'>
type LaneNode = Node<LaneNodeData, 'lane'>
type DagFlowNode = TaskNode | LaneNode

function StatusIcon({
  status,
  tone,
  size = 16,
}: {
  readonly status: TaskStatus
  readonly tone: TaskListDisplay['tone']
  readonly size?: number
}): ReactElement {
  if (status === 'done') {
    return (
      <svg className="cwl-dag-node-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="var(--cwk-success)" />
        <path d="M7 12.5l3 3 7-7" stroke="var(--cwk-surface)" strokeWidth="2.4" fill="none" strokeLinecap="round" />
      </svg>
    )
  }
  if (tone === 'accent') {
    return (
      <svg className="cwl-dag-node-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="9" stroke="var(--cwk-accentSoft)" strokeWidth="3" fill="none" />
        <path d="M12 3a9 9 0 0 1 9 9" stroke="var(--cwk-accent)" strokeWidth="3" fill="none" strokeLinecap="round" />
      </svg>
    )
  }
  if (tone === 'danger' || tone === 'model') {
    return (
      <svg className="cwl-dag-node-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="var(--cwk-danger)" />
        <path d="M12 7v6M12 16.5v.5" stroke="var(--cwk-surface)" strokeWidth="2.4" strokeLinecap="round" />
      </svg>
    )
  }
  if (tone === 'warn') {
    return (
      <svg className="cwl-dag-node-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="10" fill="var(--cwk-warn)" />
        <path d="M12 7v5l3 2" stroke="var(--cwk-surface)" strokeWidth="2.2" fill="none" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg className="cwl-dag-node-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="var(--cwk-soft)" strokeWidth="2" strokeDasharray="3 3" fill="none" />
    </svg>
  )
}

function LaneNodeView({ data }: NodeProps<LaneNode>): ReactElement {
  return (
    <div className="cwl-dag-lane" aria-hidden="true">
      <div className="cwl-dag-lane-label">{data.label}</div>
    </div>
  )
}

function metaToneOf(diff: NodeDiff | null, display: TaskListDisplay): 'neutral' | 'accent' | 'danger' | 'warn' {
  if (diff !== null) return 'neutral'
  if (display.running) return 'accent'
  if (display.tone === 'danger') return 'danger'
  if (display.tone === 'warn') return 'warn'
  return 'neutral'
}

function nodeBarStyle(
  display: TaskListDisplay,
  progressPct: number | null,
  diff: NodeDiff | null,
): CSSProperties | undefined {
  if (!display.running || progressPct === null || diff !== null) return undefined
  return {
    background: `linear-gradient(var(--cwk-accent), var(--cwk-accent)) left bottom / ${progressPct}% 3px no-repeat, var(--cwk-surface)`,
  }
}

function TaskNodeView({ data, selected }: NodeProps<TaskNode>): ReactElement {
  const { obs, display, metaText, progressPct } = data
  const isQueued = obs.status === 'pending' || obs.status === 'ready'
  const metaTone = metaToneOf(data.diff, display)
  const barStyle = nodeBarStyle(display, progressPct, data.diff)

  return (
    <div
      className="cwl-dag-node"
      style={barStyle}
      data-testid={`dag-node-${obs.taskId}`}
      data-status={obs.status}
      data-tone={display.tone}
      data-queued={isQueued ? 'true' : undefined}
      data-selected={selected ? 'true' : undefined}
      data-current={data.current ? 'true' : undefined}
      data-compact={data.compact ? 'true' : undefined}
      data-dim={data.dim ? 'true' : undefined}
      data-diff={data.diff ?? undefined}
      data-critical={data.critical ? 'true' : undefined}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="cwl-dag-handle" />
      <StatusIcon status={obs.status} tone={display.tone} size={data.compact ? 14 : 16} />
      <span className="cwl-dag-node-text">
        <span className="cwl-dag-node-title" title={`${obs.taskId} ${obs.title}`}>
          {obs.taskId} {obs.title}
        </span>
        <span className="cwl-dag-node-meta" data-tone={metaTone}>
          {metaText}
        </span>
      </span>
      <Handle type="source" position={Position.Right} isConnectable={false} className="cwl-dag-handle" />
    </div>
  )
}

const NODE_TYPES = { task: TaskNodeView, lane: LaneNodeView }

type DagLayout = ReturnType<typeof dagLayout>
type DagLayoutNode = DagLayout['nodes'][number]

interface DagDimensions {
  readonly nodeW: number
  readonly nodeH: number
  readonly xOffset: number
  readonly laneTop: number
  readonly laneBottom: number
  readonly subrowGap: number
  readonly laneGap: number
}

interface LaneLayoutInput {
  readonly features: readonly Feature[]
  readonly layout: DagLayout
  readonly succs: ReadonlyMap<string, readonly string[]>
  readonly topics: ReadonlyMap<FeatureId, TopicView>
  readonly compact: boolean
  readonly fitLaneW: number
  readonly fitColStride: number
  readonly dims: DagDimensions
}

interface LaneLayout {
  readonly laneNodes: LaneNode[]
  readonly taskPositions: Map<string, { x: number; y: number }>
  readonly graphW: number
  readonly graphH: number
}

/** Feature 按计划顺序排列；布局里出现的额外 Feature 接在后面，标题暂用 id。 */
function orderFeatures(
  features: readonly Feature[],
  nodes: readonly DagLayoutNode[],
): { readonly ids: FeatureId[]; readonly titles: Map<FeatureId, string> } {
  const ids = features.map((feature) => feature.featureId)
  const titles = new Map(features.map((feature) => [feature.featureId, feature.title]))
  for (const node of nodes) {
    if (titles.has(node.featureId)) continue
    ids.push(node.featureId)
    titles.set(node.featureId, node.featureId)
  }
  return { ids, titles }
}

/** 无前驱且所有后继都在第 2 层的根节点右移一列，贴近其后继并与同汇合点的兄弟前驱对齐。 */
function columnOfNode(
  node: DagLayoutNode,
  succs: ReadonlyMap<string, readonly string[]>,
  layerByTask: ReadonlyMap<string, number>,
): number {
  if (node.layer !== 0) return node.layer
  const next = succs.get(node.taskId) ?? []
  if (next.length === 0) return 0
  let minSuccLayer = Infinity
  for (const id of next) {
    const layer = layerByTask.get(id)
    if (layer !== undefined && layer < minSuccLayer) minSuccLayer = layer
  }
  return minSuccLayer === 2 ? 1 : 0
}

function collectLaneCells(
  ids: readonly FeatureId[],
  nodes: readonly DagLayoutNode[],
  succs: ReadonlyMap<string, readonly string[]>,
  layerByTask: ReadonlyMap<string, number>,
): Map<FeatureId, Map<number, string[]>> {
  const cells = new Map<FeatureId, Map<number, string[]>>()
  for (const fid of ids) cells.set(fid, new Map())
  for (const node of nodes) {
    const byCol = cells.get(node.featureId)!
    const col = columnOfNode(node, succs, layerByTask)
    const list = byCol.get(col) ?? []
    list.push(node.taskId)
    byCol.set(col, list)
  }
  return cells
}

function laneLabelOf(title: string, topic: TopicView | undefined, compact: boolean): string {
  if (topic === undefined) return title
  if (!compact) return `${title} · 主题「${topic.title}」`
  const short = Array.from(title).slice(0, 2).join('')
  return `${short} · ${topic.title}`
}

function laneOf(
  fid: FeatureId,
  cursorY: number,
  width: number,
  cells: ReadonlyMap<FeatureId, Map<number, string[]>>,
  titles: ReadonlyMap<FeatureId, string>,
  topics: ReadonlyMap<FeatureId, TopicView>,
  compact: boolean,
  fitColStride: number,
  dims: DagDimensions,
): { readonly lane: LaneNode; readonly positions: Array<readonly [string, { x: number; y: number }]>; readonly height: number } {
  const byCol = cells.get(fid)!
  let maxRows = 1
  for (const list of byCol.values()) {
    if (list.length > maxRows) maxRows = list.length
  }
  const laneH = dims.laneTop + maxRows * dims.nodeH + (maxRows - 1) * dims.subrowGap + dims.laneBottom
  const title = titles.get(fid) ?? fid
  const positions: Array<readonly [string, { x: number; y: number }]> = []
  for (const [col, taskIds] of byCol.entries()) {
    taskIds.forEach((taskId, rowIndex) => {
      positions.push([taskId, {
        x: dims.xOffset + col * fitColStride,
        y: cursorY + dims.laneTop + rowIndex * (dims.nodeH + dims.subrowGap),
      }])
    })
  }
  return {
    lane: {
      id: `lane-${fid}`,
      type: 'lane',
      position: { x: 0, y: cursorY },
      data: { label: laneLabelOf(title, topics.get(fid), compact) },
      width,
      height: laneH,
      draggable: false,
      selectable: false,
      focusable: false,
      connectable: false,
      zIndex: 0,
    },
    positions,
    height: laneH,
  }
}

/** 按 Feature 建泳道，每条泳道内按层级排布；同泳道同层级有多个任务时纵向展开。 */
function buildLaneLayout(input: LaneLayoutInput): LaneLayout {
  const { features, layout, succs, topics, compact, fitLaneW, fitColStride, dims } = input
  const { ids, titles } = orderFeatures(features, layout.nodes)
  const layerByTask = new Map(layout.nodes.map((node) => [node.taskId, node.layer]))
  const cells = collectLaneCells(ids, layout.nodes, succs, layerByTask)
  const width = Math.max(fitLaneW, layout.layers * fitColStride - (fitColStride - dims.nodeW - dims.xOffset * 2))
  const laneNodes: LaneNode[] = []
  const taskPositions = new Map<string, { x: number; y: number }>()
  let cursorY = 0
  for (const fid of ids) {
    const built = laneOf(fid, cursorY, width, cells, titles, topics, compact, fitColStride, dims)
    laneNodes.push(built.lane)
    for (const [taskId, position] of built.positions) taskPositions.set(taskId, position)
    cursorY += built.height + dims.laneGap
  }
  const graphH = Math.max(160, cursorY > 0 ? cursorY - dims.laneGap : 0)
  return { laneNodes, taskPositions, graphW: width, graphH }
}

interface TaskNodeContext {
  readonly observations: ReadonlyMap<string, TaskObservation>
  readonly positions: ReadonlyMap<string, { x: number; y: number }>
  readonly pendingInboxByTask: PlanViewData['pendingInboxByTask']
  readonly topics: PlanViewData['topicByFeature']
  readonly now: IsoTime
  readonly shown: PatchOverlay | null
  readonly highlightCritical: boolean
  readonly criticalSet: ReadonlySet<string>
  readonly linked: ReadonlySet<string> | null
  readonly compact: boolean
  readonly selected: string | null
  readonly currentTaskId: string | null
  readonly nodeW: number
  readonly nodeH: number
  readonly handles: NonNullable<TaskNode['handles']>
}

function suspectMetaText(
  obs: TaskObservation,
  display: TaskListDisplay,
  ctx: TaskNodeContext,
  featureId: FeatureId,
  pendingInbox: InboxItem | null,
): string {
  const suspectSince = ctx.topics.get(featureId)?.sessionStateSince
  const idleFrom = suspectSince ?? obs.lastProgressAt ?? pendingInbox?.createdAt ?? null
  const idleMin = idleFrom === null
    ? obs.activeMinutes
    : Math.max(0, Math.round((Date.parse(ctx.now) - Date.parse(idleFrom)) / 60_000))
  if (idleMin === null) return display.label
  return `${display.label}${ctx.compact ? ' ' : ' · '}${formatMinutes(idleMin)}`
}

function taskMetaText(
  obs: TaskObservation,
  display: TaskListDisplay,
  diff: NodeDiff | null,
  pct: number | null,
  ctx: TaskNodeContext,
  featureId: FeatureId,
  pendingInbox: InboxItem | null,
): string {
  if (diff !== null) return DIFF_LABEL[diff]
  if (obs.status === 'done') {
    return ctx.compact ? display.label : `${display.label} · ${formatMinutes(obs.activeMinutes)}`
  }
  if (display.running) return pct === null ? display.label : `${display.label} · ${pct}%`
  if (obs.status === 'suspect') return suspectMetaText(obs, display, ctx, featureId, pendingInbox)
  if (obs.status === 'pending' || obs.status === 'ready') {
    return ctx.compact ? display.label : `${display.label} · 约 ${formatMinutes(obs.estimateMinutes)}`
  }
  return display.label
}

function taskNodeOf(node: DagLayoutNode, ctx: TaskNodeContext): TaskNode | null {
  const obs = ctx.observations.get(node.taskId)
  const position = ctx.positions.get(node.taskId)
  if (obs === undefined || position === undefined) return null
  const pendingInbox = ctx.pendingInboxByTask.get(node.taskId) ?? null
  const display = taskListDisplay(obs.status, pendingInbox)
  const diff = ctx.shown?.nodes.get(node.taskId) ?? null
  const pct = progressPercent(obs)
  return {
    id: node.taskId,
    type: 'task' as const,
    position,
    data: {
      obs,
      display,
      metaText: taskMetaText(obs, display, diff, pct, ctx, node.featureId, pendingInbox),
      progressPct: pct,
      dim: !ctx.compact && ctx.linked !== null && !ctx.linked.has(node.taskId),
      diff,
      critical: ctx.highlightCritical && ctx.criticalSet.has(node.taskId),
      compact: ctx.compact,
      current: ctx.compact && node.taskId === ctx.currentTaskId,
    },
    width: ctx.nodeW,
    height: ctx.nodeH,
    handles: ctx.handles,
    selected: node.taskId === ctx.selected,
    draggable: false,
    connectable: false,
    zIndex: 2,
    ariaLabel: `${node.taskId} ${obs.title} ${TASK_STATUS_LABEL[obs.status]}`,
  }
}

function buildTaskNodes(nodes: readonly DagLayoutNode[], ctx: TaskNodeContext): TaskNode[] {
  const result: TaskNode[] = []
  for (const node of nodes) {
    const built = taskNodeOf(node, ctx)
    if (built !== null) result.push(built)
  }
  return result
}

function edgeColorOf(diff: NodeDiff | 'kept', critical: boolean): string {
  if (diff === 'added') return 'var(--cwk-success)'
  if (diff === 'removed') return 'var(--cwk-danger)'
  return critical ? 'var(--cwk-accent)' : 'var(--cwk-border)'
}

function buildEdge(
  edge: PatchOverlay['edges'][number],
  highlightCritical: boolean,
  criticalEdges: ReadonlySet<string>,
  compact: boolean,
): Edge {
  const key = `${edge.from}->${edge.to}`
  const crit = highlightCritical && criticalEdges.has(key) && edge.diff === 'kept'
  const diffClass = edge.diff === 'kept' ? '' : ` cwl-dag-edge-${edge.diff}`
  return {
    id: key,
    source: edge.from,
    target: edge.to,
    type: 'step',
    markerEnd: {
      type: MarkerType.ArrowClosed,
      width: compact ? 8 : 10,
      height: compact ? 8 : 10,
      color: edgeColorOf(edge.diff, crit),
    },
    className: `cwl-dag-edge cwl-dag-edge-${edge.via}${diffClass}${crit ? ' cwl-dag-edge-critical' : ''}`,
    selectable: false,
    focusable: false,
  }
}

function buildEdges(
  edges: PatchOverlay['edges'],
  highlightCritical: boolean,
  criticalEdges: ReadonlySet<string>,
  compact: boolean,
): Edge[] {
  return edges.map((edge) => buildEdge(edge, highlightCritical, criticalEdges, compact))
}

function detailSubtitle(
  current: TaskObservation,
  topic: TopicView | null,
  criticalSet: ReadonlySet<string>,
): string {
  const critical = criticalSet.has(current.taskId)
  if (topic === null) return critical ? '关键路径' : ''
  const parts = [`主题「${topic.title}」`]
  if (topic.resumeCount > 0) parts.push(`续 ${topic.resumeCount}`)
  if (critical) parts.push('关键路径')
  return parts.reduce((acc, part, idx) => (idx === 0 ? part : idx === 1 ? `${acc}· ${part}` : `${acc} · ${part}`), '')
}

function contextTextOf(topic: TopicView | null, softTokens: number): string {
  if (topic === null || topic.contextTokens === null || topic.contextWindow === null || topic.contextWindow <= 0) return '—'
  return `${Math.round((topic.contextTokens / topic.contextWindow) * 100)}% · 轮换线 ${Math.round(softTokens / 1000)}k`
}

interface DagToolbarProps {
  readonly highlightCritical: boolean
  readonly onToggleCritical: () => void
  readonly criticalPath: readonly string[]
  readonly estimatedFinishAt: IsoTime | null
  readonly utcOffset: number
  readonly proposal: PatchProposal | null
  readonly previewOn: boolean
  readonly onTogglePreview: () => void
  readonly viewport: Viewport
  readonly onZoom: (delta: number) => void
  readonly onFit: () => void
}

function DagToolbar(props: DagToolbarProps): ReactElement {
  const { highlightCritical, onToggleCritical, criticalPath, estimatedFinishAt, utcOffset } = props
  const { proposal, previewOn, onTogglePreview, viewport, onZoom, onFit } = props
  return (
    <div className="cwl-dag-controls" data-testid="dag-toolbar">
      <button
        type="button"
        className="cwl-dag-chip cwl-dag-chip-critical"
        data-testid="dag-critical-toggle"
        aria-pressed={highlightCritical}
        disabled={criticalPath.length === 0}
        onClick={onToggleCritical}
      >
        <span className="cwl-dag-crit-bar" aria-hidden="true" />
        <span data-testid="plan-critical-path">关键路径</span>
        {criticalPath.length === 0 ? null : (
          <span className="cwl-dag-crit-detail">
            {criticalPath.join(' → ')}
            {estimatedFinishAt === null ? '' : ` · 预计 ${formatClock(estimatedFinishAt, utcOffset)} 完成`}
          </span>
        )}
      </button>
      {proposal === null ? null : (
        <button
          type="button"
          className="cwl-dag-chip cwl-dag-chip-patch"
          data-testid="dag-patch-preview-toggle"
          aria-pressed={previewOn}
          onClick={onTogglePreview}
        >
          补丁 v{proposal.patch.baseRev + 1}<span className="cwl-dag-patch-more"> 预览</span>
        </button>
      )}
      <div className="cwl-dag-zoom" role="group" aria-label="画布缩放">
        <button
          type="button"
          className="cwl-dag-zoom-btn"
          data-testid="dag-zoom-out"
          aria-label="缩小"
          disabled={viewport.zoom <= 0.4}
          onClick={() => onZoom(-0.15)}
        >
          −
        </button>
        <span className="cwl-dag-zoom-pct" data-testid="dag-zoom-pct">
          {Math.round(viewport.zoom * 100)}%
        </span>
        <button
          type="button"
          className="cwl-dag-zoom-btn"
          data-testid="dag-zoom-in"
          aria-label="放大"
          disabled={viewport.zoom >= 1.5}
          onClick={() => onZoom(0.15)}
        >
          +
        </button>
        <button
          type="button"
          className="cwl-dag-zoom-btn"
          data-testid="dag-zoom-fit"
          onClick={onFit}
        >
          适应
        </button>
      </div>
    </div>
  )
}

interface DagPatchBarProps {
  readonly previewOn: boolean
  readonly proposal: PatchProposal | null
  readonly overlay: PatchOverlay | null
  readonly onToggle: () => void
  readonly onResolveInbox?: (itemId: string, actionId: string) => void
}

function DagPatchBar({ previewOn, proposal, overlay, onToggle, onResolveInbox }: DagPatchBarProps): ReactElement | null {
  if (!previewOn || proposal === null || overlay === null) return null
  return (
    <div className="cwl-dag-patch" data-testid="dag-patch" role="group" aria-label="待批准的补丁">
      <Chip className="cwl-chip" tone="warn">待批准</Chip>
      <span className="cwl-dag-patch-title" title={proposal.patch.reason}>补丁：{patchTitle(proposal.patch.reason)}</span>
      <span className="cwl-dag-patch-counts" data-testid="dag-patch-counts">
        新增 {overlay.counts.added} · 修改 {overlay.counts.changed} · 取消 {overlay.counts.removed}
      </span>
      <Button
        className="cwl-btn"
        variant="ghost"
        testId="dag-patch-toggle"
        ariaPressed={previewOn}
        onClick={onToggle}
      >
        隐藏预览
      </Button>
      {onResolveInbox === undefined ? null : (
        <>
          <Button
            className="cwl-btn"
            variant="secondary"
            testId="dag-patch-reject"
            onClick={() => onResolveInbox(proposal.inboxItemId, 'reject_patch')}
          >
            驳回
          </Button>
          <Button
            className="cwl-btn"
            variant="primary"
            testId="dag-patch-apply"
            onClick={() => onResolveInbox(proposal.inboxItemId, 'apply_patch')}
          >
            批准补丁
          </Button>
        </>
      )}
    </div>
  )
}

function DagLegend({ compact }: { readonly compact: boolean }): ReactElement {
  return (
    <div className="cwl-dag-legend" data-testid="dag-legend">
      {compact ? (
        <>
          <span className="cwl-dag-legend-item" data-tone="idle"><span className="cwl-dag-legend-dot" aria-hidden="true">●</span><span data-tone="ok">已完成</span></span>
          <span className="cwl-dag-legend-item" data-tone="run"><span className="cwl-dag-legend-dot" aria-hidden="true">◔</span>运行中</span>
          <span className="cwl-dag-legend-item" data-tone="danger"><span className="cwl-dag-legend-dot" aria-hidden="true">●</span>待审核</span>
          <span className="cwl-dag-legend-item" data-tone="warn"><span className="cwl-dag-legend-dot" aria-hidden="true">●</span>异常</span>
          <span className="cwl-dag-legend-item" data-tone="idle"><span className="cwl-dag-legend-dot" aria-hidden="true">◌</span>排队</span>
        </>
      ) : (
        <>
          <span className="cwl-dag-legend-item" data-tone="ok">
            <svg className="cwl-dag-legend-svg" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10" fill="var(--cwk-success)" />
            </svg>
            已完成
          </span>
          <span className="cwl-dag-legend-item" data-tone="run">
            <svg className="cwl-dag-legend-svg" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" stroke="var(--cwk-accent)" strokeWidth="3" fill="none" />
            </svg>
            运行中
          </span>
          <span className="cwl-dag-legend-item" data-tone="danger">
            <svg className="cwl-dag-legend-svg" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10" fill="var(--cwk-danger)" />
            </svg>
            待你审核
          </span>
          <span className="cwl-dag-legend-item" data-tone="warn">
            <svg className="cwl-dag-legend-svg" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="10" fill="var(--cwk-warn)" />
            </svg>
            异常
          </span>
          <span className="cwl-dag-legend-item" data-tone="idle">
            <svg className="cwl-dag-legend-svg" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="12" cy="12" r="9" stroke="var(--cwk-soft)" strokeWidth="2" strokeDasharray="3 3" fill="none" />
            </svg>
            排队
          </span>
        </>
      )}
      <span className="cwl-dag-legend-note">
        {compact ? '行 = Feature，列 = 依赖层级' : <>行 = Feature<span className="cwl-dag-legend-more">（一个主题）</span>，列 = 依赖层级</>}
      </span>
    </div>
  )
}

interface DagSummaryProps {
  readonly current: TaskObservation
  readonly topic: TopicView | null
  readonly doc: string | null
  readonly mergeQueueIndex: number
  readonly now: IsoTime
}

function DagSummary({ current, topic, doc, mergeQueueIndex, now }: DagSummaryProps): ReactElement {
  return (
    <div className="cwl-dag-summary" data-testid="dag-summary" aria-label="选中任务">
      <span className="cwl-dag-summary-title">{current.taskId} {current.title}</span>
      <span className="cwl-dag-summary-meta">
        {topic === null ? '' : `主题「${topic.title}」`}
        {topic !== null && topic.resumeCount > 0 ? `续 ${topic.resumeCount} · ` : ''}
        心跳 {relativeUpdate(current.lastProgressAt, now)}
        {mergeQueueIndex >= 0 ? ` · 合并队列第 ${mergeQueueIndex + 1} 位` : ''}
      </span>
      <span className="cwl-dag-summary-links">
        <button
          type="button"
          className="cwl-dag-footer-link"
          data-testid="dag-open-session"
          disabled={current.sessionId === null}
          onClick={() => openCoworkPanel('topics')}
        >
          打开会话
        </button>
        {doc === null ? null : (
          <button
            type="button"
            className="cwl-dag-footer-link"
            data-testid="dag-open-document"
            onClick={() => openDocument(doc, current.title)}
          >
            契约（工作项）
          </button>
        )}
      </span>
    </div>
  )
}

function DagDetailEmpty({ preview }: { readonly preview: boolean }): ReactElement {
  return (
    <aside className="cwl-dag-detail-pane" aria-label="选中任务">
      <p className="cwl-dag-hint" data-testid="dag-detail-empty">
        {preview
          ? '补丁预览：绿色是新增，黄色是修改，红色是取消的任务和删掉的依赖。批准前计划不变。'
          : '选中一个任务查看运行观测。实线是任务依赖，虚线是 Feature 依赖。'}
      </p>
    </aside>
  )
}

interface DagDetailProps {
  readonly current: TaskObservation
  readonly display: TaskListDisplay
  readonly topic: TopicView | null
  readonly diff: NodeDiff | null
  readonly preds: readonly string[]
  readonly succs: readonly string[]
  readonly pct: number | null
  readonly doc: string | null
  readonly inbox: InboxItem | null
  readonly task: Task | null
  readonly mergeQueueIndex: number
  readonly now: IsoTime
  readonly utcOffset: number
  readonly subtitle: string
  readonly contextText: string
  readonly onSelect: (taskId: string) => void
  readonly onClose: () => void
  readonly onFocusInbox?: (itemId: string) => void
}

function DagDetailHeader({
  current,
  display,
  diff,
  onClose,
}: {
  readonly current: TaskObservation
  readonly display: TaskListDisplay
  readonly diff: NodeDiff | null
  readonly onClose: () => void
}): ReactElement {
  return (
    <div className="cwl-dag-detail-h">
      <span className="cwl-dag-detail-title">{current.taskId} {current.title}</span>
      <span className="cwl-dag-status-chip" data-tone={display.tone}>
        {display.label}
      </span>
      {diff === null ? null : (
        <span
          className="cwl-dag-status-chip"
          data-tone={diff === 'removed' ? 'danger' : diff === 'added' ? 'ok' : 'warn'}
        >
          {DIFF_LABEL[diff]}
        </span>
      )}
      <button
        type="button"
        className="cwl-dag-detail-close"
        data-testid="dag-detail-close"
        aria-label="关闭"
        title="关闭"
        onClick={onClose}
      >
        ×
      </button>
    </div>
  )
}

function DagDetailKvs({
  current,
  task,
  mergeQueueIndex,
  now,
  utcOffset,
  contextText,
}: {
  readonly current: TaskObservation
  readonly task: Task | null
  readonly mergeQueueIndex: number
  readonly now: IsoTime
  readonly utcOffset: number
  readonly contextText: string
}): ReactElement {
  return (
    <div className="cwl-dag-kvs">
      <div className="cwl-dag-kv">
        <span className="cwl-dag-kv-label">开工</span>
        <span className="cwl-dag-kv-val">
          {current.dispatchedAt === null
            ? '—'
            : `${formatClock(current.dispatchedAt, utcOffset)} · 已用 ${formatMinutes(current.activeMinutes)} / 估 ${formatMinutes(current.estimateMinutes)}`}
        </span>
      </div>
      <div className="cwl-dag-kv">
        <span className="cwl-dag-kv-label">心跳</span>
        <span className="cwl-dag-kv-val">{relativeUpdate(current.lastProgressAt, now)}</span>
      </div>
      <div className="cwl-dag-kv">
        <span className="cwl-dag-kv-label">上下文</span>
        <span className="cwl-dag-kv-val">{contextText}</span>
      </div>
      <div className="cwl-dag-kv">
        <span className="cwl-dag-kv-label">本任务 token</span>
        <span className="cwl-dag-kv-val">
          {formatTokens(current.tokens)} / {formatTokens(current.estimateTokens)}
        </span>
      </div>
      {mergeQueueIndex >= 0 ? (
        <div className="cwl-dag-kv">
          <span className="cwl-dag-kv-label">合并队列</span>
          <span className="cwl-dag-kv-val">
            第 {mergeQueueIndex + 1} 位{task?.contract.reviewPolicy === 'none' ? '' : ' · 评审已通过'}
          </span>
        </div>
      ) : null}
    </div>
  )
}

function DagDetailDeps({
  preds,
  succs,
  onSelect,
}: {
  readonly preds: readonly string[]
  readonly succs: readonly string[]
  readonly onSelect: (taskId: string) => void
}): ReactElement {
  return (
    <div className="cwl-dag-deps">
      {preds.length === 0 && succs.length === 0 ? (
        <span className="cwl-dag-hint">无</span>
      ) : (
        <>
          {preds.map((id) => (
            <button key={`p-${id}`} type="button" className="cwl-dag-dep-chip" onClick={() => onSelect(id)}>
              ← {id}
            </button>
          ))}
          {succs.map((id) => (
            <button key={`s-${id}`} type="button" className="cwl-dag-dep-chip" onClick={() => onSelect(id)}>
              → {id}
            </button>
          ))}
        </>
      )}
    </div>
  )
}

function DagDetailFooter({
  doc,
  inbox,
  title,
  onFocusInbox,
}: {
  readonly doc: string | null
  readonly inbox: InboxItem | null
  readonly title: string
  readonly onFocusInbox?: (itemId: string) => void
}): ReactElement | null {
  if (doc === null && (inbox === null || onFocusInbox === undefined)) return null
  return (
    <div className="cwl-dag-footer-links">
      {doc === null ? null : (
        <button
          type="button"
          className="cwl-dag-footer-link"
          data-testid="dag-open-document"
          onClick={() => openDocument(doc, title)}
        >
          契约（工作项）
        </button>
      )}
      {inbox !== null && onFocusInbox !== undefined ? (
        <button
          type="button"
          className="cwl-dag-footer-link"
          data-testid="dag-open-inbox"
          onClick={() => onFocusInbox(inbox.itemId)}
        >
          去收件箱
        </button>
      ) : null}
    </div>
  )
}

function DagDetail(props: DagDetailProps): ReactElement {
  const { current, display, diff, preds, succs, pct, doc, inbox, task, mergeQueueIndex } = props
  const { now, utcOffset, subtitle, contextText, onSelect, onClose, onFocusInbox } = props
  return (
    <aside className="cwl-dag-detail-pane" data-testid="dag-detail" aria-label="选中任务">
      <DagDetailHeader current={current} display={display} diff={diff} onClose={onClose} />
      {subtitle !== '' ? (
        <div className="cwl-dag-detail-sub">{subtitle}</div>
      ) : null}
      {pct !== null ? (
        <div className="cwl-dag-progress-track">
          <div className="cwl-dag-progress-fill" style={{ width: `${pct}%` }} />
        </div>
      ) : null}
      <DagDetailKvs
        current={current}
        task={task}
        mergeQueueIndex={mergeQueueIndex}
        now={now}
        utcOffset={utcOffset}
        contextText={contextText}
      />
      <div className="cwl-dag-section-label">依赖</div>
      <DagDetailDeps preds={preds} succs={succs} onSelect={onSelect} />
      <div className="cwl-dag-kvs-extra">
        <div className="cwl-dag-kv">
          <span className="cwl-dag-kv-label">会话</span>
          <span className="cwl-dag-kv-val">{current.sessionId ?? '—'}</span>
        </div>
        <div className="cwl-dag-kv">
          <span className="cwl-dag-kv-label">完成</span>
          <span className="cwl-dag-kv-val">{formatClock(current.finishedAt, utcOffset)}</span>
        </div>
        <div className="cwl-dag-kv">
          <span className="cwl-dag-kv-label">派发</span>
          <span className="cwl-dag-kv-val">{current.attempts} 次</span>
        </div>
      </div>
      <DagDetailFooter doc={doc} inbox={inbox} title={current.title} onFocusInbox={onFocusInbox} />
    </aside>
  )
}

interface DagDimensions {
  readonly nodeW: number
  readonly nodeH: number
  readonly colStride: number
  readonly xOffset: number
  readonly laneTop: number
  readonly laneBottom: number
  readonly subrowGap: number
  readonly laneGap: number
  readonly minLaneW: number
}

const NORMAL_DIMENSIONS: DagDimensions = {
  nodeW: NODE_W,
  nodeH: NODE_H,
  colStride: COL_STRIDE,
  xOffset: NODE_X_OFFSET,
  laneTop: LANE_TOP_PAD,
  laneBottom: LANE_BOTTOM_PAD,
  subrowGap: SUBROW_GAP,
  laneGap: LANE_GAP,
  minLaneW: MIN_LANE_W,
}

function dagDimensions(compact: boolean): DagDimensions {
  return compact ? COMPACT : NORMAL_DIMENSIONS
}

interface DagFit {
  readonly baseGraphW: number
  readonly sideDetail: boolean
  readonly fitLaneW: number
  readonly fitColStride: number
}

/** 紧凑模式随容器变宽：列距与泳道拉开（节点与字号不变）；点了任务且放得下时，详情放右侧，否则放下方。 */
function dagFit(
  compact: boolean,
  layers: number,
  selected: string | null,
  bodyWidth: number,
  dims: DagDimensions,
): DagFit {
  const baseGraphW = Math.max(
    dims.minLaneW,
    layers * dims.colStride - (dims.colStride - dims.nodeW - dims.xOffset * 2),
  )
  const sideDetail = compact && selected !== null && bodyWidth >= baseGraphW + DETAIL_W + DETAIL_GAP
  const availableW = compact ? (sideDetail ? bodyWidth - DETAIL_W - DETAIL_GAP : bodyWidth) : 0
  // 只多出一点点（设计稿那个尺寸）时保持原样，空白超过 8% 才拉开。
  const roomW = availableW > baseGraphW * 1.08 ? availableW : baseGraphW
  const fitLaneW = Math.max(dims.minLaneW, roomW)
  const fitColStride = !compact || layers < 2
    ? dims.colStride
    : Math.min(
        dims.colStride * 1.8,
        Math.max(dims.colStride, (roomW - dims.nodeW - dims.xOffset * 2) / (layers - 1)),
      )
  return { baseGraphW, sideDetail, fitLaneW, fitColStride }
}

/** 紧凑模式默认选中合并队列第一个任务（Main 画板的 T2 摘要条），不靠 scene 改行为。 */
function defaultActiveTaskId(
  compact: boolean,
  timeline: PlanViewData['timeline'],
  tasks: readonly Task[],
): string | null {
  if (!compact) return null
  const queued = timeline?.mergeQueue[0]
  if (queued !== undefined) return queued
  return tasks.find((task) => taskRunning(task.status))?.taskId ?? null
}

interface DagCurrentDetail {
  readonly task: Task | null
  readonly doc: string | null
  readonly inbox: InboxItem | null
  readonly display: TaskListDisplay | null
  readonly topic: TopicView | null
  readonly diff: NodeDiff | null
  readonly preds: readonly string[]
  readonly succs: readonly string[]
  readonly pct: number | null
  readonly mergeQueueIndex: number
  readonly subtitle: string
  readonly contextText: string
}

const EMPTY_DETAIL: DagCurrentDetail = {
  task: null,
  doc: null,
  inbox: null,
  display: null,
  topic: null,
  diff: null,
  preds: [],
  succs: [],
  pct: null,
  mergeQueueIndex: -1,
  subtitle: '',
  contextText: '—',
}

function mergeQueueIndexOf(current: TaskObservation, tasks: readonly Task[]): number {
  if (current.status !== 'merge_ready') return -1
  return tasks.filter((task) => task.status === 'merge_ready').findIndex((task) => task.taskId === current.taskId)
}

function currentDetailOf(
  current: TaskObservation | null,
  tasks: readonly Task[],
  preds: ReadonlyMap<string, readonly { readonly taskId: string }[]>,
  succs: ReadonlyMap<string, readonly string[]>,
  pendingInboxByTask: PlanViewData['pendingInboxByTask'],
  topics: PlanViewData['topicByFeature'],
  shown: PatchOverlay | null,
  criticalSet: ReadonlySet<string>,
  softTokens: number,
): DagCurrentDetail {
  if (current === null) return EMPTY_DETAIL
  const task = tasks.find((candidate) => candidate.taskId === current.taskId) ?? null
  const inbox = pendingInboxByTask.get(current.taskId) ?? null
  const topic = topics.get(current.featureId) ?? null
  return {
    task,
    doc: task?.documentId ?? null,
    inbox,
    display: taskListDisplay(current.status, inbox),
    topic: topics.get(current.featureId) ?? null,
    diff: shown?.nodes.get(current.taskId) ?? null,
    preds: (preds.get(current.taskId) ?? []).map((predecessor) => predecessor.taskId),
    succs: succs.get(current.taskId) ?? [],
    pct: progressPercent(current),
    mergeQueueIndex: mergeQueueIndexOf(current, tasks),
    subtitle: detailSubtitle(current, topic, criticalSet),
    contextText: contextTextOf(topic, softTokens),
  }
}

function overlayFor(
  features: readonly Feature[],
  tasks: readonly Task[],
  proposal: PatchProposal | null,
): PatchOverlay | null {
  return proposal === null ? null : patchOverlay(features, tasks, proposal)
}

function shownOverlay(previewOn: boolean, overlay: PatchOverlay | null): PatchOverlay | null {
  return previewOn ? overlay : null
}

function observationsOf(
  observation: PlanViewData['observation'],
  tasks: readonly Task[],
): Map<string, TaskObservation> {
  const map = new Map(observation.tasks.map((item) => [item.taskId, item]))
  for (const task of tasks) {
    if (map.has(task.taskId)) continue
    map.set(task.taskId, {
      taskId: task.taskId,
      featureId: task.featureId,
      title: task.title,
      status: task.status,
      attempts: task.attempts,
      sessionId: null,
      topicId: null,
      dispatchedAt: null,
      finishedAt: null,
      lastProgressAt: null,
      activeMinutes: null,
      tokens: null,
      estimateTokens: task.contract.estimate.tokens,
      estimateMinutes: taskEstimateMinutes(task.contract.estimate),
    })
  }
  return map
}

function successorsOf(
  tasks: readonly Task[],
  predecessors: ReadonlyMap<string, readonly { readonly taskId: string }[]>,
): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const task of tasks) {
    for (const predecessor of predecessors.get(task.taskId) ?? []) {
      const list = map.get(predecessor.taskId) ?? []
      list.push(task.taskId)
      map.set(predecessor.taskId, list)
    }
  }
  return map
}

function criticalEdgesOf(path: readonly string[]): Set<string> {
  const set = new Set<string>()
  for (let index = 0; index + 1 < path.length; index += 1) {
    set.add(`${path[index]}->${path[index + 1]}`)
  }
  return set
}

function drawnEdgesOf(shown: PatchOverlay | null, layoutEdges: DagLayout['edges']): PatchOverlay['edges'] {
  return shown?.edges ?? layoutEdges.map((edge) => ({ ...edge, diff: 'kept' as const }))
}

function linkedOf(selected: string | null, edges: PatchOverlay['edges']): Set<string> | null {
  if (selected === null) return null
  const set = new Set<string>([selected])
  for (const edge of edges) {
    if (edge.from === selected) set.add(edge.to)
    if (edge.to === selected) set.add(edge.from)
  }
  return set
}

function selectedObservation(
  selected: string | null,
  activeTaskId: string | null,
  observations: ReadonlyMap<string, TaskObservation>,
): TaskObservation | null {
  const currentTaskId = selected ?? activeTaskId
  return currentTaskId === null ? null : (observations.get(currentTaskId) ?? null)
}

function handleDagKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  selected: string | null,
  onClear: () => void,
): void {
  if (event.key !== 'Escape' || selected === null) return
  event.stopPropagation()
  onClear()
}

function selectTaskNode(node: { readonly type?: string; readonly id: string }, onSelect: (id: string) => void): void {
  if (node.type === 'task') onSelect(node.id)
}

function selectTaskFromNodes(
  nodes: readonly { readonly type?: string; readonly id: string }[],
  onSelect: (id: string) => void,
): void {
  const task = nodes.find((node) => node.type === 'task')
  if (task !== undefined) onSelect(task.id)
}

function zoomViewport(previous: Viewport, delta: number, clientWidth: number | null, viewHeight: number): Viewport {
  const nextZoom = Math.min(1.5, Math.max(0.4, Math.round((previous.zoom + delta) * 100) / 100))
  if (clientWidth === null) return { ...previous, zoom: nextZoom }
  const cx = clientWidth / 2
  const cy = viewHeight / 2
  const ratio = nextZoom / previous.zoom
  return {
    x: cx - (cx - previous.x) * ratio,
    y: cy - (cy - previous.y) * ratio,
    zoom: nextZoom,
  }
}

interface FittedCanvas {
  readonly viewport: Viewport
  readonly narrow: boolean
}

function fitViewport(
  clientWidth: number,
  graphW: number,
  graphH: number,
  baseHeight: number,
): FittedCanvas | null {
  if (clientWidth === 0) return null
  const narrow = clientWidth < 380
  const viewH = narrow ? Math.min(220, baseHeight) : baseHeight
  const rawZoom = Math.min(1, clientWidth / graphW, viewH / graphH)
  const zoom = narrow ? Math.max(0.6, rawZoom) : rawZoom
  const x = graphW * zoom <= clientWidth ? (clientWidth - graphW * zoom) / 2 : 0
  const y = graphH * zoom <= viewH ? (viewH - graphH * zoom) / 2 : 0
  return { viewport: { x, y, zoom }, narrow }
}

function observeWidth(
  element: HTMLElement | null,
  compact: boolean,
  onWidth: (width: number) => void,
): (() => void) | undefined {
  if (element === null || !compact) return undefined
  const measure = (): void => onWidth(element.clientWidth)
  const observer = new ResizeObserver(measure)
  observer.observe(element)
  return () => observer.disconnect()
}

function observeResize(element: HTMLElement, onChange: () => void): () => void {
  const observer = new ResizeObserver(onChange)
  observer.observe(element)
  return () => observer.disconnect()
}

interface DagSidePanelProps {
  readonly compact: boolean
  readonly selected: string | null
  readonly current: TaskObservation | null
  readonly detail: DagCurrentDetail
  readonly preview: PatchOverlay | null
  readonly now: IsoTime
  readonly utcOffset: number
  readonly onSelect: (taskId: string) => void
  readonly onClose: () => void
  readonly onFocusInbox?: (itemId: string) => void
}

function focusSelection(focusNonce: number, focusTaskId: string | null, onFocus: (id: string) => void): void {
  if (focusNonce > 0 && focusTaskId !== null) onFocus(focusTaskId)
}

function graphInputsOf(
  shown: PatchOverlay | null,
  data: PlanViewData,
): { readonly features: readonly Feature[]; readonly tasks: readonly Task[] } {
  return {
    features: shown?.features ?? data.features,
    tasks: shown?.tasks ?? data.tasks,
  }
}

function currentTaskIdOf(current: TaskObservation | null): string | null {
  return current === null ? null : current.taskId
}

function canvasHeight(narrow: boolean, baseHeight: number): number {
  return narrow ? Math.min(220, baseHeight) : baseHeight
}

function canvasStyleOf(compact: boolean, graphW: number, height: number): CSSProperties {
  return compact ? { width: graphW, height } : { height }
}

function flagAttr(on: boolean): 'true' | undefined {
  return on ? 'true' : undefined
}

function headerFor(
  headerSlot: HTMLDivElement | null,
  toolbar: ReactElement,
): ReactElement | ReturnType<typeof createPortal> {
  return headerSlot === null ? toolbar : createPortal(toolbar, headerSlot)
}

function canvasWidth(element: HTMLDivElement | null): number | null {
  return element === null ? null : element.clientWidth
}

function applyFit(
  element: HTMLDivElement | null,
  graphW: number,
  graphH: number,
  baseHeight: number,
  setNarrow: (narrow: boolean) => void,
  setViewport: (viewport: Viewport) => void,
): void {
  if (element === null) return
  const fitted = fitViewport(element.clientWidth, graphW, graphH, baseHeight)
  if (fitted === null) return
  setNarrow(fitted.narrow)
  setViewport(fitted.viewport)
}

function observeCanvas(element: HTMLDivElement | null, onChange: () => void): (() => void) | undefined {
  if (element === null) return undefined
  onChange()
  return observeResize(element, onChange)
}

function DagSidePanel(props: DagSidePanelProps): ReactElement {
  const { compact, selected, current, detail, preview, now, utcOffset } = props
  const { onSelect, onClose, onFocusInbox } = props
  if (compact && selected === null && current !== null && detail.display !== null) {
    return (
      <DagSummary
        current={current}
        topic={detail.topic}
        doc={detail.doc}
        mergeQueueIndex={detail.mergeQueueIndex}
        now={now}
      />
    )
  }
  if (current === null || detail.display === null) return <DagDetailEmpty preview={preview !== null} />
  return (
    <DagDetail
      current={current}
      display={detail.display}
      topic={detail.topic}
      diff={detail.diff}
      preds={detail.preds}
      succs={detail.succs}
      pct={detail.pct}
      doc={detail.doc}
      inbox={detail.inbox}
      task={detail.task}
      mergeQueueIndex={detail.mergeQueueIndex}
      now={now}
      utcOffset={utcOffset}
      subtitle={detail.subtitle}
      contextText={detail.contextText}
      onSelect={onSelect}
      onClose={onClose}
      onFocusInbox={onFocusInbox}
    />
  )
}

interface DagSelectionState {
  readonly selected: string | null
  readonly setSelected: Dispatch<SetStateAction<string | null>>
  readonly previewOn: boolean
  readonly setPreviewOn: Dispatch<SetStateAction<boolean>>
  readonly highlightCritical: boolean
  readonly setHighlightCritical: Dispatch<SetStateAction<boolean>>
}

function useDagSelection(focusTaskId: string | null, focusNonce: number): DagSelectionState {
  const [selected, setSelected] = useState<string | null>(null)
  const [previewOn, setPreviewOn] = useState(false)
  const [highlightCritical, setHighlightCritical] = useState(true)
  useEffect(() => focusSelection(focusNonce, focusTaskId, setSelected), [focusTaskId, focusNonce])
  return { selected, setSelected, previewOn, setPreviewOn, highlightCritical, setHighlightCritical }
}

interface DagInputs {
  readonly overlay: PatchOverlay | null
  readonly shown: PatchOverlay | null
  readonly features: readonly Feature[]
  readonly tasks: readonly Task[]
  readonly layout: DagLayout
  readonly preds: ReturnType<typeof taskPredecessors>
  readonly succs: Map<string, string[]>
  readonly criticalSet: ReadonlySet<string>
  readonly criticalEdges: ReadonlySet<string>
  readonly observations: Map<string, TaskObservation>
  readonly runParams: ReturnType<typeof effectiveRunParams>['params']
}

function useDagInputs(data: PlanViewData, previewOn: boolean): DagInputs {
  const { proposal } = data
  const overlay = useMemo(
    () => overlayFor(data.features, data.tasks, proposal),
    [data.features, data.tasks, proposal],
  )
  const shown = shownOverlay(previewOn, overlay)
  const { features, tasks } = graphInputsOf(shown, data)
  const layout = useMemo(() => dagLayout({ features, tasks }), [features, tasks])
  const preds = useMemo(() => taskPredecessors({ features, tasks }), [features, tasks])
  const succs = useMemo(() => successorsOf(tasks, preds), [preds, tasks])
  const criticalSet = useMemo(() => new Set(data.criticalPath), [data.criticalPath])
  const criticalEdges = useMemo(() => criticalEdgesOf(data.criticalPath), [data.criticalPath])
  const observations = useMemo(() => observationsOf(data.observation, tasks), [data.observation, tasks])
  const runParams = useMemo(() => effectiveRunParams(DEFAULT_RUN_PARAMS, data.plan).params, [data.plan])
  return {
    overlay,
    shown,
    features,
    tasks,
    layout,
    preds,
    succs,
    criticalSet,
    criticalEdges,
    observations,
    runParams,
  }
}

interface DagCanvasState {
  readonly canvasRef: MutableRefObject<HTMLDivElement | null>
  readonly bodyRef: MutableRefObject<HTMLDivElement | null>
  readonly viewport: Viewport
  readonly setViewport: Dispatch<SetStateAction<Viewport>>
  readonly narrowCanvas: boolean
  readonly setNarrowCanvas: Dispatch<SetStateAction<boolean>>
  readonly bodyWidth: number
}

function useDagCanvasState(compact: boolean): DagCanvasState {
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState<Viewport>({ x: 0, y: 0, zoom: 1 })
  const [narrowCanvas, setNarrowCanvas] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const [bodyWidth, setBodyWidth] = useState(0)
  useEffect(() => observeWidth(bodyRef.current, compact, setBodyWidth), [compact])
  return { canvasRef, bodyRef, viewport, setViewport, narrowCanvas, setNarrowCanvas, bodyWidth }
}

interface DagRenderArgs {
  readonly data: PlanViewData
  readonly inputs: DagInputs
  readonly selected: string | null
  readonly current: TaskObservation | null
  readonly currentTaskId: string | null
  readonly compact: boolean
  readonly highlightCritical: boolean
  readonly dims: DagDimensions
  readonly bodyWidth: number
}

interface DagRender {
  readonly nodes: DagFlowNode[]
  readonly edges: Edge[]
  readonly graphW: number
  readonly graphH: number
  readonly baseHeight: number
  readonly sideDetail: boolean
  readonly detail: DagCurrentDetail
}

function useDagRender(args: DagRenderArgs): DagRender {
  const { data, inputs, selected, current, currentTaskId, compact, highlightCritical, dims, bodyWidth } = args
  const fit = dagFit(compact, inputs.layout.layers, selected, bodyWidth, dims)
  const { sideDetail, fitLaneW, fitColStride } = fit
  const nodeHandles = useMemo(() => [
    { type: 'target' as const, position: Position.Left, x: 0, y: dims.nodeH / 2, width: 1, height: 1 },
    { type: 'source' as const, position: Position.Right, x: dims.nodeW - 1, y: dims.nodeH / 2, width: 1, height: 1 },
  ], [dims.nodeH, dims.nodeW])
  const drawnEdges = useMemo(() => drawnEdgesOf(inputs.shown, inputs.layout.edges), [inputs.shown, inputs.layout.edges])
  const linked = useMemo(() => linkedOf(selected, drawnEdges), [drawnEdges, selected])
  const { laneNodes, taskPositions, graphW, graphH } = useMemo(
    () => buildLaneLayout({
      features: inputs.features,
      layout: inputs.layout,
      succs: inputs.succs,
      topics: data.topicByFeature,
      compact,
      fitLaneW,
      fitColStride,
      dims,
    }),
    [inputs.features, inputs.layout, inputs.succs, data.topicByFeature, compact, fitLaneW, fitColStride, dims],
  )
  const taskNodes = buildTaskNodes(inputs.layout.nodes, {
    observations: inputs.observations,
    positions: taskPositions,
    pendingInboxByTask: data.pendingInboxByTask,
    topics: data.topicByFeature,
    now: data.now,
    shown: inputs.shown,
    highlightCritical,
    criticalSet: inputs.criticalSet,
    linked,
    compact,
    selected,
    currentTaskId,
    nodeW: dims.nodeW,
    nodeH: dims.nodeH,
    handles: nodeHandles,
  })
  const edges = buildEdges(drawnEdges, highlightCritical, inputs.criticalEdges, compact)
  const detail = currentDetailOf(
    current,
    inputs.tasks,
    inputs.preds,
    inputs.succs,
    data.pendingInboxByTask,
    data.topicByFeature,
    inputs.shown,
    inputs.criticalSet,
    inputs.runParams.rotation.softTokens,
  )
  return {
    nodes: [...laneNodes, ...taskNodes],
    edges,
    graphW,
    graphH,
    baseHeight: Math.min(440, Math.max(160, graphH)),
    sideDetail,
    detail,
  }
}

function useDagFit(canvas: DagCanvasState, graphW: number, graphH: number, baseHeight: number): {
  readonly fitGraph: () => void
  readonly height: number
} {
  const { canvasRef, setNarrowCanvas, setViewport, narrowCanvas } = canvas
  const fitGraph = useCallback((): void => {
    applyFit(canvasRef.current, graphW, graphH, baseHeight, setNarrowCanvas, setViewport)
  }, [canvasRef, graphW, graphH, baseHeight, setNarrowCanvas, setViewport])
  useEffect(() => observeCanvas(canvasRef.current, fitGraph), [canvasRef, fitGraph])
  return { fitGraph, height: canvasHeight(narrowCanvas, baseHeight) }
}

export function PlanDag({
  data,
  onResolveInbox,
  focusTaskId = null,
  focusNonce = 0,
  onFocusInbox,
  headerSlot = null,
  compact = false,
}: PlanDagProps): ReactElement {
  const dims = dagDimensions(compact)
  const selection = useDagSelection(focusTaskId, focusNonce)
  const inputs = useDagInputs(data, selection.previewOn)
  const canvas = useDagCanvasState(compact)
  const activeTaskId = defaultActiveTaskId(compact, data.timeline, inputs.tasks)
  const current = selectedObservation(selection.selected, activeTaskId, inputs.observations)
  const render = useDagRender({
    data,
    inputs,
    selected: selection.selected,
    current,
    currentTaskId: currentTaskIdOf(current),
    compact,
    highlightCritical: selection.highlightCritical,
    dims,
    bodyWidth: canvas.bodyWidth,
  })
  const { fitGraph, height } = useDagFit(canvas, render.graphW, render.graphH, render.baseHeight)
  const { selected, setSelected, previewOn, setPreviewOn, highlightCritical, setHighlightCritical } = selection
  const { proposal } = data

  if (inputs.layout.nodes.length === 0) {
    return (
      <div className="cwl-dag" data-testid="plan-dag">
        <p className="cwl-dag-hint">这个计划还没有任务。</p>
      </div>
    )
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    handleDagKeyDown(event, selected, () => setSelected(null))
  }

  const toolbar = (
    <DagToolbar
      highlightCritical={highlightCritical}
      onToggleCritical={() => setHighlightCritical((on) => !on)}
      criticalPath={data.criticalPath}
      estimatedFinishAt={data.estimatedFinishAt}
      utcOffset={inputs.runParams.utcOffsetMinutes}
      proposal={proposal}
      previewOn={previewOn}
      onTogglePreview={() => setPreviewOn((on) => !on)}
      viewport={canvas.viewport}
      onZoom={(delta) => {
        canvas.setViewport((previous) => zoomViewport(previous, delta, canvasWidth(canvas.canvasRef.current), height))
      }}
      onFit={fitGraph}
    />
  )

  return (
    <div className="cwl-dag" data-testid="plan-dag" data-compact={flagAttr(compact)} onKeyDown={onKeyDown}>
      {headerFor(headerSlot, toolbar)}
      <DagPatchBar
        previewOn={previewOn}
        proposal={proposal}
        overlay={inputs.overlay}
        onToggle={() => setPreviewOn((on) => !on)}
        onResolveInbox={onResolveInbox}
      />
      <div className="cwl-dag-body" ref={canvas.bodyRef} data-side={flagAttr(render.sideDetail)}>
        <div className="cwl-dag-main">
          <div
            className="cwl-dag-canvas"
            style={canvasStyleOf(compact, render.graphW, height)}
            data-testid="dag-canvas"
            ref={canvas.canvasRef}
          >
            <ReactFlow<DagFlowNode, Edge>
              nodes={render.nodes}
              edges={render.edges}
              nodeTypes={NODE_TYPES}
              nodesDraggable={false}
              nodesConnectable={false}
              elementsSelectable
              edgesFocusable={false}
              viewport={canvas.viewport}
              onViewportChange={canvas.setViewport}
              minZoom={0.4}
              maxZoom={1.5}
              zoomOnScroll={false}
              panOnScroll
              preventScrolling={false}
              proOptions={{ hideAttribution: true }}
              onNodeClick={(_event, node) => selectTaskNode(node, setSelected)}
              onPaneClick={() => setSelected(null)}
              onSelectionChange={({ nodes: picked }) => selectTaskFromNodes(picked, setSelected)}
            />
          </div>
          <DagLegend compact={compact} />
        </div>
        <DagSidePanel
          compact={compact}
          selected={selected}
          current={current}
          detail={render.detail}
          preview={inputs.shown}
          now={data.now}
          utcOffset={inputs.runParams.utcOffsetMinutes}
          onSelect={setSelected}
          onClose={() => setSelected(null)}
          onFocusInbox={onFocusInbox}
        />
      </div>
    </div>
  )
}
