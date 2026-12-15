/**
 * Annotation layer view (L12a, split out of the lab annotation layer):
 * summary card, archive lists, outline portal, rail/gutter/floats, selection
 * toolbar and the document pane. The controller in annotation-layer.tsx owns
 * state; every component here receives the controller context.
 */
import { createPortal } from 'react-dom'
import type { ReactElement } from 'react'
import type { AnnotationThread, Suggestion } from '../../protocol/index.ts'
import { Button } from '../ui/button.tsx'
import { MarkdownText } from './markdown-text.tsx'
import { DocumentOutline } from './document-outline.tsx'
import { Avatar, SuggestionCard, ThreadCard, type CardFrameProps } from './annotation-cards.tsx'
import { DraftCard } from './annotation-draft-card.tsx'
import type { AnnotationContext } from './annotation-layer.tsx'
import { summaryAuthor, summaryText } from './annotation-summary.ts'
import { SUMMARY_ID, railMarkerSpec, type AnchorBox, type Item } from './annotation-items.ts'
import {
  archiveFloatVisible,
  focusedFloatVisible,
  hasOutline,
  layoutKind,
  outlineFlag,
  resolvedToggleLabel,
  tocOpenValue,
} from './annotation-ui.ts'

function AcceptAllError({ failed }: { readonly failed: number }): ReactElement | null {
  if (failed <= 0) return null
  return (
    <p className="cwl-anno-error" role="alert" data-testid="suggestion-accept-all-error">
      {failed} 处没能接受（和前面的修改重叠），请逐处处理。
    </p>
  )
}

function summaryRef(ctx: AnnotationContext): ((el: HTMLElement | null) => void) | undefined {
  return ctx.rail ? undefined : ctx.cardRef(SUMMARY_ID)
}

function summaryStyle(ctx: AnnotationContext): { top: number } | undefined {
  return ctx.rail ? undefined : { top: ctx.tops.get(SUMMARY_ID) ?? 0 }
}

function SuggestionSummary({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  const entries = ctx.openSuggestions
  if (entries.length === 0) return null
  const acceptAllDisabled = ctx.actions === null || ctx.acceptAll.busy
  return (
    <section
      className="cwl-anno-summary"
      data-testid="suggestion-summary"
      data-kind="summary"
      aria-label="待处理建议"
      ref={summaryRef(ctx)}
      style={summaryStyle(ctx)}
    >
      <p className="cwl-anno-summary-head">
        <Avatar author={summaryAuthor(entries)} />
        <span className="cwl-anno-author">建议 {entries.length} 处</span>
      </p>
      <p className="cwl-anno-summary-text">{summaryText(entries)}</p>
      <AcceptAllError failed={ctx.acceptAll.failed} />
      <div className="cwl-anno-actions">
        <Button variant="secondary" className="cwl-btn" testId="suggestion-step" onClick={ctx.stepSuggestion}>
          逐处查看
        </Button>
        <Button
          variant="primary"
          className="cwl-btn"
          testId="suggestion-accept-all"
          disabled={acceptAllDisabled}
          onClick={ctx.acceptAllSuggestions}
        >
          全部接受
        </Button>
      </div>
    </section>
  )
}

function linkedFor(suggestions: readonly Suggestion[], thread: AnnotationThread): readonly Suggestion[] {
  return suggestions.filter((suggestion) => suggestion.threadId === thread.threadId)
}

function ArchivedThreadCard({ ctx, thread }: { readonly ctx: AnnotationContext; readonly thread: AnnotationThread }): ReactElement {
  return (
    <ThreadCard
      thread={thread}
      linked={linkedFor(ctx.suggestions, thread)}
      actions={ctx.actions}
      utcOffsetMinutes={ctx.utcOffsetMinutes}
      active={ctx.activeId === thread.threadId}
      floating={false}
      onActivate={() => ctx.activate(thread.threadId)}
    />
  )
}

function StaleList({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (ctx.stale.length === 0) return null
  return (
    <section className="cwl-anno-list" data-testid="annotation-stale" aria-label="找不到原文的批注">
      <h3 className="cwl-anno-list-title">找不到原文的批注（{ctx.stale.length}）</h3>
      {ctx.stale.map((thread) => (
        <ArchivedThreadCard key={thread.threadId} ctx={ctx} thread={thread} />
      ))}
    </section>
  )
}

function ResolvedList({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (ctx.resolved.length === 0) return null
  return (
    <section className="cwl-anno-list" data-testid="annotation-resolved" aria-label="已解决的批注">
      <Button
        variant="ghost"
        className="cwl-btn cwl-anno-list-toggle"
        testId="annotation-resolved-toggle"
        ariaExpanded={ctx.showResolved}
        onClick={ctx.toggleResolved}
      >
        {resolvedToggleLabel(ctx.showResolved)}已解决的批注（{ctx.resolved.length}）
      </Button>
      {ctx.showResolved
        ? ctx.resolved.map((thread) => <ArchivedThreadCard key={thread.threadId} ctx={ctx} thread={thread} />)
        : null}
    </section>
  )
}

/** Stale and resolved threads: at the end of the gutter or inside the rail's archive popover. */
function ThreadArchive({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  return (
    <>
      <StaleList ctx={ctx} />
      <ResolvedList ctx={ctx} />
    </>
  )
}

function OutlineToggle({ ctx, open }: { readonly ctx: AnnotationContext; readonly open: boolean }): ReactElement | null {
  if (!hasOutline(ctx.outline) || ctx.outlineSlot === null) return null
  return createPortal(
    <Button
      variant="secondary"
      className="cwl-btn cwl-document-threads"
      testId="outline-toggle"
      ariaExpanded={open}
      ariaPressed={open}
      onClick={ctx.toggleOutline}
    >
      目录
    </Button>,
    ctx.outlineSlot,
  )
}

function OutlinePanel({ ctx, open }: { readonly ctx: AnnotationContext; readonly open: boolean }): ReactElement | null {
  if (!hasOutline(ctx.outline) || !open) return null
  return <DocumentOutline entries={ctx.outline} docked={ctx.rootWidth >= 820} docRef={ctx.docRef} />
}

function Outline({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  const open = tocOpenValue(ctx.outlineOpen, ctx.rootWidth)
  return (
    <>
      <OutlineToggle ctx={ctx} open={open} />
      <OutlinePanel ctx={ctx} open={open} />
    </>
  )
}

function suggestionsFlag(count: number): 'true' | undefined {
  return count > 0 ? 'true' : undefined
}

function DocPane({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  return (
    <div
      className="cwl-anno-doc"
      ref={ctx.docRef}
      data-testid="annotated-doc"
      data-suggestions={suggestionsFlag(ctx.openSuggestions.length)}
      onMouseUp={ctx.readSelection}
      onKeyUp={ctx.readSelection}
      onClick={ctx.onDocClick}
    >
      <MarkdownText text={ctx.item.text} className="cwl-document-md" onOpenPath={ctx.onOpenPath} />
    </div>
  )
}

function RailMarker({ ctx, entry, box }: {
  readonly ctx: AnnotationContext
  readonly entry: Exclude<Item, { readonly kind: 'draft' }>
  readonly box: AnchorBox
}): ReactElement {
  const spec = railMarkerSpec(entry)
  return (
    <div className="cwl-anno-marker-slot" style={{ top: box.top }}>
      <Button
        variant="ghost"
        className="cwl-anno-marker"
        testId={`annotation-marker-${entry.id}`}
        ariaLabel={spec.aria}
        ariaPressed={entry.id === ctx.focusId}
        data={{ 'data-kind': entry.kind }}
        onClick={() => ctx.pick(entry.id)}
      >
        {spec.text}
      </Button>
    </div>
  )
}

function RailMarkers({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  return (
    <>
      {ctx.items.map((entry) => {
        const box = ctx.boxes.get(entry.id)
        if (box === undefined || entry.kind === 'draft') return null
        return <RailMarker key={entry.id} ctx={ctx} entry={entry} box={box} />
      })}
    </>
  )
}

function ArchiveMarker({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (!ctx.hasArchive) return null
  return (
    <Button
      variant="ghost"
      className="cwl-anno-marker"
      testId="annotation-archive-marker"
      ariaLabel="已解决和找不到原文的批注"
      ariaPressed={ctx.archiveOpen}
      onClick={ctx.toggleArchive}
    >
      …
    </Button>
  )
}

function Rail({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  return (
    <div className="cwl-anno-rail" data-testid="annotation-rail">
      <ArchiveMarker ctx={ctx} />
      <RailMarkers ctx={ctx} />
    </div>
  )
}

function frameFor(ctx: AnnotationContext, entry: Item, floating: boolean): CardFrameProps {
  return {
    active: entry.id === ctx.focusId,
    floating,
    cardRef: floating ? undefined : ctx.cardRef(entry.id),
    top: floating ? undefined : ctx.tops.get(entry.id),
    onActivate: () => ctx.activate(entry.id),
  }
}

function EntryCard({ ctx, entry, floating }: {
  readonly ctx: AnnotationContext
  readonly entry: Item
  readonly floating: boolean
}): ReactElement {
  const frame = frameFor(ctx, entry, floating)
  if (entry.kind === 'draft') {
    return (
      <DraftCard
        {...frame}
        actions={ctx.actions}
        onCancel={ctx.cancelDraft}
        onSubmit={(text, attachments) => ctx.submitDraft(entry, text, attachments)}
      />
    )
  }
  if (entry.kind === 'suggestion') {
    return <SuggestionCard {...frame} suggestion={entry.suggestion} actions={ctx.actions} utcOffsetMinutes={ctx.utcOffsetMinutes} />
  }
  return <ThreadCard {...frame} thread={entry.thread} linked={entry.linked} actions={ctx.actions} utcOffsetMinutes={ctx.utcOffsetMinutes} />
}

function GutterCards({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  return (
    <>
      {ctx.items.map((entry) => <EntryCard key={entry.id} ctx={ctx} entry={entry} floating={false} />)}
    </>
  )
}

function ArchiveWrap({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (!ctx.hasArchive) return null
  return (
    <div className="cwl-anno-archive" style={{ marginTop: ctx.gutterHeight }}>
      <ThreadArchive ctx={ctx} />
    </div>
  )
}

function Gutter({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  return (
    <div className="cwl-anno-gutter" data-testid="annotation-gutter" style={{ minHeight: ctx.gutterHeight }}>
      <SuggestionSummary ctx={ctx} />
      <GutterCards ctx={ctx} />
      <ArchiveWrap ctx={ctx} />
    </div>
  )
}

function Sidebar({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (!ctx.showThreads) return null
  return ctx.rail ? <Rail ctx={ctx} /> : <Gutter ctx={ctx} />
}

function ArchiveFloat({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (!archiveFloatVisible(ctx.showThreads, ctx.rail, ctx.archiveOpen, ctx.hasArchive)) return null
  return (
    <div className="cwl-anno-float cwl-anno-archive-float">
      <ThreadArchive ctx={ctx} />
    </div>
  )
}

function FocusedFloat({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (!focusedFloatVisible(ctx.showThreads, ctx.rail)) return null
  const focused = ctx.items.find((entry) => entry.id === ctx.focusId)
  if (focused === undefined) return null
  const box = ctx.boxes.get(focused.id)
  if (box === undefined) return null
  return (
    <div className="cwl-anno-float" style={{ top: box.bottom + 6 }}>
      <EntryCard ctx={ctx} entry={focused} floating />
    </div>
  )
}

function SelectionToolbar({ ctx }: { readonly ctx: AnnotationContext }): ReactElement | null {
  if (ctx.toolbar === null || ctx.actions === null) return null
  return (
    <div
      className="cwl-anno-toolbar"
      role="toolbar"
      aria-label="选中文字"
      data-testid="selection-toolbar"
      style={{ left: ctx.toolbar.x, top: ctx.toolbar.y }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <Button variant="ghost" className="cwl-btn" testId="selection-comment" onClick={ctx.startDraft}>
        批注
      </Button>
    </div>
  )
}

/** Root of the annotation layer: outline + body grid + gutter/rail + floats + toolbar. */
export function AnnotationRoot({ ctx }: { readonly ctx: AnnotationContext }): ReactElement {
  const layout = layoutKind(ctx.showThreads, ctx.rail)
  return (
    <div
      className="cwl-anno"
      data-testid="annotated-document"
      data-layout={layout}
      data-outline={outlineFlag(ctx.outline)}
      ref={ctx.rootRef}
      onKeyDown={ctx.onKeyDown}
    >
      {layout === 'rail' ? <SuggestionSummary ctx={ctx} /> : null}
      <div className="cwl-anno-wrap">
        <Outline ctx={ctx} />
        <div className="cwl-anno-grid" ref={ctx.gridRef}>
          <DocPane ctx={ctx} />
          <Sidebar ctx={ctx} />
          <ArchiveFloat ctx={ctx} />
          <FocusedFloat ctx={ctx} />
          <SelectionToolbar ctx={ctx} />
        </div>
      </div>
    </div>
  )
}
