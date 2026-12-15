/**
 * Annotation layer DOM side effects (L12a): suggestion previews written into
 * the host-rendered Markdown, anchor measurement, CSS Custom Highlight
 * registration, selection geometry and card heights.
 *
 * Browser lane: exercised by the real-browser specs, not the Node unit lane.
 * The pure rules live in annotation-items.ts / annotation-summary.ts; each
 * function here stays at cyclomatic complexity 4 or below and 60 lines or
 * fewer.
 */
import type { LeafBlock } from './annotation-dom.ts'
import { collectBlocks, rangeToSource, setHighlight, sourceToRanges } from './annotation-dom.ts'
import type { AnchorBox, Item, OpenSuggestion } from './annotation-items.ts'
import { CARD_TOP_OFFSET, focusedStandaloneSuggestions } from './annotation-items.ts'
import { suggestionPreview, type SuggestionPreview } from './annotation-summary.ts'

/** CSS Custom Highlight names: threads, the active card and pending-suggestion quotes. */
export const HIGHLIGHTS = {
  thread: 'cwl-anno',
  active: 'cwl-anno-active',
  suggestion: 'cwl-anno-sugg',
} as const

/** Geometry of the selection toolbar, relative to the body grid. */
export interface ToolbarState {
  readonly x: number
  readonly y: number
  readonly start: number
  readonly end: number
}

/** One inline preview inserted into a text node, with the split it must undo on cleanup. */
interface InlinePreview {
  readonly ins: HTMLElement
  readonly prefix: Text
  readonly suffix: Text | null
  /** Text node value before insertion; React changing the source means the suffix is not merged back. */
  readonly prefixValue: string
}

/** Nodes the annotation layer added to the body and must remove before re-measuring. */
export interface PreviewSink {
  readonly inline: InlinePreview[]
  readonly blocks: HTMLElement[]
}

interface SplitTarget {
  readonly prefix: Text
  readonly suffix: Text | null
  readonly parent: Node
}

function splitTextAt(prefix: Text, offset: number): Text | null {
  return offset < prefix.length ? prefix.splitText(offset) : null
}

function splitAtEnd(range: Range): SplitTarget | null {
  if (range.endContainer.nodeType !== Node.TEXT_NODE) return null
  const prefix = range.endContainer as Text
  const parent = prefix.parentNode
  if (parent === null || range.endOffset <= 0) return null
  return { prefix, suffix: splitTextAt(prefix, range.endOffset), parent }
}

function textValueOf(node: Text): string {
  return node.nodeValue ?? ''
}

function insertBefore(preview: SplitTarget, ins: HTMLElement): void {
  preview.parent.insertBefore(ins, preview.suffix ?? preview.prefix.nextSibling)
}

/** Insert an inline `<ins>` at the anchor end; split the text node and clean up on removal. */
function insertInlinePreview(range: Range, id: string, text: string, sink: InlinePreview[]): void {
  const target = splitAtEnd(range)
  if (target === null) return
  const owner = range.startContainer.ownerDocument
  if (owner === null) return
  const ins = owner.createElement('ins')
  ins.className = 'cwl-anno-ins-inline'
  ins.setAttribute('data-testid', `suggestion-inline-${id}`)
  ins.textContent = text
  insertBefore(target, ins)
  sink.push({ ins, prefix: target.prefix, suffix: target.suffix, prefixValue: textValueOf(target.prefix) })
}

function nearestChildOf(root: Element, start: Node): HTMLElement | null {
  let top: HTMLElement | null = start instanceof HTMLElement ? start : start.parentElement
  while (top !== null && top.parentElement !== root) top = top.parentElement
  return top
}

/** The top-level block under the Markdown root (a table cell resolves to the whole table). */
function topBlockOf(root: Element, start: Node): HTMLElement | null {
  const top = nearestChildOf(root, start)
  return top !== null && top.parentElement === root ? top : null
}

/** Insert a green new block after the anchor's top-level block. */
function insertBlockPreview(root: Element, range: Range, id: string, text: string, sink: HTMLElement[]): void {
  const owner = range.startContainer.ownerDocument
  if (owner === null) return
  const top = topBlockOf(root, range.startContainer)
  if (top === null) return
  const block = owner.createElement('div')
  block.className = 'cwl-anno-ins-block'
  block.setAttribute('data-testid', `suggestion-block-${id}`)
  block.textContent = text
  root.insertBefore(block, top.nextSibling)
  sink.push(block)
}

/** Write one suggestion's preview into the body and record the ranges it covers. */
function paintEntry(
  root: Element,
  blocks: readonly LeafBlock[],
  entry: OpenSuggestion,
  ranges: Map<string, readonly Range[]>,
  marked: Range[],
  sink: PreviewSink,
): void {
  const entryRanges = sourceToRanges(blocks, entry.start, entry.end)
  ranges.set(entry.suggestion.suggestionId, entryRanges)
  const preview = suggestionPreview(entry.suggestion)
  if (preview === null) return
  const last = entryRanges[entryRanges.length - 1]
  if (last === undefined) return
  applyPreview(root, last, entry, preview, entryRanges, marked, sink)
}

function applyPreview(
  root: Element,
  last: Range,
  entry: OpenSuggestion,
  preview: SuggestionPreview,
  entryRanges: readonly Range[],
  marked: Range[],
  sink: PreviewSink,
): void {
  const id = entry.suggestion.suggestionId
  if (preview.kind === 'block') {
    insertBlockPreview(root, last, id, preview.text, sink.blocks)
    return
  }
  if (preview.markAnchor) marked.push(...entryRanges)
  insertInlinePreview(last, id, preview.text, sink.inline)
}

/** Paint every pending suggestion preview into the body; return source ranges and struck ranges. */
export function paintSuggestionPreviews(
  root: Element,
  blocks: readonly LeafBlock[],
  entries: readonly OpenSuggestion[],
  sink: PreviewSink,
): { readonly ranges: ReadonlyMap<string, readonly Range[]>; readonly marked: readonly Range[] } {
  const ranges = new Map<string, readonly Range[]>()
  const marked: Range[] = []
  for (const entry of entries) paintEntry(root, blocks, entry, ranges, marked, sink)
  return { ranges, marked }
}

function mergePrefix(prefix: Text, prefixValue: string, suffix: Text): void {
  if (!prefix.isConnected) return
  if (prefix.nodeValue !== prefixValue) return
  prefix.appendData(suffix.data)
}

function restoreInline(preview: InlinePreview): void {
  preview.ins.remove()
  const suffix = preview.suffix
  if (suffix === null || !suffix.isConnected) return
  mergePrefix(preview.prefix, preview.prefixValue, suffix)
  suffix.remove()
}

/** Remove all preview nodes and merge split text nodes back where React has not rewritten them. */
export function clearPreviewNodes(sink: PreviewSink): void {
  for (const preview of [...sink.inline].reverse()) restoreInline(preview)
  for (const block of sink.blocks) block.remove()
}

function rangeBox(ranges: readonly Range[], origin: number): AnchorBox | null {
  const first = ranges[0]
  const last = ranges[ranges.length - 1]
  if (first === undefined || last === undefined) return null
  return {
    top: first.getBoundingClientRect().top - origin - CARD_TOP_OFFSET,
    bottom: last.getBoundingClientRect().bottom - origin,
  }
}

function classifyEntry(
  entry: Item,
  ranges: readonly Range[],
  focusId: string | null,
  threadRanges: Range[],
  activeRanges: Range[],
): void {
  if (entry.id === focusId) {
    activeRanges.push(...ranges)
    return
  }
  if (entry.kind === 'thread') threadRanges.push(...ranges)
}

function standaloneRanges(
  openSuggestions: readonly OpenSuggestion[],
  items: readonly Item[],
  focusId: string | null,
  suggestionRanges: ReadonlyMap<string, readonly Range[]>,
): Range[] {
  const active: Range[] = []
  for (const entry of focusedStandaloneSuggestions(openSuggestions, items, focusId)) {
    const ranges = suggestionRanges.get(entry.suggestion.suggestionId)
    if (ranges !== undefined && ranges.length > 0) active.push(...ranges)
  }
  return active
}

/** Measure every placed card's anchor box and collect thread / active highlight ranges. */
export function measureAnnotationBoxes(
  grid: HTMLElement,
  blocks: readonly LeafBlock[],
  items: readonly Item[],
  openSuggestions: readonly OpenSuggestion[],
  focusId: string | null,
  suggestionRanges: ReadonlyMap<string, readonly Range[]>,
): { readonly boxes: ReadonlyMap<string, AnchorBox>; readonly threadRanges: readonly Range[]; readonly activeRanges: readonly Range[] } {
  const origin = grid.getBoundingClientRect().top
  const boxes = new Map<string, AnchorBox>()
  const threadRanges: Range[] = []
  const activeRanges: Range[] = []
  for (const entry of items) {
    const ranges = sourceToRanges(blocks, entry.start, entry.end)
    const box = rangeBox(ranges, origin)
    if (box === null) continue
    boxes.set(entry.id, box)
    classifyEntry(entry, ranges, focusId, threadRanges, activeRanges)
  }
  activeRanges.push(...standaloneRanges(openSuggestions, items, focusId, suggestionRanges))
  return { boxes, threadRanges, activeRanges }
}

/** Register the three highlight groups on the CSS Custom Highlight registry. */
export function applyAnnotationHighlights(marked: readonly Range[], threadRanges: readonly Range[], activeRanges: readonly Range[]): void {
  setHighlight(HIGHLIGHTS.thread, threadRanges)
  setHighlight(HIGHLIGHTS.active, activeRanges)
  setHighlight(HIGHLIGHTS.suggestion, marked)
}

/** Clear all highlight groups (on unmount). */
export function clearHighlights(): void {
  for (const name of Object.values(HIGHLIGHTS)) setHighlight(name, [])
}

interface AnchorGeometryArgs {
  readonly grid: HTMLElement
  readonly doc: HTMLElement
  readonly text: string
  readonly items: readonly Item[]
  readonly openSuggestions: readonly OpenSuggestion[]
  readonly focusId: string | null
  readonly sink: PreviewSink
  readonly blocksRef: { current: readonly LeafBlock[] }
}

/**
 * Re-measure the body: clear previews, find blocks, paint suggestion previews,
 * measure anchor boxes, re-collect the split text nodes, then paint highlights.
 */
export function renderAnchorGeometry(args: AnchorGeometryArgs): ReadonlyMap<string, AnchorBox> {
  const { grid, doc, text, items, openSuggestions, focusId, sink, blocksRef } = args
  const blocks = collectBlocks(doc, text)
  blocksRef.current = blocks
  const mdRoot = doc.querySelector('.cwl-md') ?? doc
  const painted = paintSuggestionPreviews(mdRoot, blocks, openSuggestions, sink)
  const measured = measureAnnotationBoxes(grid, blocks, items, openSuggestions, focusId, painted.ranges)
  blocksRef.current = collectBlocks(doc, text)
  applyAnnotationHighlights(painted.marked, measured.threadRanges, measured.activeRanges)
  return measured.boxes
}

function liveSelection(): Selection | null {
  const selection = window.getSelection()
  if (selection === null || selection.isCollapsed) return null
  return selection.rangeCount === 0 ? null : selection
}

function toolbarAt(grid: HTMLElement, range: Range, source: { readonly start: number; readonly end: number }): ToolbarState {
  const rect = range.getBoundingClientRect()
  const origin = grid.getBoundingClientRect()
  return { x: rect.left - origin.left + rect.width / 2, y: rect.top - origin.top, ...source }
}

function toolbarForRange(
  grid: HTMLElement,
  doc: HTMLElement,
  blocks: readonly LeafBlock[],
  range: Range,
  text: string,
): ToolbarState | null {
  if (!doc.contains(range.commonAncestorContainer)) return null
  const source = rangeToSource(blocks, range, text)
  return source === null ? null : toolbarAt(grid, range, source)
}

/** Selection geometry relative to the grid; null when there is no usable selection. */
export function toolbarFromSelection(
  grid: HTMLElement,
  doc: HTMLElement,
  blocks: readonly LeafBlock[],
  text: string,
): ToolbarState | null {
  const selection = liveSelection()
  if (selection === null) return null
  return toolbarForRange(grid, doc, blocks, selection.getRangeAt(0), text)
}

/** True when the document has a non-collapsed selection. */
export function hasSelection(): boolean {
  return liveSelection() !== null
}

function scrollToRangeTop(scroller: HTMLElement, blocks: readonly LeafBlock[], target: OpenSuggestion): void {
  const ranges = sourceToRanges(blocks, target.start, target.end)
  const rect = ranges[0]?.getBoundingClientRect()
  if (rect === undefined) return
  scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + rect.top - scroller.getBoundingClientRect().top - 80) })
}

/** Scroll the document body to a pending suggestion's card, or to its anchor when the card is unmeasured. */
export function scrollToSuggestion(
  grid: HTMLElement | null,
  blocks: readonly LeafBlock[],
  target: OpenSuggestion,
  box: AnchorBox | undefined,
): void {
  const scroller = grid?.closest('.cwl-document-body')
  if (!(scroller instanceof HTMLElement)) return
  if (box !== undefined) {
    scroller.scrollTo({ top: Math.max(0, box.top - 48) })
    return
  }
  scrollToRangeTop(scroller, blocks, target)
}

/** Snapshot each mounted card's rendered height. */
export function measureCardHeights(cardEls: ReadonlyMap<string, HTMLElement>): ReadonlyMap<string, number> {
  const next = new Map<string, number>()
  for (const [id, el] of cardEls) next.set(id, el.offsetHeight)
  return next
}
