/**
 * 甘特视图（T-0028；T-0052 补头部 / 图例 / 依赖提示 / 受阻；P8 叠加计划时间线）：计划页「甘特」标签，
 * 数据来自核心 ganttLayout 与 planTimeline。
 *
 * - 头部：左「预计完成 <layout.to> · 截止 <plan.deadline>」，右侧「小时 / 天」刻度与「适应」按钮；
 *   跨度不足一天时天刻度显示整一天，适应把时间轴缩到面板宽度、不横向滚动（窄屏不再用 520px 最小宽度）。
 * - 左侧任务列按 Feature 分组（Feature · 主题），右侧时间轴从 layout.from 到 layout.to；
 *   小时刻度按跨度取 15 分钟 / 30 分钟 / 1 小时 / 2 小时，天刻度落在本地午夜并显示 M/D。
 *   小时刻度的窗口向外取整（起点到整点，终点到下一个半点），与设计稿的 18:00–21:30 对齐。
 * - 条按 bar.kind：done 实心（ok）、active 实心（accent）+ 到 expectedEnd 的虚线余量、
 *   estimated 只描边（muted）、cancelled 浅色并带删除线标签；bar 为 null 的行只留标题。
 *   planTimeline 的 blocked / awaiting_approval / idle_unreported 区间覆盖在 active 条上：
 *   阻塞红、等审批琥珀、空闲未上报浅黄；从 designed 的现在时刻裁到条内。
 * - 状态文字：合并中写「合并 ≈<expectedEnd>」，受阻且有待审核冲突写「等 <合并队列首个任务> 合并后继续」，
 *   审批挂起写「审批挂起 N 分 · 预计未知」，其余受阻 / 待审核按已有文案。
 * - 一条竖线标出现在（PlanViewData.now）；悬停条显示任务号、状态、开始–结束、活跃耗时、前驱 / 后继。
 * - 底部图例：实际运行 / 已完成 / 预计 / 空闲未上报 / 等审批 / 阻塞 / 关键路径 / 取消。
 * - 窄面板：任务列收窄到任务号，时间轴横向滚动，标签列吸在左边。
 */
import { Fragment, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import {
  DEFAULT_RUN_PARAMS,
  type TaskId,
  type TimelineSpanKind,
} from '../../protocol/index.ts'
import {
  ganttLayout,
  taskPredecessors,
  type GanttBar,
  type GanttRow,
  type TaskObservation,
} from '../../domains/plan/plan-observe.ts'
import { effectiveRunParams } from '../../domains/plan/run-params.ts'
import { Button } from '../ui/button.tsx'
import { Tooltip } from '../ui/tooltip.tsx'
import {
  formatClock,
  formatDeadline,
  formatMinutes,
  TASK_STATUS_LABEL,
  taskRunning,
  type PlanViewData,
} from './plan-view-data.ts'
import { ensurePlanGanttStyles } from './plan-gantt-styles.ts'

ensurePlanGanttStyles()

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const HALF_HOUR_MS = 30 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const TICK_STEPS_MINUTES = [15, 30, 60, 120] as const
const LEGEND = [
  { kind: 'active', label: '实际运行' },
  { kind: 'done', label: '已完成' },
  { kind: 'estimated', label: '预计' },
  { kind: 'idle', label: '空闲未上报' },
  { kind: 'wait', label: '等审批' },
  { kind: 'block', label: '阻塞' },
  { kind: 'critical', label: '关键路径' },
  { kind: 'cancelled', label: '取消' },
] as const
type GanttScale = 'hour' | 'day'
type BarTone = 'active' | 'done' | 'estimated' | 'cancelled' | 'idle' | 'wait' | 'block'

const SPAN_TONE: Readonly<Record<TimelineSpanKind, BarTone>> = {
  blocked: 'block',
  awaiting_approval: 'wait',
  idle_unreported: 'idle',
}
/** 同一时刻叠加多个区间时的优先级：阻塞 > 等审批 > 空闲未上报。 */
const SPAN_PRIORITY: Readonly<Record<TimelineSpanKind, number>> = {
  blocked: 3,
  awaiting_approval: 2,
  idle_unreported: 1,
}

interface RowGroup {
  readonly featureId: string
  readonly title: string
  readonly topicTitle: string | null
  readonly rows: readonly GanttRow[]
}

interface DisplayWindow {
  readonly fromMs: number
  readonly toMs: number
  readonly spanMs: number
}

interface BarSegment {
  readonly tone: BarTone
  readonly fromMs: number
  readonly toMs: number
}

interface BarRange {
  readonly fromMs: number
  readonly toMs: number
}

interface NoteInfo {
  readonly tone: 'accent' | 'warn' | 'danger' | 'neutral'
  readonly text: string
  readonly cancelled: boolean
  /** 有未处理收件箱条目时可以跳到收件箱。 */
  readonly actionable: boolean
  readonly endMs: number
}

/** 按 Feature 顺序分组；Feature 不在 features 里时按 featureId 补一组。 */
function groupRows(data: PlanViewData, rows: readonly GanttRow[]): readonly RowGroup[] {
  const rowsByFeature = new Map<string, GanttRow[]>()
  for (const row of rows) {
    const group = rowsByFeature.get(row.featureId) ?? []
    group.push(row)
    rowsByFeature.set(row.featureId, group)
  }

  const groups: RowGroup[] = []
  for (const feature of data.features) {
    const featureRows = rowsByFeature.get(feature.featureId)
    if (featureRows === undefined) continue
    rowsByFeature.delete(feature.featureId)
    groups.push({
      featureId: feature.featureId,
      title: feature.title,
      topicTitle: data.topicByFeature.get(feature.featureId)?.title ?? null,
      rows: featureRows,
    })
  }
  for (const [featureId, featureRows] of rowsByFeature) {
    groups.push({ featureId, title: featureId, topicTitle: null, rows: featureRows })
  }
  return groups
}

/** 从 layout 的跨度选刻度：15 分钟 / 30 分钟 / 1 小时 / 2 小时。 */
function tickStepMinutes(spanMinutes: number): number {
  if (spanMinutes <= 120) return TICK_STEPS_MINUTES[0]
  if (spanMinutes <= 360) return TICK_STEPS_MINUTES[1]
  if (spanMinutes <= 24 * 60) return TICK_STEPS_MINUTES[2]
  return TICK_STEPS_MINUTES[3]
}

function tickTimes(fromMs: number, toMs: number): readonly number[] {
  const span = Math.max(1, toMs - fromMs)
  const step = tickStepMinutes(span / MINUTE_MS) * MINUTE_MS
  const ticks: number[] = []
  const first = Math.ceil(fromMs / step) * step
  for (let at = first; at <= toMs && ticks.length < 200; at += step) ticks.push(at)
  return ticks.length === 0 ? [fromMs] : ticks
}

/** 本地午夜的刻度；utcOffsetMinutes 与 formatClock 一致。 */
function dayTicks(fromMs: number, toMs: number, utcOffsetMinutes: number): readonly number[] {
  const offset = utcOffsetMinutes * MINUTE_MS
  const first = Math.ceil((fromMs + offset) / DAY_MS) * DAY_MS - offset
  const ticks: number[] = []
  for (let at = first; at <= toMs && ticks.length < 200; at += DAY_MS) ticks.push(at)
  return ticks.length === 0 ? [fromMs] : ticks
}

/** 天的刻度文字：M/D（按运行参数时区）。 */
function formatDay(at: number, utcOffsetMinutes: number): string {
  const local = new Date(at + utcOffsetMinutes * MINUTE_MS)
  return `${local.getUTCMonth() + 1}/${local.getUTCDate()}`
}

/** 预计完成：同一天只写 HH:MM，跨天补 M/D。 */
function formatEta(fromIso: string, toIso: string, utcOffsetMinutes: number): string {
  const offset = utcOffsetMinutes * MINUTE_MS
  const fromDay = Math.floor((Date.parse(fromIso) + offset) / DAY_MS)
  const toDay = Math.floor((Date.parse(toIso) + offset) / DAY_MS)
  const clock = formatClock(toIso, utcOffsetMinutes)
  return fromDay === toDay ? clock : `${formatDay(Date.parse(toIso), utcOffsetMinutes)} ${clock}`
}

function percentOf(at: number, fromMs: number, span: number): number {
  return ((at - fromMs) / span) * 100
}

function borderStyle(start: number, end: number, fromMs: number, span: number): CSSProperties {
  const left = percentOf(start, fromMs, span)
  const width = Math.max(0.4, percentOf(end, fromMs, span) - left)
  return { left: `${left}%`, width: `${width}%` }
}

/** 小时刻度窗口：起点取整点、终点取下一个半点；天刻度沿用 layout 的跨度（午夜刻度自己对齐）。 */
function displayWindow(fromMs: number, toMs: number, scale: GanttScale, utcOffsetMinutes: number): DisplayWindow {
  const offset = utcOffsetMinutes * MINUTE_MS
  if (scale === 'day') {
    if (toMs - fromMs < DAY_MS) {
      const start = Math.floor((fromMs + offset) / DAY_MS) * DAY_MS - offset
      const end = Math.ceil((toMs + offset) / DAY_MS) * DAY_MS - offset
      return { fromMs: start, toMs: end, spanMs: end - start }
    }
    const spanMs = Math.max(DAY_MS, toMs - fromMs)
    return { fromMs, toMs: fromMs + spanMs, spanMs }
  }
  const floorHour = Math.floor((fromMs + offset) / HOUR_MS) * HOUR_MS - offset
  const ceilHalf = Math.ceil((toMs + offset) / HALF_HOUR_MS) * HALF_HOUR_MS - offset
  const start = floorHour
  const end = ceilHalf <= start ? start + HOUR_MS : ceilHalf
  return { fromMs: start, toMs: end, spanMs: end - start }
}

function fittedWindow(fromMs: number, toMs: number): DisplayWindow {
  const span = Math.max(MINUTE_MS, toMs - fromMs)
  const start = fromMs - span * 0.01
  const end = toMs + span * 0.03
  return { fromMs: start, toMs: end, spanMs: end - start }
}

/** 条内区间：active 条按时间线切段，其他 kind 原样一段。 */
function baseBarTone(kind: GanttBar['kind']): BarTone {
  if (kind === 'done') return 'done'
  if (kind === 'cancelled') return 'cancelled'
  if (kind === 'estimated') return 'estimated'
  return 'active'
}

interface BarSpan {
  readonly kind: TimelineSpanKind
  readonly from: number
  readonly to: number
}

function barSpans(
  row: GanttRow,
  timeline: PlanViewData['timeline'],
  start: number,
  end: number,
  nowMs: number,
): readonly BarSpan[] {
  if (timeline === null) return []
  return timeline.spans
    .filter((span) => span.taskId === row.taskId && span.kind in SPAN_TONE)
    .map((span) => ({
      kind: span.kind,
      from: Math.max(start, Date.parse(span.from)),
      to: Math.min(end, span.to === null ? nowMs : Date.parse(span.to)),
    }))
    .filter((span) => span.to > span.from)
}

function segmentTone(middle: number, spans: readonly BarSpan[], baseTone: BarTone): BarTone {
  let tone = baseTone
  let rank = 0
  for (const span of spans) {
    if (middle < span.from || middle >= span.to) continue
    const nextRank = SPAN_PRIORITY[span.kind] ?? 0
    if (nextRank > rank) {
      rank = nextRank
      tone = SPAN_TONE[span.kind]
    }
  }
  return tone
}

function segmentsForSpans(
  start: number,
  end: number,
  spans: readonly BarSpan[],
  baseTone: BarTone,
): readonly BarSegment[] {
  const points = new Set<number>([start, end])
  for (const span of spans) {
    points.add(span.from)
    points.add(span.to)
  }
  const ordered = [...points].sort((left, right) => left - right)
  const segments: BarSegment[] = []
  for (let index = 0; index + 1 < ordered.length; index += 1) {
    const fromMs = ordered[index]
    const toMs = ordered[index + 1]
    if (fromMs === undefined || toMs === undefined || toMs <= fromMs) continue
    segments.push({ tone: segmentTone((fromMs + toMs) / 2, spans, baseTone), fromMs, toMs })
  }
  return segments
}

function barSegments(
  row: GanttRow,
  timeline: PlanViewData['timeline'],
  nowMs: number,
): readonly BarSegment[] {
  const bar = row.bar
  if (bar === null) return []
  const start = Date.parse(bar.start)
  const end = Date.parse(bar.end)
  if (end <= start) return []
  const baseTone = baseBarTone(bar.kind)
  const spans = barSpans(row, timeline, start, end, nowMs)
  if (bar.kind !== 'active' || spans.length === 0) return [{ tone: baseTone, fromMs: start, toMs: end }]
  return segmentsForSpans(start, end, spans, baseTone)
}

/** 合并队列里排在本任务前面的第一个任务（设计稿「等 T2 合并后继续」）。 */
function mergeQueueAhead(data: PlanViewData, taskId: TaskId): TaskId | null {
  const queue = data.timeline?.mergeQueue ?? []
  return queue.find((candidate) => candidate !== taskId) ?? null
}

/** 当前还开着的审批挂起区间；没有为 null。 */
function openApprovalSpan(row: GanttRow, data: PlanViewData, nowMs: number): { fromMs: number } | null {
  if (data.timeline === null) return null
  let latest: number | null = null
  for (const span of data.timeline.spans) {
    if (span.taskId !== row.taskId || span.kind !== 'awaiting_approval') continue
    const from = Date.parse(span.from)
    const to = span.to === null ? nowMs : Date.parse(span.to)
    if (from <= nowMs && to >= nowMs) latest = latest === null ? from : Math.min(latest, from)
  }
  return latest === null ? null : { fromMs: latest }
}

/** 前驱的合并结束时间；没有前驱时从「现在」起算。 */
function predecessorStartMs(
  row: GanttRow,
  rowsByTask: ReadonlyMap<TaskId, GanttRow>,
  predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>,
  nowMs: number,
): number {
  let startMs = nowMs
  for (const predecessor of predecessors.get(row.taskId) ?? []) {
    const upstream = rowsByTask.get(predecessor.taskId)?.expectedEnd
    if (upstream !== null && upstream !== undefined) startMs = Math.max(startMs, Date.parse(upstream))
  }
  return startMs
}

/** 跨主题冲突的阻塞按合并队列顺延：等队列里排在前面的任务合完再继续估。 */
function conflictStartMs(
  row: GanttRow,
  data: PlanViewData,
  rowsByTask: ReadonlyMap<TaskId, GanttRow>,
  startMs: number,
): number {
  const pending = data.pendingInboxByTask.get(row.taskId) ?? null
  if (row.status !== 'blocked' || pending?.kind !== 'conflict') return startMs
  const ahead = mergeQueueAhead(data, row.taskId)
  const upstream = ahead === null ? null : rowsByTask.get(ahead)?.expectedEnd
  if (upstream === null || upstream === undefined) return startMs
  return Math.max(startMs, Date.parse(upstream))
}

/** 虚线余量：active 条从「现在 / 前驱或冲突对策的合并结束」到 expectedEnd。 */
function remainderRange(
  row: GanttRow,
  data: PlanViewData,
  rowsByTask: ReadonlyMap<TaskId, GanttRow>,
  predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>,
  nowMs: number,
): BarRange | null {
  if (row.bar === null || row.bar.kind !== 'active' || row.expectedEnd === null) return null
  const endMs = Date.parse(row.bar.end)
  const expected = Date.parse(row.expectedEnd)
  if (expected <= endMs) return null
  const startMs = conflictStartMs(
    row,
    data,
    rowsByTask,
    predecessorStartMs(row, rowsByTask, predecessors, nowMs),
  )
  return startMs < expected ? { fromMs: startMs, toMs: expected } : null
}

/** 一条状态文字；没有为 null。 */
function noteForRow(
  row: GanttRow,
  data: PlanViewData,
  endMs: number,
  nowMs: number,
  utcOffsetMinutes: number,
): NoteInfo | null {
  const bar = row.bar
  if (bar === null) return null
  const pending = data.pendingInboxByTask.get(row.taskId) ?? null

  if (row.status === 'blocked') {
    const actionable = pending !== null
    if (pending?.kind === 'conflict') {
      const ahead = mergeQueueAhead(data, row.taskId)
      if (ahead !== null) {
        return {
          tone: 'danger',
          text: `等 ${ahead} 合并后继续`,
          cancelled: false,
          actionable,
          endMs,
        }
      }
    }
    return {
      tone: 'danger',
      text: pending === null ? '受阻' : '受阻 · 待审核',
      cancelled: false,
      actionable,
      endMs,
    }
  }
  if (bar.kind === 'cancelled') {
    return { tone: 'neutral', text: '已取消', cancelled: true, actionable: false, endMs }
  }
  if (row.status === 'merge_ready' && row.expectedEnd !== null) {
    return {
      tone: 'accent',
      text: `合并 ≈${formatClock(row.expectedEnd, utcOffsetMinutes)}`,
      cancelled: false,
      actionable: false,
      endMs,
    }
  }
  const approval = openApprovalSpan(row, data, nowMs)
  if (approval !== null) {
    const minutes = Math.max(0, Math.round((nowMs - approval.fromMs) / MINUTE_MS))
    return {
      tone: 'warn',
      text: `审批挂起 ${minutes} 分 · 预计未知`,
      cancelled: false,
      actionable: pending !== null,
      endMs,
    }
  }
  if (pending !== null) {
    return { tone: 'warn', text: '待审核', cancelled: false, actionable: true, endMs }
  }
  return null
}

/** 条后状态文字：放在整条（含虚线余量）之后；右边放不下放左侧，再放不下放条下方。 */
type NotePlacement = 'after' | 'before' | 'below'

/** 11px 状态文字的实际宽度；用 canvas 量，窄屏才能按像素判断放不放得下。 */
const NOTE_FONT = '11px -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", "WenQuanYi Zen Hei", sans-serif'
let noteCanvas: HTMLCanvasElement | null = null

function noteTextWidth(text: string): number {
  if (typeof document === 'undefined') return Array.from(text).length * 11
  noteCanvas ??= document.createElement('canvas')
  const context = noteCanvas.getContext('2d')
  if (context === null) return Array.from(text).length * 11
  context.font = NOTE_FONT
  return context.measureText(text).width
}

function placeNote(
  startPercent: number,
  endPercent: number,
  visibleRightPercent: number,
  timeWidth: number,
  noteWidth: number,
): NotePlacement {
  // 窄屏默认能看到的时间轴更短，按像素算右边 / 左边够不够放下这条文字。
  const after = ((visibleRightPercent - endPercent) / 100) * timeWidth
  // 末尾允许几像素压在可视边界上（时间轴可横向滚动），与设计稿的「放条后」保持一致。
  if (after >= noteWidth - 8) return 'after'
  const before = (startPercent / 100) * timeWidth
  if (before >= noteWidth) return 'before'
  return 'below'
}

function noteStyle(
  placement: NotePlacement,
  startPercent: number,
  endPercent: number,
  noteWidth: number,
  timeWidth: number,
): CSSProperties {
  const widthPercent = (noteWidth / Math.max(1, timeWidth)) * 100
  // 条后留至少 0.5% 再取整到整百分比，和设计稿一样让文字落在干净的位置；再夹住不让文字出右边界。
  if (placement === 'after') return { left: `${Math.min(98, Math.ceil(endPercent + 0.5), 100 - widthPercent - 1)}%` }
  if (placement === 'before') return { left: `${startPercent}%`, transform: 'translateX(-100%)' }
  return { left: `${Math.max(0, Math.min(98, startPercent, 100 - widthPercent - 1))}%` }
}

interface GanttRowView {
  readonly row: GanttRow
  readonly segments: readonly BarSegment[]
  readonly remainder: BarRange | null
  readonly note: NoteInfo | null
  readonly notePlacement: NotePlacement | null
}

interface GanttHeaderModel {
  readonly eta: string
  readonly deadline: string | null
  readonly activeScale: GanttScale
  readonly fit: boolean
  readonly onScale: (scale: GanttScale) => void
  readonly onFit: () => void
}

function renderGanttHeader(model: GanttHeaderModel): ReactElement {
  return (
    <>
      <span className="cwl-gantt-eta" title={`预计完成 ${model.eta}`}>
        <span className="cwl-gantt-eta-label">预计完成 </span><span className="cwl-gantt-eta-value" data-testid="gantt-eta">{model.eta}</span>
        {model.deadline === null ? null : <span className="cwl-gantt-deadline"> · 截止 {model.deadline}</span>}
      </span>
      <div className="cwl-gantt-controls" role="group" aria-label="时间刻度与视图缩放">
        <Button
          variant="secondary"
          className="cwl-btn cwl-gantt-scale-btn"
          testId="gantt-scale-hour"
          ariaPressed={model.activeScale === 'hour'}
          onClick={() => model.onScale('hour')}
        >
          小时
        </Button>
        <Button
          variant="secondary"
          className="cwl-btn cwl-gantt-scale-btn"
          testId="gantt-scale-day"
          ariaPressed={model.activeScale === 'day'}
          title="按天刻度"
          onClick={() => model.onScale('day')}
        >
          天
        </Button>
        <Button
          variant="secondary"
          className="cwl-btn cwl-gantt-fit"
          testId="gantt-fit"
          ariaPressed={model.fit}
          title="让整个计划正好铺满可视宽度"
          onClick={model.onFit}
        >
          适应
        </Button>
      </div>
    </>
  )
}

function renderGanttLabels(
  groups: readonly RowGroup[],
  rowViewByTask: ReadonlyMap<TaskId, GanttRowView>,
): ReactElement {
  return (
    <div className="cwl-gantt-labels">
      <div className="cwl-gantt-axis-spacer">任务</div>
      {groups.map((group) => (
        <Fragment key={group.featureId}>
          <div className="cwl-gantt-group" title={group.title}>
            {group.title}{group.topicTitle === null ? '' : ` · ${group.topicTitle}`}
          </div>
          {group.rows.map((row) => {
            const view = rowViewByTask.get(row.taskId)
            const awaiting = row.status === 'pending' || row.status === 'ready'
            const running = taskRunning(row.status)
            return (
              <div
                className="cwl-gantt-label"
                data-testid={`gantt-label-${row.taskId}`}
                data-note-below={view?.notePlacement === 'below' ? 'true' : undefined}
                data-waiting={awaiting ? 'true' : undefined}
                data-running={running ? 'true' : undefined}
                key={row.taskId}
              >
                <span className="cwl-gantt-id">{row.taskId}</span>
                <span className="cwl-gantt-name" title={row.title}>{row.title}</span>
              </div>
            )
          })}
        </Fragment>
      ))}
    </div>
  )
}

interface GanttAxisModel {
  readonly ticks: readonly number[]
  readonly fromMs: number
  readonly spanMs: number
  readonly activeScale: GanttScale
  readonly utcOffset: number
  readonly nowPercent: number
  readonly timeWidth: number
  readonly badgeLeft: number
  readonly badgeRight: number
}

function renderGanttAxis(model: GanttAxisModel): ReactElement {
  // 面板窄时时间轴只有一两百像素，30 分钟一个标签会叠在一起；标签间距不足 40px 就跳过。
  let lastLabelX = Number.NEGATIVE_INFINITY
  return (
    <div className="cwl-gantt-axis" data-testid="gantt-axis">
      {model.ticks.map((tick) => {
        const left = percentOf(tick, model.fromMs, model.spanMs)
        if (left >= 93) return null
        if (left < model.nowPercent ? model.nowPercent - left < 6.5 : left - model.nowPercent < 3.5) return null
        const label = model.activeScale === 'day'
          ? formatDay(tick, model.utcOffset)
          : formatClock(new Date(tick).toISOString(), model.utcOffset)
        const x = (left / 100) * model.timeWidth
        const labelWidth = noteTextWidth(label) + 4
        // 标签出右边界、压到「现在」徽标、或和上一个标签挨太近时就不画。
        if (x + labelWidth > model.timeWidth - 1) return null
        if (x < model.badgeRight && x + labelWidth - model.badgeLeft > 8) return null
        if (x - lastLabelX < 40) return null
        lastLabelX = x
        return (
          <span
            className="cwl-gantt-tick"
            key={tick}
            style={{ left: `${left}%` }}
          >
            {label}
          </span>
        )
      })}
    </div>
  )
}

interface GanttTrackModel {
  readonly data: PlanViewData
  readonly observations: ReadonlyMap<TaskId, TaskObservation>
  readonly predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>
  readonly successors: ReadonlyMap<TaskId, readonly TaskId[]>
  readonly rowViewByTask: ReadonlyMap<TaskId, GanttRowView>
  readonly criticalSet: ReadonlySet<TaskId>
  readonly window: DisplayWindow
  readonly nowMs: number
  readonly utcOffset: number
  readonly timeWidth: number
  readonly nowPercent: number
  readonly nowText: string
  readonly onFocusInbox?: (itemId: string) => void
}

function ganttTrackTip(
  row: GanttRow,
  active: number | null,
  predecessorsText: string,
  successorsText: string,
  utcOffset: number,
): string {
  if (row.bar === null) return `${row.taskId} · ${TASK_STATUS_LABEL[row.status]}`
  return `${row.taskId} · ${TASK_STATUS_LABEL[row.status]} · `
    + `${formatClock(row.bar.start, utcOffset)}–${formatClock(row.bar.end, utcOffset)}`
    + ` · 活跃 ${formatMinutes(active)}`
    + ` · 前驱 ${predecessorsText} · 后继 ${successorsText}`
}

function renderGanttBar(
  row: GanttRow,
  view: GanttRowView | undefined,
  model: GanttTrackModel,
  barStartMs: number,
  barEndMs: number,
  barSpan: number,
  tip: string,
  isCritical: boolean,
): ReactElement | null {
  const bar = row.bar
  if (bar === null || view === undefined) return null
  return (
    <span
      className="cwl-gantt-slot"
      style={borderStyle(barStartMs, barEndMs, model.window.fromMs, model.window.spanMs)}
    >
      <Tooltip label={tip}>
        <span
          className="cwl-gantt-bar"
          data-testid={`gantt-bar-${row.taskId}`}
          data-kind={bar.kind}
          data-start={bar.start}
          data-end={bar.end}
          data-expected-end={row.expectedEnd ?? undefined}
          data-blocked={row.status === 'blocked' ? 'true' : undefined}
          data-critical={isCritical ? 'true' : undefined}
        >
          {view.segments.map((segment, index) => (
            <span
              className="cwl-gantt-seg"
              data-tone={segment.tone}
              data-critical={isCritical ? 'true' : undefined}
              key={index}
              style={{
                left: `${((segment.fromMs - barStartMs) / barSpan) * 100}%`,
                width: `${((segment.toMs - segment.fromMs) / barSpan) * 100}%`,
              }}
            />
          ))}
        </span>
      </Tooltip>
    </span>
  )
}

function renderGanttRemainder(
  view: GanttRowView | undefined,
  model: GanttTrackModel,
  isCritical: boolean,
): ReactElement | null {
  if (view === undefined || view.remainder === null) return null
  return (
    <span
      className="cwl-gantt-rem"
      data-critical={isCritical ? 'true' : undefined}
      style={borderStyle(view.remainder.fromMs, view.remainder.toMs, model.window.fromMs, model.window.spanMs)}
      aria-hidden="true"
    />
  )
}

function renderGanttNote(
  row: GanttRow,
  view: GanttRowView | undefined,
  model: GanttTrackModel,
  barStartMs: number,
): ReactElement | null {
  const note = view?.note
  const placement = view?.notePlacement
  if (note === null || note === undefined || placement === null || placement === undefined) return null
  const pendingInbox = model.data.pendingInboxByTask.get(row.taskId) ?? null
  const noteWidth = noteTextWidth(note.text)
  const style = noteStyle(
    placement,
    percentOf(barStartMs, model.window.fromMs, model.window.spanMs),
    percentOf(note.endMs, model.window.fromMs, model.window.spanMs),
    noteWidth,
    model.timeWidth,
  )
  const className = `cwl-gantt-note cwl-gantt-note-${note.tone}`
  const focusInbox = model.onFocusInbox
  if (note.actionable && pendingInbox !== null && focusInbox !== undefined) {
    return (
      <button
        type="button"
        className={`${className} cwl-gantt-note-btn`}
        data-testid={`gantt-note-${row.taskId}`}
        data-placement={placement}
        style={style}
        onClick={() => focusInbox(pendingInbox.itemId)}
      >
        {note.text}
      </button>
    )
  }
  return (
    <span
      className={className}
      data-testid={`gantt-note-${row.taskId}`}
      data-cancelled={note.cancelled ? 'true' : undefined}
      data-placement={placement}
      style={style}
    >
      {note.text}
    </span>
  )
}

function renderGanttTrack(row: GanttRow, model: GanttTrackModel): ReactElement {
  const observation = model.observations.get(row.taskId)
  const active = observation === undefined ? null : observation.activeMinutes
  const predecessorsText = (model.predecessors.get(row.taskId) ?? [])
    .map((predecessor) => predecessor.taskId)
    .join('、') || '—'
  const successorsText = (model.successors.get(row.taskId) ?? []).join('、') || '—'
  const tip = ganttTrackTip(row, active, predecessorsText, successorsText, model.utcOffset)
  const view = model.rowViewByTask.get(row.taskId)
  const isCritical = model.criticalSet.has(row.taskId)
  const running = taskRunning(row.status)
  const barStartMs = row.bar === null ? model.nowMs : Date.parse(row.bar.start)
  const barEndMs = row.bar === null ? model.nowMs : Date.parse(row.bar.end)
  const barSpan = Math.max(1, barEndMs - barStartMs)
  return (
    <div
      className="cwl-gantt-track"
      data-testid={`gantt-row-${row.taskId}`}
      data-note-below={view?.notePlacement === 'below' ? 'true' : undefined}
      data-running={running ? 'true' : undefined}
      key={row.taskId}
    >
      {renderGanttBar(row, view, model, barStartMs, barEndMs, barSpan, tip, isCritical)}
      {renderGanttRemainder(view, model, isCritical)}
      {renderGanttNote(row, view, model, barStartMs)}
    </div>
  )
}

function renderGanttTracks(
  groups: readonly RowGroup[],
  model: GanttTrackModel,
): ReactElement {
  return (
    <>
      {groups.map((group) => (
        <Fragment key={group.featureId}>
          <div className="cwl-gantt-group" aria-hidden="true" />
          {group.rows.map((row) => renderGanttTrack(row, model))}
        </Fragment>
      ))}
      <span
        className="cwl-gantt-now-badge"
        style={{
          left: `${model.nowPercent}%`,
          transform: model.nowPercent < 5 ? 'translateX(0)' : model.nowPercent > 95 ? 'translateX(-100%)' : 'translateX(-50%)',
        }}
        aria-hidden="true"
      >
        {model.nowText}
      </span>
      <span
        className="cwl-gantt-now"
        data-testid="gantt-now"
        style={{ left: `${model.nowPercent}%` }}
        aria-hidden="true"
      />
    </>
  )
}

function renderGanttLegend(): ReactElement {
  return (
    <div className="cwl-gantt-legend" data-testid="gantt-legend">
      {LEGEND.map((item) => (
        <span className="cwl-gantt-legend-item" key={item.kind}>
          <span className="cwl-gantt-legend-swatch" data-kind={item.kind} aria-hidden="true" />
          {item.label}
        </span>
      ))}
    </div>
  )
}

function windowFor(
  layoutFromMs: number,
  layoutToMs: number,
  activeScale: GanttScale,
  utcOffset: number,
  fit: boolean,
): DisplayWindow {
  return fit
    ? fittedWindow(layoutFromMs, layoutToMs)
    : displayWindow(layoutFromMs, layoutToMs, activeScale, utcOffset)
}

function ticksFor(
  activeScale: GanttScale,
  window: DisplayWindow,
  utcOffset: number,
): readonly number[] {
  return activeScale === 'day'
    ? dayTicks(window.fromMs, window.toMs, utcOffset)
    : tickTimes(window.fromMs, window.toMs)
}

function successorsOf(
  tasks: PlanViewData['tasks'],
  predecessors: ReadonlyMap<TaskId, readonly { readonly taskId: TaskId }[]>,
): Map<TaskId, TaskId[]> {
  const successors = new Map<TaskId, TaskId[]>()
  for (const task of tasks) {
    for (const predecessor of predecessors.get(task.taskId) ?? []) {
      const list = successors.get(predecessor.taskId) ?? []
      list.push(task.taskId)
      successors.set(predecessor.taskId, list)
    }
  }
  return successors
}

function noteBadgeBounds(
  nowPercent: number,
  timeWidth: number,
  nowText: string,
): { readonly left: number; readonly right: number } {
  const badgeWidth = noteTextWidth(nowText) + 12
  const nowX = (nowPercent / 100) * timeWidth
  const left = nowPercent < 5 ? nowX : nowPercent > 95 ? nowX - badgeWidth : nowX - badgeWidth / 2
  return { left, right: left + badgeWidth }
}

export interface PlanGanttProps {
  readonly data: PlanViewData
  readonly onFocusInbox?: (itemId: string) => void
  readonly headerSlot?: HTMLElement | null
}

export function PlanGantt({ data, onFocusInbox, headerSlot = null }: PlanGanttProps): ReactElement {
  const utcOffset = effectiveRunParams(DEFAULT_RUN_PARAMS, data.plan).params.utcOffsetMinutes
  const [scale, setScale] = useState<GanttScale>('hour')
  const [fit, setFit] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const [visibleRightPercent, setVisibleRightPercent] = useState(100)
  const [timeWidth, setTimeWidth] = useState(1)
  const layout = ganttLayout({
    now: data.now,
    features: data.features,
    tasks: data.tasks,
    assignments: data.assignments,
  })
  const nowMs = Date.parse(data.now)
  const layoutFromMs = Date.parse(layout.from)
  const layoutToMs = Date.parse(layout.to)
  const activeScale: GanttScale = scale
  // 「适应」：窗口收到计划的起止（两端留一点边），不再向整点取整。
  const window = windowFor(layoutFromMs, layoutToMs, activeScale, utcOffset, fit)
  const ticks = ticksFor(activeScale, window, utcOffset)
  const groups = groupRows(data, layout.rows)
  const rowsByTask = new Map(layout.rows.map((row) => [row.taskId, row]))
  const observations = new Map(data.observation.tasks.map((observation) => [observation.taskId, observation]))
  const nowPercent = percentOf(nowMs, window.fromMs, window.spanMs)
  const nowText = formatClock(data.now, utcOffset)
  const { left: badgeLeft, right: badgeRight } = noteBadgeBounds(nowPercent, timeWidth, nowText)
  const predecessors = taskPredecessors({ features: data.features, tasks: data.tasks })
  const successors = successorsOf(data.tasks, predecessors)
  const eta = formatEta(layout.from, layout.to, utcOffset)
  const deadline = data.plan.deadline === null || data.plan.deadline === undefined
    ? null
    : formatDeadline(data.plan.deadline, utcOffset)
  const criticalSet = new Set(data.criticalPath)

  // 窄屏时间轴比可视区宽（520px 最小宽度）：量一下当前视口能看到时间轴的百分之多少，
  // 状态文字按这个可视右边界决定放右 / 左 / 下，避免像默认窄屏那样被裁在边上。
  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (scroll === null) return undefined
    const measure = (): void => {
      const labels = scroll.querySelector('.cwl-gantt-labels')?.getBoundingClientRect().width ?? 0
      const nextTimeWidth = Math.max(1, scroll.scrollWidth - labels)
      const visibleWidth = Math.max(1, scroll.clientWidth - labels)
      const next = Math.min(100, (visibleWidth / nextTimeWidth) * 100)
      setVisibleRightPercent((previous) => (Math.abs(previous - next) < 0.5 ? previous : next))
      setTimeWidth((previous) => (Math.abs(previous - nextTimeWidth) < 0.5 ? previous : nextTimeWidth))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [activeScale, fit])

  const rowViews: readonly GanttRowView[] = layout.rows.map((row) => {
    const segments = barSegments(row, data.timeline, nowMs)
    const remainder = remainderRange(row, data, rowsByTask, predecessors, nowMs)
    const barEndMs = row.bar === null ? nowMs : Date.parse(row.bar.end)
    const noteEndMs = remainder?.toMs ?? Math.max(barEndMs, row.expectedEnd === null ? 0 : Date.parse(row.expectedEnd))
    const note = noteForRow(row, data, noteEndMs, nowMs, utcOffset)
    const startMs = row.bar === null ? nowMs : Date.parse(row.bar.start)
    const notePlacement = note === null
      ? null
      : placeNote(
        percentOf(startMs, window.fromMs, window.spanMs),
        percentOf(note.endMs, window.fromMs, window.spanMs),
        visibleRightPercent,
        timeWidth,
        noteTextWidth(note.text),
      )
    return { row, segments, remainder, note, notePlacement }
  })
  const rowViewByTask: ReadonlyMap<TaskId, GanttRowView> = new Map(rowViews.map((view) => [view.row.taskId, view]))

  const selectScale = (next: GanttScale): void => {
    setScale(next)
    setFit(false)
  }

  const fitToWidth = (): void => {
    // 一天以内的计划按小时铺满；更长的跨度保留当前刻度。
    if (!fit && layoutToMs - layoutFromMs < DAY_MS) setScale('hour')
    if (scrollRef.current !== null) scrollRef.current.scrollLeft = 0
    setFit(!fit)
  }

  const header = renderGanttHeader({
    eta,
    deadline,
    activeScale,
    fit,
    onScale: selectScale,
    onFit: fitToWidth,
  })

  const trackModel: GanttTrackModel = {
    data,
    observations,
    predecessors,
    successors,
    rowViewByTask,
    criticalSet,
    window,
    nowMs,
    utcOffset,
    timeWidth,
    nowPercent,
    nowText,
    onFocusInbox,
  }

  return (
    <div
      className="cwl-gantt"
      data-testid="plan-gantt"
      data-scale={activeScale}
      data-fit={fit ? 'true' : undefined}
    >
      {headerSlot !== null ? createPortal(header, headerSlot) : (
        <div className="cwl-gantt-head">{header}</div>
      )}
      <div className="cwl-gantt-scroll" data-testid="gantt-scroll" ref={scrollRef}>
        <div className="cwl-gantt-inner" data-testid="gantt-inner">
          {renderGanttLabels(groups, rowViewByTask)}
          <div className="cwl-gantt-time">
            <div className="cwl-gantt-grid" aria-hidden="true">
              <span className="cwl-gantt-gridline" style={{ left: '0%' }} />
              {ticks.map((tick) => {
                const left = percentOf(tick, window.fromMs, window.spanMs)
                if (left <= 0.1 || left >= 99.9) return null
                return (
                  <span
                    className="cwl-gantt-gridline"
                    key={tick}
                    style={{ left: `${left}%` }}
                  />
                )
              })}
            </div>
            {renderGanttAxis({
              ticks,
              fromMs: window.fromMs,
              spanMs: window.spanMs,
              activeScale,
              utcOffset,
              nowPercent,
              timeWidth,
              badgeLeft,
              badgeRight,
            })}
            {renderGanttTracks(groups, trackModel)}
          </div>
        </div>
      </div>
      {renderGanttLegend()}
    </div>
  )
}
