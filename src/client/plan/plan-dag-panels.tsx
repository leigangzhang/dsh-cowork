/**
 * DAG 视图的头部工具栏、补丁条、图例、选中任务摘要与右侧详情栏。
 *
 * 从 plan-dag.tsx 拆出以保持单文件在读取上限内；行为与样式类名保持不变。
 */
import type { ReactElement } from 'react'
import type { Viewport } from '@xyflow/react'
import type {
  InboxItem,
  IsoTime,
  PatchProposal,
  Task,
  TopicView,
} from '../../protocol/index.ts'
import type { TaskObservation } from '../../domains/plan/plan-observe.ts'
import { openCoworkPanel, openDocument } from './host-actions.ts'
import type { NodeDiff, PatchOverlay } from './patch-preview.ts'
import { Button } from '../ui/button.tsx'
import { Chip } from '../ui/chip.tsx'
import { formatClock, formatMinutes, formatTokens, type TaskListDisplay } from './plan-view-data.ts'

export const DIFF_LABEL: Readonly<Record<NodeDiff, string>> = { added: '补丁新增', changed: '补丁修改', removed: '补丁取消' }

function patchTitle(reason: string): string {
  const line = reason.split('\n')[0]?.trim() ?? ''
  return line === '' ? '未说明原因' : line
}

function relativeUpdateMinutes(minutes: number): string {
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${Math.round(minutes)} 分钟前`
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} 小时前`
  return `${Math.floor(minutes / (24 * 60))} 天前`
}

function relativeUpdate(at: IsoTime | null, now: IsoTime): string {
  if (at === null) return '—'
  const minutes = (Date.parse(now) - Date.parse(at)) / 60_000
  if (!Number.isFinite(minutes)) return '—'
  return relativeUpdateMinutes(minutes)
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

export function DagToolbar(props: DagToolbarProps): ReactElement {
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

function patchBarInputs(
  previewOn: boolean,
  proposal: PatchProposal | null,
  overlay: PatchOverlay | null,
): { readonly proposal: PatchProposal; readonly overlay: PatchOverlay } | null {
  if (!previewOn || proposal === null || overlay === null) return null
  return { proposal, overlay }
}

function PatchBarActions({
  proposal,
  onResolveInbox,
}: {
  readonly proposal: PatchProposal
  readonly onResolveInbox?: (itemId: string, actionId: string) => void
}): ReactElement | null {
  if (onResolveInbox === undefined) return null
  return (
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
  )
}

export function DagPatchBar({ previewOn, proposal, overlay, onToggle, onResolveInbox }: DagPatchBarProps): ReactElement | null {
  const inputs = patchBarInputs(previewOn, proposal, overlay)
  if (inputs === null) return null
  const { proposal: currentProposal, overlay: currentOverlay } = inputs
  return (
    <div className="cwl-dag-patch" data-testid="dag-patch" role="group" aria-label="待批准的补丁">
      <Chip className="cwl-chip" tone="warn">待批准</Chip>
      <span className="cwl-dag-patch-title" title={currentProposal.patch.reason}>补丁：{patchTitle(currentProposal.patch.reason)}</span>
      <span className="cwl-dag-patch-counts" data-testid="dag-patch-counts">
        新增 {currentOverlay.counts.added} · 修改 {currentOverlay.counts.changed} · 取消 {currentOverlay.counts.removed}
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
      <PatchBarActions proposal={currentProposal} onResolveInbox={onResolveInbox} />
    </div>
  )
}

export function DagLegend({ compact }: { readonly compact: boolean }): ReactElement {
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

function summaryTopicPrefix(topic: TopicView | null): string {
  return topic === null ? '' : `主题「${topic.title}」`
}

function summaryResumeSuffix(topic: TopicView | null): string {
  return topic !== null && topic.resumeCount > 0 ? `续 ${topic.resumeCount} · ` : ''
}

function summaryMergeQueueSuffix(mergeQueueIndex: number): string {
  return mergeQueueIndex >= 0 ? ` · 合并队列第 ${mergeQueueIndex + 1} 位` : ''
}

function SummaryDocumentButton({
  doc,
  title,
}: {
  readonly doc: string | null
  readonly title: string
}): ReactElement | null {
  if (doc === null) return null
  return (
    <button
      type="button"
      className="cwl-dag-footer-link"
      data-testid="dag-open-document"
      onClick={() => openDocument(doc, title)}
    >
      契约（工作项）
    </button>
  )
}

export function DagSummary({ current, topic, doc, mergeQueueIndex, now }: DagSummaryProps): ReactElement {
  return (
    <div className="cwl-dag-summary" data-testid="dag-summary" aria-label="选中任务">
      <span className="cwl-dag-summary-title">{current.taskId} {current.title}</span>
      <span className="cwl-dag-summary-meta">
        {summaryTopicPrefix(topic)}
        {summaryResumeSuffix(topic)}
        心跳 {relativeUpdate(current.lastProgressAt, now)}
        {summaryMergeQueueSuffix(mergeQueueIndex)}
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
        <SummaryDocumentButton doc={doc} title={current.title} />
      </span>
    </div>
  )
}

export function DagDetailEmpty({ preview }: { readonly preview: boolean }): ReactElement {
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

function hasFooterContent(
  doc: string | null,
  inbox: InboxItem | null,
  onFocusInbox?: (itemId: string) => void,
): boolean {
  return doc !== null || (inbox !== null && onFocusInbox !== undefined)
}

function FooterInboxButton({
  inbox,
  onFocusInbox,
}: {
  readonly inbox: InboxItem | null
  readonly onFocusInbox?: (itemId: string) => void
}): ReactElement | null {
  if (inbox === null || onFocusInbox === undefined) return null
  return (
    <button
      type="button"
      className="cwl-dag-footer-link"
      data-testid="dag-open-inbox"
      onClick={() => onFocusInbox(inbox.itemId)}
    >
      去收件箱
    </button>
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
  if (!hasFooterContent(doc, inbox, onFocusInbox)) return null
  return (
    <div className="cwl-dag-footer-links">
      <SummaryDocumentButton doc={doc} title={title} />
      <FooterInboxButton inbox={inbox} onFocusInbox={onFocusInbox} />
    </div>
  )
}

export function DagDetail(props: DagDetailProps): ReactElement {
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
