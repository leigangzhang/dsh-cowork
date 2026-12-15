/**
 * Annotation placement rules (L12a, split out of the lab annotation layer):
 * which threads/suggestions/draft card appear next to the body, where the
 * pending suggestions live, and how the card rail is laid out. Pure functions;
 * DOM measurement and painting stay in the browser-lane modules.
 */
import type { AnnotationThread, DocumentView, Suggestion } from '../../protocol/index.ts'
import { relocateAnchor } from '../../domains/document/text-anchor.ts'
import { layoutCards, type CardSlot } from './annotation-map.ts'

/** Card id of the comment draft; it never matches a protocol id. */
export const DRAFT_ID = 'draft'
/** Card id of the suggestion summary card. */
export const SUMMARY_ID = 'suggestion-summary'
/** Card top sits 3.34px above the anchor text line (the card border aligns to cell padding). */
export const CARD_TOP_OFFSET = 3.34
const CARD_GAP = 8

/** The comment draft: a source range waiting for the user's text. */
export interface Draft {
  readonly kind: 'comment'
  readonly start: number
  readonly end: number
}

/** A placed card: a thread, a standalone suggestion, or the draft. */
export type Item =
  | { readonly id: string; readonly kind: 'thread'; readonly thread: AnnotationThread; readonly linked: readonly Suggestion[]; readonly start: number; readonly end: number }
  | { readonly id: string; readonly kind: 'suggestion'; readonly suggestion: Suggestion; readonly start: number; readonly end: number }
  | { readonly id: string; readonly kind: 'draft'; readonly draft: Draft; readonly start: number; readonly end: number }

/** Pending suggestion located in the source, with the card that carries it. */
export interface OpenSuggestion {
  readonly suggestion: Suggestion
  readonly cardId: string
  readonly start: number
  readonly end: number
}

/** An anchor's vertical extent relative to the card rail's top. */
export interface AnchorBox {
  readonly top: number
  readonly bottom: number
}

export interface PlacedAnnotations {
  readonly items: readonly Item[]
  readonly stale: readonly AnnotationThread[]
  readonly resolved: readonly AnnotationThread[]
}

interface SourceRange {
  readonly start: number
  readonly end: number
}

/** Source range of an anchor; null when the quote is no longer in the document. */
function locateRange(text: string, revision: number, anchor: Suggestion['anchor']): SourceRange | null {
  const hit = relocateAnchor(text, revision, anchor)
  return hit.status === 'stale' ? null : { start: hit.start, end: hit.end }
}

/** Place resolved/stale threads apart, then open threads and standalone suggestions by anchor. */
export function placeAnnotations(
  view: DocumentView,
  text: string,
  revision: number,
  draft: Draft | null,
): PlacedAnnotations {
  const items: Item[] = []
  const stale: AnnotationThread[] = []
  const resolved: AnnotationThread[] = []
  for (const thread of view.threads) {
    if (thread.resolved) {
      resolved.push(thread)
      continue
    }
    const at = openThreadRange(text, revision, thread)
    if (at === null) {
      stale.push(thread)
      continue
    }
    const linked = view.suggestions.filter((suggestion) => suggestion.threadId === thread.threadId)
    items.push({ id: thread.threadId, kind: 'thread', thread, linked, ...at })
  }
  for (const suggestion of view.suggestions) {
    const at = standaloneSuggestionRange(text, revision, suggestion)
    if (at !== null) items.push({ id: suggestion.suggestionId, kind: 'suggestion', suggestion, ...at })
  }
  if (draft !== null) items.push({ id: DRAFT_ID, kind: 'draft', draft, start: draft.start, end: draft.end })
  return { items, stale, resolved }
}

/** An open thread is placed unless its anchor is stale or gone; resolved threads are elsewhere. */
function openThreadRange(text: string, revision: number, thread: AnnotationThread): SourceRange | null {
  if (thread.anchorStatus === 'stale' || thread.anchor === null) return null
  return locateRange(text, revision, thread.anchor)
}

/** Only open standalone suggestions (threadId null) are placed as cards. */
function standaloneSuggestionRange(text: string, revision: number, suggestion: Suggestion): SourceRange | null {
  if (suggestion.threadId !== null || suggestion.status !== 'open') return null
  return locateRange(text, revision, suggestion.anchor)
}

/** Locate one pending suggestion; stale ones are left out. */
function locatedSuggestion(suggestion: Suggestion, cardId: string, text: string, revision: number): OpenSuggestion | null {
  const hit = locateRange(text, revision, suggestion.anchor)
  return hit === null ? null : { suggestion, cardId, start: hit.start, end: hit.end }
}

/** Pending suggestions carried by one placed card. */
function entrySuggestions(entry: Item, text: string, revision: number): OpenSuggestion[] {
  if (entry.kind === 'suggestion') return [{ suggestion: entry.suggestion, cardId: entry.id, start: entry.start, end: entry.end }]
  if (entry.kind !== 'thread') return []
  const list: OpenSuggestion[] = []
  for (const suggestion of entry.linked) {
    if (suggestion.status !== 'open') continue
    const found = locatedSuggestion(suggestion, entry.id, text, revision)
    if (found !== null) list.push(found)
  }
  return list
}

/** Pending suggestions (standalone and under threads) in source order; the card id carries each. */
export function collectOpenSuggestions(
  items: readonly Item[],
  suggestions: readonly Suggestion[],
  text: string,
  revision: number,
): readonly OpenSuggestion[] {
  const list: OpenSuggestion[] = []
  const seen = new Set<string>()
  for (const entry of items) {
    for (const found of entrySuggestions(entry, text, revision)) {
      list.push(found)
      seen.add(found.suggestion.suggestionId)
    }
  }
  for (const suggestion of suggestions) {
    if (suggestion.threadId !== null || suggestion.status !== 'open' || seen.has(suggestion.suggestionId)) continue
    const found = locatedSuggestion(suggestion, suggestion.suggestionId, text, revision)
    if (found !== null) list.push(found)
  }
  return list.sort((left, right) => left.start - right.start || left.end - right.end)
}

/** Standalone pending suggestions whose own anchor needs the active highlight (no card focus). */
export function focusedStandaloneSuggestions(
  openSuggestions: readonly OpenSuggestion[],
  items: readonly Item[],
  focusId: string | null,
): readonly OpenSuggestion[] {
  return openSuggestions.filter((entry) =>
    entry.suggestion.threadId === null
    && entry.cardId === focusId
    && !items.some((item) => item.id === entry.suggestion.suggestionId))
}

/** Clear the active card once its thread/suggestion is gone. */
export function shouldClearActive(
  activeId: string | null,
  items: readonly Item[],
  openSuggestions: readonly OpenSuggestion[],
  heldId: string | null = null,
): boolean {
  if (activeId === null) return false
  if (activeId === heldId) return false
  if (items.some((entry) => entry.id === activeId)) return false
  return !openSuggestions.some((entry) => entry.cardId === activeId)
}

/**
 * A just-created thread becomes active before the reload carrying it arrives.
 * Hold that id until its card is placed, or until the user moves the active
 * card elsewhere (then the hold is released).
 */
export function heldActiveId(
  heldId: string | null,
  activeId: string | null,
  items: readonly Item[],
): string | null {
  if (heldId === null || heldId !== activeId) return null
  return items.some((entry) => entry.id === heldId) ? null : heldId
}

/** The shortest placed card/anchor whose range contains the source offset. */
export function annotationAt(items: readonly Item[], at: number): string | null {
  const hit = items
    .filter((entry) => entry.kind !== 'draft' && entry.start <= at && at < entry.end)
    .sort((left, right) => left.end - left.start - (right.end - right.start))[0]
  return hit?.id ?? null
}

function cardSlots(items: readonly Item[], boxes: ReadonlyMap<string, AnchorBox>, heights: ReadonlyMap<string, number>): CardSlot[] {
  const slots: CardSlot[] = []
  for (const entry of items) {
    const box = boxes.get(entry.id)
    if (box === undefined) continue
    slots.push({ id: entry.id, desired: box.top, height: heights.get(entry.id) ?? 64 })
  }
  return slots
}

/** The summary card sits 60px below the thread cards, or under the last suggestion when there are none. */
function summaryBelow(
  items: readonly Item[],
  openSuggestions: readonly OpenSuggestion[],
  tops: ReadonlyMap<string, number>,
  heights: ReadonlyMap<string, number>,
  boxes: ReadonlyMap<string, AnchorBox>,
): number {
  let below = 0
  for (const entry of items) {
    if (entry.kind !== 'thread') continue
    const top = tops.get(entry.id)
    if (top !== undefined) below = Math.max(below, top + (heights.get(entry.id) ?? 64))
  }
  if (below !== 0) return below
  for (const entry of openSuggestions) below = Math.max(below, boxes.get(entry.cardId)?.bottom ?? 0)
  return below
}

/** Card tops for the rail; adds the summary card when pending suggestions exist. */
export function layoutAnnotationCards(
  items: readonly Item[],
  boxes: ReadonlyMap<string, AnchorBox>,
  heights: ReadonlyMap<string, number>,
  focusId: string | null,
  hasSummary: boolean,
  openSuggestions: readonly OpenSuggestion[],
): ReadonlyMap<string, number> {
  const slots = cardSlots(items, boxes, heights)
  if (!hasSummary) return layoutCards(slots, focusId, CARD_GAP)
  const firstPass = layoutCards(slots, focusId, CARD_GAP)
  const below = summaryBelow(items, openSuggestions, firstPass, heights, boxes)
  slots.push({ id: SUMMARY_ID, desired: below + (below === 0 ? CARD_GAP : 70), height: heights.get(SUMMARY_ID) ?? 114 })
  return layoutCards(slots, focusId, CARD_GAP)
}

/** Compare measured anchor boxes without triggering a state update on sub-pixel noise. */
export function sameBoxes(left: ReadonlyMap<string, AnchorBox>, right: ReadonlyMap<string, AnchorBox>): boolean {
  return left.size === right.size && [...left].every(([id, box]) => {
    const other = right.get(id)
    return other !== undefined && Math.abs(other.top - box.top) < 0.5 && Math.abs(other.bottom - box.bottom) < 0.5
  })
}

/** Compare measured card heights. */
export function sameHeights(left: ReadonlyMap<string, number>, right: ReadonlyMap<string, number>): boolean {
  return left.size === right.size && [...right].every(([id, height]) => left.get(id) === height)
}

/** Height the gutter must reserve so the archive stays scrollable below the last card. */
export function gutterBottom(tops: ReadonlyMap<string, number>, heights: ReadonlyMap<string, number>): number {
  let bottom = 0
  for (const [id, top] of tops) bottom = Math.max(bottom, top + (heights.get(id) ?? 64))
  return bottom
}

/** Marker rail spec: comment count for a thread, 「改」 for a suggestion. */
export function railMarkerSpec(entry: Exclude<Item, { readonly kind: 'draft' }>): {
  readonly count: number
  readonly aria: string
  readonly text: number | string
} {
  if (entry.kind === 'thread') {
    const count = entry.thread.comments.length
    return { count, aria: `批注，${count} 条评论`, text: count }
  }
  return { count: 1, aria: '主题建议', text: '改' }
}
