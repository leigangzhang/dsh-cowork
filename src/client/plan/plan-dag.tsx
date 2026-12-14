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
import { patchOverlay, type NodeDiff, type PatchOverlay } from './patch-preview.ts'
import { ensurePlanDagStyles } from './plan-dag-styles.ts'

import {
  formatMinutes,
  taskListDisplay,
  taskRunning,
  TASK_STATUS_LABEL,
  type PlanViewData,
  type TaskListDisplay,
} from './plan-view-data.ts'
import {
  DIFF_LABEL,
  DagDetail,
  DagDetailEmpty,
  DagLegend,
  DagPatchBar,
  DagSummary,
  DagToolbar,
} from './plan-dag-panels.tsx'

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

type StatusIconShape = 'done' | 'accent' | 'danger' | 'warn' | 'idle'

const STATUS_ICON_BY_TONE: Readonly<Record<TaskListDisplay['tone'], StatusIconShape>> = {
  ok: 'idle',
  neutral: 'idle',
  accent: 'accent',
  model: 'danger',
  danger: 'danger',
  warn: 'warn',
}

const STATUS_ICON_CONTENT: Readonly<Record<StatusIconShape, ReactElement>> = {
  done: (
    <>
      <circle cx="12" cy="12" r="10" fill="var(--cwk-success)" />
      <path d="M7 12.5l3 3 7-7" stroke="var(--cwk-surface)" strokeWidth="2.4" fill="none" strokeLinecap="round" />
    </>
  ),
  accent: (
    <>
      <circle cx="12" cy="12" r="9" stroke="var(--cwk-accentSoft)" strokeWidth="3" fill="none" />
      <path d="M12 3a9 9 0 0 1 9 9" stroke="var(--cwk-accent)" strokeWidth="3" fill="none" strokeLinecap="round" />
    </>
  ),
  danger: (
    <>
      <circle cx="12" cy="12" r="10" fill="var(--cwk-danger)" />
      <path d="M12 7v6M12 16.5v.5" stroke="var(--cwk-surface)" strokeWidth="2.4" strokeLinecap="round" />
    </>
  ),
  warn: (
    <>
      <circle cx="12" cy="12" r="10" fill="var(--cwk-warn)" />
      <path d="M12 7v5l3 2" stroke="var(--cwk-surface)" strokeWidth="2.2" fill="none" strokeLinecap="round" />
    </>
  ),
  idle: <circle cx="12" cy="12" r="9" stroke="var(--cwk-soft)" strokeWidth="2" strokeDasharray="3 3" fill="none" />,
}

function statusIconShape(status: TaskStatus, tone: TaskListDisplay['tone']): StatusIconShape {
  if (status === 'done') return 'done'
  return STATUS_ICON_BY_TONE[tone]
}

function StatusIcon({
  status,
  tone,
  size = 16,
}: {
  readonly status: TaskStatus
  readonly tone: TaskListDisplay['tone']
  readonly size?: number
}): ReactElement {
  return (
    <svg className="cwl-dag-node-icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      {STATUS_ICON_CONTENT[statusIconShape(status, tone)]}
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

type MetaTone = 'neutral' | 'accent' | 'danger' | 'warn'

const META_TONE_BY_DISPLAY: Readonly<Record<TaskListDisplay['tone'] | 'running', MetaTone>> = {
  running: 'accent',
  danger: 'danger',
  warn: 'warn',
  ok: 'neutral',
  accent: 'neutral',
  model: 'neutral',
  neutral: 'neutral',
}

function metaToneOf(diff: NodeDiff | null, display: TaskListDisplay): MetaTone {
  if (diff !== null) return 'neutral'
  return META_TONE_BY_DISPLAY[display.running ? 'running' : display.tone]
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

function queuedStatus(status: TaskStatus): boolean {
  return status === 'pending' || status === 'ready'
}

function diffAttr(diff: NodeDiff | null): string | undefined {
  return diff ?? undefined
}

function iconSize(compact: boolean): number {
  return compact ? 14 : 16
}

function TaskNodeView({ data, selected }: NodeProps<TaskNode>): ReactElement {
  const { obs, display, metaText, progressPct } = data
  const metaTone = metaToneOf(data.diff, display)
  const barStyle = nodeBarStyle(display, progressPct, data.diff)

  return (
    <div
      className="cwl-dag-node"
      style={barStyle}
      data-testid={`dag-node-${obs.taskId}`}
      data-status={obs.status}
      data-tone={display.tone}
      data-queued={flagAttr(queuedStatus(obs.status))}
      data-selected={flagAttr(selected)}
      data-current={flagAttr(data.current)}
      data-compact={flagAttr(data.compact)}
      data-dim={flagAttr(data.dim)}
      data-diff={diffAttr(data.diff)}
      data-critical={flagAttr(data.critical)}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} className="cwl-dag-handle" />
      <StatusIcon status={obs.status} tone={display.tone} size={iconSize(data.compact)} />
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

function minSuccessorLayer(
  next: readonly string[],
  layerByTask: ReadonlyMap<string, number>,
): number {
  let min = Infinity
  for (const id of next) {
    const layer = layerByTask.get(id)
    if (layer !== undefined && layer < min) min = layer
  }
  return min
}

function nodeSuccessors(
  node: DagLayoutNode,
  succs: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  return succs.get(node.taskId) ?? []
}

/** 无前驱且所有后继都在第 2 层的根节点右移一列，贴近其后继并与同汇合点的兄弟前驱对齐。 */
function columnOfNode(
  node: DagLayoutNode,
  succs: ReadonlyMap<string, readonly string[]>,
  layerByTask: ReadonlyMap<string, number>,
): number {
  if (node.layer !== 0) return node.layer
  const next = nodeSuccessors(node, succs)
  if (next.length === 0) return 0
  return minSuccessorLayer(next, layerByTask) === 2 ? 1 : 0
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

function maxRowsOf(byCol: ReadonlyMap<number, string[]>): number {
  let maxRows = 1
  for (const list of byCol.values()) {
    if (list.length > maxRows) maxRows = list.length
  }
  return maxRows
}

function lanePositionsOf(
  byCol: ReadonlyMap<number, string[]>,
  cursorY: number,
  fitColStride: number,
  dims: DagDimensions,
): Array<readonly [string, { x: number; y: number }]> {
  const positions: Array<readonly [string, { x: number; y: number }]> = []
  for (const [col, taskIds] of byCol.entries()) {
    taskIds.forEach((taskId, rowIndex) => {
      positions.push([taskId, {
        x: dims.xOffset + col * fitColStride,
        y: cursorY + dims.laneTop + rowIndex * (dims.nodeH + dims.subrowGap),
      }])
    })
  }
  return positions
}

function laneTitleOf(titles: ReadonlyMap<FeatureId, string>, fid: FeatureId): string {
  return titles.get(fid) ?? fid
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
  const maxRows = maxRowsOf(byCol)
  const laneH = dims.laneTop + maxRows * dims.nodeH + (maxRows - 1) * dims.subrowGap + dims.laneBottom
  const title = laneTitleOf(titles, fid)
  const positions = lanePositionsOf(byCol, cursorY, fitColStride, dims)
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

function lastProgressOrInbox(
  obs: TaskObservation,
  pendingInbox: InboxItem | null,
): IsoTime | null {
  return obs.lastProgressAt ?? pendingInbox?.createdAt ?? null
}

function suspectIdleFrom(
  obs: TaskObservation,
  ctx: TaskNodeContext,
  featureId: FeatureId,
  pendingInbox: InboxItem | null,
): IsoTime | null {
  const suspectSince = ctx.topics.get(featureId)?.sessionStateSince
  return suspectSince ?? lastProgressOrInbox(obs, pendingInbox)
}

function idleMinutesOf(
  obs: TaskObservation,
  ctx: TaskNodeContext,
  idleFrom: IsoTime | null,
): number | null {
  if (idleFrom === null) return obs.activeMinutes
  return Math.max(0, Math.round((Date.parse(ctx.now) - Date.parse(idleFrom)) / 60_000))
}

function metaSeparator(compact: boolean): string {
  return compact ? ' ' : ' · '
}

function suspectMetaText(
  obs: TaskObservation,
  display: TaskListDisplay,
  ctx: TaskNodeContext,
  featureId: FeatureId,
  pendingInbox: InboxItem | null,
): string {
  const idleFrom = suspectIdleFrom(obs, ctx, featureId, pendingInbox)
  const idleMin = idleMinutesOf(obs, ctx, idleFrom)
  if (idleMin === null) return display.label
  return `${display.label}${metaSeparator(ctx.compact)}${formatMinutes(idleMin)}`
}

function doneMetaText(
  obs: TaskObservation,
  display: TaskListDisplay,
  ctx: TaskNodeContext,
): string {
  return ctx.compact ? display.label : `${display.label} · ${formatMinutes(obs.activeMinutes)}`
}

function runningMetaText(display: TaskListDisplay, pct: number | null): string {
  return pct === null ? display.label : `${display.label} · ${pct}%`
}

function queuedMetaText(
  obs: TaskObservation,
  display: TaskListDisplay,
  ctx: TaskNodeContext,
): string {
  return ctx.compact ? display.label : `${display.label} · 约 ${formatMinutes(obs.estimateMinutes)}`
}

function statusMetaText(
  obs: TaskObservation,
  display: TaskListDisplay,
  pct: number | null,
  ctx: TaskNodeContext,
  featureId: FeatureId,
  pendingInbox: InboxItem | null,
): string {
  if (display.running) return runningMetaText(display, pct)
  if (obs.status === 'suspect') return suspectMetaText(obs, display, ctx, featureId, pendingInbox)
  if (queuedStatus(obs.status)) return queuedMetaText(obs, display, ctx)
  return display.label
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
  if (obs.status === 'done') return doneMetaText(obs, display, ctx)
  return statusMetaText(obs, display, pct, ctx, featureId, pendingInbox)
}

function pendingInboxOf(ctx: TaskNodeContext, taskId: string): InboxItem | null {
  return ctx.pendingInboxByTask.get(taskId) ?? null
}

function nodeDiffOf(ctx: TaskNodeContext, taskId: string): NodeDiff | null {
  return ctx.shown?.nodes.get(taskId) ?? null
}

function nodeIsDim(node: DagLayoutNode, ctx: TaskNodeContext): boolean {
  return !ctx.compact && ctx.linked !== null && !ctx.linked.has(node.taskId)
}

function nodeIsCritical(node: DagLayoutNode, ctx: TaskNodeContext): boolean {
  return ctx.highlightCritical && ctx.criticalSet.has(node.taskId)
}

function nodeIsCurrent(node: DagLayoutNode, ctx: TaskNodeContext): boolean {
  return ctx.compact && node.taskId === ctx.currentTaskId
}

function taskNodeInputs(
  node: DagLayoutNode,
  ctx: TaskNodeContext,
): { readonly obs: TaskObservation; readonly position: { x: number; y: number } } | null {
  const obs = ctx.observations.get(node.taskId)
  const position = ctx.positions.get(node.taskId)
  if (obs === undefined || position === undefined) return null
  return { obs, position }
}

function taskNodeOf(node: DagLayoutNode, ctx: TaskNodeContext): TaskNode | null {
  const inputs = taskNodeInputs(node, ctx)
  if (inputs === null) return null
  const { obs, position } = inputs
  const pendingInbox = pendingInboxOf(ctx, node.taskId)
  const display = taskListDisplay(obs.status, pendingInbox)
  const diff = nodeDiffOf(ctx, node.taskId)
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
      dim: nodeIsDim(node, ctx),
      diff,
      critical: nodeIsCritical(node, ctx),
      compact: ctx.compact,
      current: nodeIsCurrent(node, ctx),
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

function edgeIsCritical(
  edge: PatchOverlay['edges'][number],
  highlightCritical: boolean,
  criticalEdges: ReadonlySet<string>,
): boolean {
  return highlightCritical
    && criticalEdges.has(`${edge.from}->${edge.to}`)
    && edge.diff === 'kept'
}

function edgeDiffClass(edge: PatchOverlay['edges'][number]): string {
  return edge.diff === 'kept' ? '' : ` cwl-dag-edge-${edge.diff}`
}

function edgeClassOf(edge: PatchOverlay['edges'][number], crit: boolean): string {
  const criticalClass = crit ? ' cwl-dag-edge-critical' : ''
  return `cwl-dag-edge cwl-dag-edge-${edge.via}${edgeDiffClass(edge)}${criticalClass}`
}

function edgeMarkerSize(compact: boolean): number {
  return compact ? 8 : 10
}

function buildEdge(
  edge: PatchOverlay['edges'][number],
  highlightCritical: boolean,
  criticalEdges: ReadonlySet<string>,
  compact: boolean,
): Edge {
  const key = `${edge.from}->${edge.to}`
  const crit = edgeIsCritical(edge, highlightCritical, criticalEdges)
  const size = edgeMarkerSize(compact)
  return {
    id: key,
    source: edge.from,
    target: edge.to,
    type: 'step',
    markerEnd: {
      type: MarkerType.ArrowClosed,
      width: size,
      height: size,
      color: edgeColorOf(edge.diff, crit),
    },
    className: edgeClassOf(edge, crit),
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

function criticalOnlyLabel(critical: boolean): string {
  return critical ? '关键路径' : ''
}

function subtitleExtras(topic: TopicView, critical: boolean): readonly string[] {
  const parts: string[] = []
  if (topic.resumeCount > 0) parts.push(`续 ${topic.resumeCount}`)
  if (critical) parts.push('关键路径')
  return parts
}

function joinSubtitleParts(topicLabel: string, extras: readonly string[]): string {
  if (extras.length === 0) return topicLabel
  if (extras.length === 1) return `${topicLabel}· ${extras[0]}`
  return `${topicLabel}· ${extras[0]} · ${extras[1]}`
}

function detailSubtitle(
  current: TaskObservation,
  topic: TopicView | null,
  criticalSet: ReadonlySet<string>,
): string {
  const critical = criticalSet.has(current.taskId)
  if (topic === null) return criticalOnlyLabel(critical)
  return joinSubtitleParts(`主题「${topic.title}」`, subtitleExtras(topic, critical))
}

function contextValuesOf(topic: TopicView | null): { readonly tokens: number; readonly window: number } | null {
  if (topic === null) return null
  if (topic.contextTokens === null) return null
  if (topic.contextWindow === null) return null
  return { tokens: topic.contextTokens, window: topic.contextWindow }
}

function contextTextOf(topic: TopicView | null, softTokens: number): string {
  const values = contextValuesOf(topic)
  if (values === null || values.window <= 0) return '—'
  return `${Math.round((values.tokens / values.window) * 100)}% · 轮换线 ${Math.round(softTokens / 1000)}k`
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

function sideDetailOf(
  compact: boolean,
  selected: string | null,
  bodyWidth: number,
  baseGraphW: number,
): boolean {
  return compact && selected !== null && bodyWidth >= baseGraphW + DETAIL_W + DETAIL_GAP
}

function availableWidthOf(compact: boolean, sideDetail: boolean, bodyWidth: number): number {
  if (!compact) return 0
  if (sideDetail) return bodyWidth - DETAIL_W - DETAIL_GAP
  return bodyWidth
}

function roomWidthOf(availableW: number, baseGraphW: number): number {
  return availableW > baseGraphW * 1.08 ? availableW : baseGraphW
}

function fitColStrideOf(
  compact: boolean,
  layers: number,
  dims: DagDimensions,
  roomW: number,
): number {
  if (!compact || layers < 2) return dims.colStride
  return Math.min(
    dims.colStride * 1.8,
    Math.max(dims.colStride, (roomW - dims.nodeW - dims.xOffset * 2) / (layers - 1)),
  )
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
  const sideDetail = sideDetailOf(compact, selected, bodyWidth, baseGraphW)
  const availableW = availableWidthOf(compact, sideDetail, bodyWidth)
  const roomW = roomWidthOf(availableW, baseGraphW)
  const fitLaneW = Math.max(dims.minLaneW, roomW)
  const fitColStride = fitColStrideOf(compact, layers, dims, roomW)
  return { baseGraphW, sideDetail, fitLaneW, fitColStride }
}

function queuedTaskIdOf(timeline: PlanViewData['timeline']): string | null {
  return timeline?.mergeQueue[0] ?? null
}

function firstRunningTaskId(tasks: readonly Task[]): string | null {
  return tasks.find((task) => taskRunning(task.status))?.taskId ?? null
}

/** 紧凑模式默认选中合并队列第一个任务（Main 画板的 T2 摘要条），不靠 scene 改行为。 */
function defaultActiveTaskId(
  compact: boolean,
  timeline: PlanViewData['timeline'],
  tasks: readonly Task[],
): string | null {
  if (!compact) return null
  const queued = queuedTaskIdOf(timeline)
  if (queued !== null) return queued
  return firstRunningTaskId(tasks)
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

function taskOfId(tasks: readonly Task[], taskId: string): Task | null {
  return tasks.find((candidate) => candidate.taskId === taskId) ?? null
}

function inboxOfTask(
  pendingInboxByTask: PlanViewData['pendingInboxByTask'],
  taskId: string,
): InboxItem | null {
  return pendingInboxByTask.get(taskId) ?? null
}

function topicOfFeature(
  topics: PlanViewData['topicByFeature'],
  featureId: FeatureId,
): TopicView | null {
  return topics.get(featureId) ?? null
}

function detailDiffOf(shown: PatchOverlay | null, taskId: string): NodeDiff | null {
  return shown?.nodes.get(taskId) ?? null
}

function documentOf(task: Task | null): string | null {
  return task?.documentId ?? null
}

function predecessorIdsOf(
  preds: ReadonlyMap<string, readonly { readonly taskId: string }[]>,
  taskId: string,
): readonly string[] {
  return (preds.get(taskId) ?? []).map((predecessor) => predecessor.taskId)
}

function successorIdsOf(
  succs: ReadonlyMap<string, readonly string[]>,
  taskId: string,
): readonly string[] {
  return succs.get(taskId) ?? []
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
  const task = taskOfId(tasks, current.taskId)
  const inbox = inboxOfTask(pendingInboxByTask, current.taskId)
  const topic = topicOfFeature(topics, current.featureId)
  return {
    task,
    doc: documentOf(task),
    inbox,
    display: taskListDisplay(current.status, inbox),
    topic,
    diff: detailDiffOf(shown, current.taskId),
    preds: predecessorIdsOf(preds, current.taskId),
    succs: successorIdsOf(succs, current.taskId),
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

function predecessorEntriesOf(
  predecessors: ReadonlyMap<string, readonly { readonly taskId: string }[]>,
  taskId: string,
): readonly { readonly taskId: string }[] {
  return predecessors.get(taskId) ?? []
}

function successorsOf(
  tasks: readonly Task[],
  predecessors: ReadonlyMap<string, readonly { readonly taskId: string }[]>,
): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const task of tasks) {
    for (const predecessor of predecessorEntriesOf(predecessors, task.taskId)) {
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

function addLinkedNeighbors(
  set: Set<string>,
  selected: string,
  edge: PatchOverlay['edges'][number],
): void {
  if (edge.from === selected) set.add(edge.to)
  if (edge.to === selected) set.add(edge.from)
}

function linkedOf(selected: string | null, edges: PatchOverlay['edges']): Set<string> | null {
  if (selected === null) return null
  const set = new Set<string>([selected])
  for (const edge of edges) addLinkedNeighbors(set, selected, edge)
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

function fitZoom(narrow: boolean, rawZoom: number): number {
  return narrow ? Math.max(0.6, rawZoom) : rawZoom
}

function centeredOffset(available: number, used: number): number {
  return used <= available ? (available - used) / 2 : 0
}

function fitViewport(
  clientWidth: number,
  graphW: number,
  graphH: number,
  baseHeight: number,
): FittedCanvas | null {
  if (clientWidth === 0) return null
  const narrow = clientWidth < 380
  const viewH = canvasHeight(narrow, baseHeight)
  const rawZoom = Math.min(1, clientWidth / graphW, viewH / graphH)
  const zoom = fitZoom(narrow, rawZoom)
  return {
    viewport: {
      x: centeredOffset(clientWidth, graphW * zoom),
      y: centeredOffset(viewH, graphH * zoom),
      zoom,
    },
    narrow,
  }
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

function featuresOf(shown: PatchOverlay | null, data: PlanViewData): readonly Feature[] {
  return shown?.features ?? data.features
}

function tasksOf(shown: PatchOverlay | null, data: PlanViewData): readonly Task[] {
  return shown?.tasks ?? data.tasks
}

function graphInputsOf(
  shown: PatchOverlay | null,
  data: PlanViewData,
): { readonly features: readonly Feature[]; readonly tasks: readonly Task[] } {
  return { features: featuresOf(shown, data), tasks: tasksOf(shown, data) }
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

function showCompactSummary(
  compact: boolean,
  selected: string | null,
  current: TaskObservation | null,
  detail: DagCurrentDetail,
): boolean {
  return compact
    && selected === null
    && current !== null
    && detail.display !== null
}

function DagSidePanel(props: DagSidePanelProps): ReactElement {
  const { compact, selected, current, detail, preview, now, utcOffset } = props
  const { onSelect, onClose, onFocusInbox } = props
  if (showCompactSummary(compact, selected, current, detail)) {
    return (
      <DagSummary
        current={current!}
        topic={detail.topic}
        doc={detail.doc}
        mergeQueueIndex={detail.mergeQueueIndex}
        now={now}
      />
    )
  }
  if (current === null) return <DagDetailEmpty preview={preview !== null} />
  if (detail.display === null) return <DagDetailEmpty preview={preview !== null} />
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
    return <div className="cwl-dag" data-testid="plan-dag"><p className="cwl-dag-hint">这个计划还没有任务。</p></div>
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
