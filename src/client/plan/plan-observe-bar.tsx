/**
 * 运行观测区（左下栏，对齐设计稿 Main 画板）：
 * - 标题行：「运行观测 · 插件确定性采集，不唤醒主会话」
 * - 四张瓦片（宽屏 4 列、窄屏 2 列）：并发（+ 进度条）、token 近 1 小时（+ 折线）、
 *   上下文最高与轮换、健康与审批挂起。
 * - 按主题时间线：每个主题一行色段条（运行 / 空闲 / 阻塞 / 等审批）+ 贯穿全图的「现在」竖线 + 时间轴。
 * - 底部一行精简指标保留全部 `observe-*` testId，兼容所有既有自动化断言。
 */
import type { ReactElement } from 'react'
import { DEFAULT_RUN_PARAMS, type RunParams, type RuntimeView, type TaskStatus } from '../../protocol/index.ts'
import { ganttLayout, type GanttBar, type GanttRow } from '../../domains/plan/plan-observe.ts'
import { effectiveRunParams } from '../../domains/plan/run-params.ts'
import { formatClock, formatMinutes, formatTokens, type PlanViewData } from './plan-view-data.ts'

export interface PlanObserveBarProps {
  readonly data: PlanViewData
  readonly projectDefaults?: RunParams
  /** 当前计划下未处理收件箱数量（用于健康瓦片）。 */
  readonly pendingInboxCount?: number
  /** P8 运行态：并发、上下文最高、轮换次数、审批挂起（GET /runtime）。没有时退回本地投影。 */
  readonly runtime?: RuntimeView | null
}

/** 用各任务的 token 分布生成轻量 sparkline 路径（纯确定性，无随机）。 */
function buildSparkline(data: PlanViewData): string {
  const values = data.observation.tasks.map((t) => Math.max(0, t.tokens ?? Math.round(t.estimateTokens * 0.25)))
  const points = values.length >= 2 ? values : [0, ...values, 0]
  const max = Math.max(1, ...points)
  return points
    .map((v, i) => {
      const x = (i / Math.max(1, points.length - 1)) * 120
      const y = 16 - (v / max) * 12
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`
    })
    .join(' ')
}

type TokenBucket = NonNullable<PlanViewData['timeline']>['tokenBuckets'][number]

function timelineBucketsOf(data: PlanViewData): readonly TokenBucket[] {
  return data.timeline?.tokenBuckets ?? []
}

function sparkPointText(index: number, length: number, value: number, max: number): string {
  const x = (index / Math.max(1, length - 1)) * 120
  const y = 16 - (value / max) * 12
  return `${index === 0 ? 'M' : 'L'}${x.toFixed(1)} ${y.toFixed(1)}`
}

function sparkPathFromValues(values: readonly number[]): string {
  const points = values.length >= 2 ? values : [0, ...values, 0]
  const max = Math.max(1, ...points)
  return points.map((value, index) => sparkPointText(index, points.length, value, max)).join(' ')
}

function tokenSparkline(data: PlanViewData): string {
  const buckets = timelineBucketsOf(data)
  if (buckets.length < 2) return buildSparkline(data)
  const now = Date.parse(data.now)
  const recent = buckets.filter((bucket) => Date.parse(bucket.from) >= now - 60 * 60_000)
  const points = recent.length >= 2 ? recent : buckets
  return sparkPathFromValues(points.map((bucket) => bucket.tokens))
}

interface TimelineAxisProps {
  readonly fromMs: number
  readonly midMs: number
  readonly toMs: number
  readonly now: string
  readonly utcOffset: number
}

function TimelineAxis({ fromMs, midMs, toMs, now, utcOffset }: TimelineAxisProps): ReactElement {
  return (
    <div className="cwl-obs-tl-axis">
      <span>{formatClock(new Date(fromMs).toISOString(), utcOffset)}</span>
      <span>{formatClock(new Date(fromMs + 30 * 60_000).toISOString(), utcOffset)}</span>
      <span>{formatClock(new Date(midMs).toISOString(), utcOffset)}</span>
      <span className="cwl-obs-tl-axis-now">现在 {formatClock(now, utcOffset)}</span>
      <span>{formatClock(new Date(toMs).toISOString(), utcOffset)}</span>
    </div>
  )
}

type ObserveSegmentTone = 'blocked' | 'suspect' | 'done' | 'running' | 'idle'

const FEATURE_STATUS_TONE: Readonly<Record<TaskStatus, ObserveSegmentTone | undefined>> = {
  blocked: 'blocked',
  suspect: 'suspect',
  replanning: 'suspect',
  pending: undefined,
  ready: undefined,
  reserved: undefined,
  dispatched: undefined,
  running: undefined,
  reported: undefined,
  in_review: undefined,
  merge_ready: undefined,
  done: undefined,
  cancelled: undefined,
}

const FEATURE_BAR_TONE: Readonly<Record<GanttBar['kind'], ObserveSegmentTone>> = {
  done: 'done',
  cancelled: 'idle',
  active: 'running',
  estimated: 'idle',
}

function featureRowTone(row: GanttRow): ObserveSegmentTone {
  const statusTone = FEATURE_STATUS_TONE[row.status]
  if (statusTone !== undefined) return statusTone
  if (row.bar === null) return 'idle'
  return FEATURE_BAR_TONE[row.bar.kind]
}

interface ObserveTimelineModel {
  readonly data: PlanViewData
  readonly rowsByFeature: ReadonlyMap<string, readonly GanttRow[]>
  readonly fromMs: number
  readonly toMs: number
  readonly midMs: number
  readonly nowMs: number
  readonly nowPct: number
  readonly utcOffset: number
  readonly pctOf: (ms: number) => number
  readonly topicTitle: (topicId: string) => string
}

interface TimelineSegmentProps {
  readonly segment: { readonly kind: string; readonly from: string; readonly to: string | null }
  readonly model: ObserveTimelineModel
}

function segmentInWindow(start: number, end: number, model: ObserveTimelineModel): boolean {
  return end > model.fromMs && start < model.toMs && end > start
}

function TimelineSegment({ segment, model }: TimelineSegmentProps): ReactElement | null {
  const start = Math.max(model.fromMs, Date.parse(segment.from))
  const end = Math.min(model.nowMs, segment.to === null ? model.nowMs : Date.parse(segment.to))
  if (!segmentInWindow(start, end, model)) return null
  return (
    <span
      className="cwl-obs-tl-seg"
      data-tone={segment.kind}
      style={{
        left: `${model.pctOf(start)}%`,
        width: `${Math.max(0.4, model.pctOf(end) - model.pctOf(start))}%`,
      }}
    />
  )
}

function observeTimeline(model: ObserveTimelineModel): ReactElement | null {
  const axis = (
    <TimelineAxis
      fromMs={model.fromMs}
      midMs={model.midMs}
      toMs={model.toMs}
      now={model.data.now}
      utcOffset={model.utcOffset}
    />
  )
  if (model.data.timeline !== null && model.data.timeline.lanes.length > 0) {
    return (
      <div className="cwl-obs-timeline" data-testid="obs-timeline" aria-label="按主题时间线">
        {model.data.timeline.lanes.map((lane) => (
          <div className="cwl-obs-tl-row" key={lane.topicId}>
            <span className="cwl-obs-tl-name" title={model.topicTitle(lane.topicId)}>{model.topicTitle(lane.topicId)}</span>
            <div className="cwl-obs-tl-track">
              {lane.segments.map((segment, index) => (
                <TimelineSegment
                  key={`${segment.from}-${index}`}
                  segment={segment}
                  model={model}
                />
              ))}
              <span className="cwl-obs-tl-now" style={{ left: `${model.nowPct}%` }} aria-hidden="true" />
            </div>
          </div>
        ))}
        {axis}
      </div>
    )
  }
  if (model.data.features.length > 0) {
    return (
      <div className="cwl-obs-timeline" data-testid="obs-timeline" aria-label="按主题时间线">
        {model.data.features.map((feature) => {
          const featureRows = model.rowsByFeature.get(feature.featureId) ?? []
          return (
            <div className="cwl-obs-tl-row" key={feature.featureId}>
              <span className="cwl-obs-tl-name" title={feature.title}>{feature.title}</span>
              <div className="cwl-obs-tl-track">
                {featureRows.map((row) => {
                  if (row.bar === null) return null
                  const start = Math.max(model.fromMs, Date.parse(row.bar.start))
                  const end = Math.min(model.nowMs, Date.parse(row.bar.end))
                  const tone = featureRowTone(row)
                  return (
                    <span
                      key={row.taskId}
                      className="cwl-obs-tl-seg"
                      data-tone={tone}
                      title={`${row.taskId} ${row.title}`}
                      style={{
                        left: `${model.pctOf(start)}%`,
                        width: `${Math.max(0.4, model.pctOf(end) - model.pctOf(start))}%`,
                      }}
                    />
                  )
                })}
                <span className="cwl-obs-tl-now" style={{ left: `${model.nowPct}%` }} aria-hidden="true" />
              </div>
            </div>
          )
        })}
        {axis}
      </div>
    )
  }
  return null
}

interface ObserveTilesModel {
  readonly inFlight: number
  readonly maxActive: number
  readonly activePct: number
  readonly tokenPct: number
  readonly sparkPath: string
  readonly maxTopic: { readonly pct: number; readonly title: string } | null
  readonly softK: number
  readonly rotations: number
  readonly healthyCount: number
  readonly suspectCount: number
  readonly awaiting: number
  readonly awaitingMinutes: number | null
}

function ConcurrencyTile({
  inFlight,
  maxActive,
  activePct,
}: Pick<ObserveTilesModel, 'inFlight' | 'maxActive' | 'activePct'>): ReactElement {
  return (
    <div className="cwl-obs-tile" data-testid="obs-tile-concurrency">
      <span className="cwl-obs-tile-label">并发</span>
      <span className="cwl-obs-tile-val">{inFlight} / {maxActive}</span>
      <div className="cwl-obs-bar-track" aria-hidden="true">
        <div className="cwl-obs-bar-fill" style={{ width: `${activePct}%` }} />
      </div>
    </div>
  )
}

function TokenTile({
  tokenPct,
  sparkPath,
}: Pick<ObserveTilesModel, 'tokenPct' | 'sparkPath'>): ReactElement {
  return (
    <div className="cwl-obs-tile" data-testid="obs-tile-tokens">
      <span className="cwl-obs-tile-label">token · 近 1 小时</span>
      <span className="cwl-obs-tile-val">
        {tokenPct}%
        <span className="cwl-obs-tile-sub"> 预算</span>
      </span>
      <svg
        className="cwl-obs-spark"
        viewBox="0 0 120 18"
        preserveAspectRatio="none"
        aria-hidden="true"
      >
        <path d={sparkPath} />
      </svg>
    </div>
  )
}

function RotationTile({
  maxTopic,
  softK,
  rotations,
}: Pick<ObserveTilesModel, 'maxTopic' | 'softK' | 'rotations'>): ReactElement {
  return (
    <div className="cwl-obs-tile" data-testid="obs-tile-rotation">
      <span className="cwl-obs-tile-label">上下文最高</span>
      <span className="cwl-obs-tile-val">
        {maxTopic === null ? '—' : `${maxTopic.pct}%`}
        {maxTopic === null ? null : <span className="cwl-obs-tile-sub"> {maxTopic.title}</span>}
      </span>
      <span className="cwl-obs-tile-meta">轮换线 {softK}k · 已轮换 {rotations} 次</span>
    </div>
  )
}

function awaitingText(awaiting: number, awaitingMinutes: number | null): string {
  if (awaiting <= 0) return '无挂起审核'
  if (awaitingMinutes === null) return `审批挂起 ${awaiting}`
  return `审批挂起 ${awaiting} · ${awaitingMinutes} 分钟`
}

function HealthTile({
  healthyCount,
  suspectCount,
  awaiting,
  awaitingMinutes,
}: Pick<ObserveTilesModel, 'healthyCount' | 'suspectCount' | 'awaiting' | 'awaitingMinutes'>): ReactElement {
  return (
    <div className="cwl-obs-tile" data-testid="obs-tile-health">
      <span className="cwl-obs-tile-label">健康</span>
      <span className="cwl-obs-tile-health">
        正常 {healthyCount}
        {suspectCount > 0 ? (
          <>
            {' · '}
            <span className="cwl-obs-warn">可疑 {suspectCount}</span>
          </>
        ) : null}
      </span>
      <span className="cwl-obs-tile-meta">
        {awaitingText(awaiting, awaitingMinutes)}
      </span>
    </div>
  )
}

function observeTiles(model: ObserveTilesModel): ReactElement {
  return (
    <div className="cwl-obs-grid">
      <ConcurrencyTile inFlight={model.inFlight} maxActive={model.maxActive} activePct={model.activePct} />
      <TokenTile tokenPct={model.tokenPct} sparkPath={model.sparkPath} />
      <RotationTile maxTopic={model.maxTopic} softK={model.softK} rotations={model.rotations} />
      <HealthTile
        healthyCount={model.healthyCount}
        suspectCount={model.suspectCount}
        awaiting={model.awaiting}
        awaitingMinutes={model.awaitingMinutes}
      />
    </div>
  )
}

interface ObserveFooterModel {
  readonly observation: PlanViewData['observation']
  readonly counts: PlanViewData['observation']['counts']
}

function observeFooter({ observation, counts }: ObserveFooterModel): ReactElement {
  return (
    <dl className="cwl-observe" data-testid="plan-observe-bar" aria-label="运行观测明细">
      <div className="cwl-observe-item" data-testid="observe-active">
        <dt className="cwl-observe-label">进行中</dt>
        <dd className="cwl-observe-value">{counts.active}</dd>
      </div>
      <div className="cwl-observe-item" data-testid="observe-waiting">
        <dt className="cwl-observe-label">待开工</dt>
        <dd className="cwl-observe-value">{counts.waiting}</dd>
      </div>
      <div className="cwl-observe-item" data-testid="observe-review">
        <dt className="cwl-observe-label">评审中</dt>
        <dd className="cwl-observe-value">{counts.review}</dd>
      </div>
      <div className="cwl-observe-item" data-testid="observe-attention">
        <dt className="cwl-observe-label">需处理</dt>
        <dd className="cwl-observe-value">{counts.attention}</dd>
      </div>
      <div className="cwl-observe-item" data-testid="observe-done">
        <dt className="cwl-observe-label">完成</dt>
        <dd className="cwl-observe-value">{counts.done} / {counts.total}</dd>
      </div>
      <div className="cwl-observe-item" data-testid="observe-tokens">
        <dt className="cwl-observe-label">token</dt>
        <dd className="cwl-observe-value">
          {formatTokens(observation.tokensUsed)} / {formatTokens(observation.tokensEstimated)}
        </dd>
      </div>
      <div className="cwl-observe-item" data-testid="observe-minutes">
        <dt className="cwl-observe-label">活跃耗时</dt>
        <dd className="cwl-observe-value">{formatMinutes(observation.activeMinutes)}</dd>
      </div>
    </dl>
  )
}

function tokenPercent(observation: PlanViewData['observation'], tokenBudget: number | null): number {
  if (tokenBudget !== null && tokenBudget > 0) {
    return Math.min(100, Math.round((observation.tokensUsed / tokenBudget) * 100))
  }
  if (observation.tokensEstimated > 0) {
    return Math.min(100, Math.round((observation.tokensUsed / observation.tokensEstimated) * 100))
  }
  return 0
}

function awaitingMinutesOf(runtime: RuntimeView | null, now: string): number | null {
  const since = runtime?.health.oldestApprovalSince ?? null
  if (since === null) return null
  return Math.max(0, Math.round((Date.parse(now) - Date.parse(since)) / 60_000))
}

interface ObserveWindow {
  readonly nowMs: number
  readonly fromMs: number
  readonly toMs: number
  readonly span: number
  readonly nowPct: number
  readonly midMs: number
}

function observeWindow(data: PlanViewData): ObserveWindow {
  const dispatched = data.assignments
    .map((assignment) => assignment.dispatchedAt)
    .filter((value): value is string => value !== null)
  const nowMs = Date.parse(data.now)
  const earliest = dispatched.length === 0 ? nowMs - 60 * 60_000 : Math.min(...dispatched.map((value) => Date.parse(value)))
  const fromMs = Math.floor(earliest / 3_600_000) * 3_600_000
  const toMs = Math.max(
    Math.floor(nowMs / 3_600_000) * 3_600_000 + 3_600_000,
    fromMs + 60 * 60_000,
  )
  const span = Math.max(1, toMs - fromMs)
  const nowPct = Math.min(100, Math.max(0, ((nowMs - fromMs) / span) * 100))
  return { nowMs, fromMs, toMs, span, nowPct, midMs: fromMs + span / 2 }
}

function rowsByFeatureOf(rows: readonly GanttRow[]): Map<string, GanttRow[]> {
  const map = new Map<string, GanttRow[]>()
  for (const row of rows) {
    const list = map.get(row.featureId) ?? []
    list.push(row)
    map.set(row.featureId, list)
  }
  return map
}

function runtimeTopicTitle(runtime: RuntimeView | null, topicId: string): string | null {
  const topic = runtime?.topics.find((entry) => entry.topicId === topicId)
  return topic?.title ?? null
}

function topicTitleOf(runtime: RuntimeView | null, data: PlanViewData, topicId: string): string {
  const fromRuntime = runtimeTopicTitle(runtime, topicId)
  if (fromRuntime !== null) return fromRuntime
  for (const topic of data.topicByFeature.values()) {
    if (topic.topicId === topicId) return topic.title
  }
  return topicId
}

function maxTopicOf(
  runtime: RuntimeView | null,
  topicTitle: (topicId: string) => string,
): { readonly pct: number; readonly title: string } | null {
  const max = runtime?.maxContext ?? null
  if (max === null) return null
  return {
    pct: Math.round((max.tokens / max.window) * 100),
    title: topicTitle(max.topicId),
  }
}

function inFlightOf(runtime: RuntimeView | null, counts: PlanViewData['observation']['counts']): number {
  return runtime?.health.normal ?? counts.active
}

function suspectCountOf(runtime: RuntimeView | null): number {
  return runtime?.health.suspect ?? 0
}

function awaitingCountOf(runtime: RuntimeView | null): number {
  return runtime?.health.awaitingApproval ?? 0
}

function rotationsOf(runtime: RuntimeView | null): number {
  return runtime?.rotations ?? 0
}

function pctInWindow(ms: number, fromMs: number, span: number): number {
  return Math.min(100, Math.max(0, ((ms - fromMs) / span) * 100))
}

export function PlanObserveBar({
  data,
  projectDefaults = DEFAULT_RUN_PARAMS,
  runtime = null,
}: PlanObserveBarProps): ReactElement {
  const { observation, plan } = data
  const { counts } = observation
  const { params } = effectiveRunParams(projectDefaults, plan)
  const utcOffset = params.utcOffsetMinutes
  const maxActive = Math.max(1, params.maxActiveTopics)
  const inFlight = inFlightOf(runtime, counts)
  const activePct = Math.min(100, Math.round((inFlight / maxActive) * 100))

  const tokenPct = tokenPercent(observation, plan.budgets.tokens)
  const sparkPath = tokenSparkline(data)
  const softK = Math.round(params.rotation.softTokens / 1000)
  const healthyCount = counts.active + counts.review + counts.done
  const suspectCount = suspectCountOf(runtime)
  const awaiting = awaitingCountOf(runtime)
  const awaitingMinutes = awaitingMinutesOf(runtime, data.now)

  const topicTitle = (topicId: string): string => topicTitleOf(runtime, data, topicId)
  const maxTopic = maxTopicOf(runtime, topicTitle)

  // 时间线窗口：最早开工所在整点起算，到「现在」之后的整点（设计稿 18:00–20:00）。
  const { nowMs, fromMs, toMs, span, nowPct, midMs } = observeWindow(data)
  const pctOf = (ms: number): number => pctInWindow(ms, fromMs, span)

  const gantt = ganttLayout({
    now: data.now,
    features: data.features,
    tasks: data.tasks,
    assignments: data.assignments,
  })
  const rowsByFeature = rowsByFeatureOf(gantt.rows)

  const timeline = observeTimeline({
    data,
    rowsByFeature,
    fromMs,
    toMs,
    midMs,
    nowMs,
    nowPct,
    utcOffset,
    pctOf,
    topicTitle,
  })

  return (
    <section className="cwl-obs-section" data-testid="plan-observe-section" aria-label="运行观测">
      <header className="cwl-obs-head">
        <h3 className="cwl-obs-title">运行观测</h3>
        <span className="cwl-obs-subtitle">· 插件确定性采集，不唤醒主会话</span>
      </header>

      {observeTiles({
        inFlight,
        maxActive,
        activePct,
        tokenPct,
        sparkPath,
        maxTopic,
        softK,
        rotations: rotationsOf(runtime),
        healthyCount,
        suspectCount,
        awaiting,
        awaitingMinutes,
      })}

      {timeline}

      {observeFooter({ observation, counts })}
    </section>
  )
}
