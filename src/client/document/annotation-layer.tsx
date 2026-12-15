/**
 * Annotation layer (L12a): overlays the host MarkdownText reading view.
 *
 * - Exact text highlights: threads, suggestions and the pending selection are
 *   painted with CSS Custom Highlight; the host DOM is not rewritten.
 * - Edge cards: a rail next to the body; cards align to their anchor line, the
 *   active card aligns to its own anchor and pushes the rest (layoutCards).
 *   Below `RAIL_BELOW` the rail collapses to markers and the active card floats.
 * - Selection toolbar: selecting text offers 「批注」 only. The protocol has no
 *   route that creates a suggestion, so the lab's suggestion draft is gone;
 *   suggestions still preview in the body and can be accepted/rejected.
 * - Pending suggestions are drawn on the body (struck original via
 *   ::highlight, replacement in a green inline/block marker) and summarized at
 *   the top of the card rail.
 *
 * The lab file is split into pure rules (annotation-items.ts,
 * annotation-summary.ts, annotation-ui.ts), DOM side effects
 * (annotation-preview-dom.tsx), cards (annotation-cards.tsx,
 * annotation-draft-card.tsx) and the view (annotation-view.tsx). Every function
 * here stays at cyclomatic complexity 4 or below and 60 lines or fewer.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
} from 'react'
import type {
  CommentAttachmentInput,
  DocumentView,
  OutlineEntry,
} from '../../protocol/index.ts'
import { anchorFromRange } from '../../domains/document/text-anchor.ts'
import { markdownOutline } from '../../domains/document/markdown-tools.ts'
import type { LeafBlock } from './annotation-dom.ts'
import { pointToSource } from './annotation-dom.ts'
import type { AnchorBox, Draft, Item, OpenSuggestion } from './annotation-items.ts'
import {
  DRAFT_ID,
  annotationAt,
  collectOpenSuggestions,
  gutterBottom,
  heldActiveId,
  layoutAnnotationCards,
  placeAnnotations,
  sameBoxes,
  sameHeights,
  shouldClearActive,
} from './annotation-items.ts'
import type { DocumentActions } from './document-actions.ts'
import { AnnotationRoot } from './annotation-view.tsx'
import {
  clearHighlights,
  clearPreviewNodes,
  hasSelection,
  measureCardHeights,
  renderAnchorGeometry,
  scrollToSuggestion,
  toolbarFromSelection,
  type PreviewSink,
  type ToolbarState,
} from './annotation-preview-dom.tsx'
import {
  acceptAllInOrder,
  nextSuggestionStepEntry,
  toggleOutlineValue,
} from './annotation-ui.ts'

/** Below this body width the card rail collapses into the marker rail. */
export const RAIL_BELOW = 440
export { HIGHLIGHTS } from './annotation-preview-dom.tsx'

export interface AnnotatedDocumentProps {
  readonly view: DocumentView
  readonly actions: DocumentActions | null
  readonly utcOffsetMinutes: number
  /** How the body opens diagram links; ordinary links navigate when omitted. */
  readonly onOpenPath?: (path: string) => void
  /** Header 「批注」 toggle: off hides the annotation rail (highlights stay). */
  readonly showThreads?: boolean
  /** With the rail hidden, starting a comment draft re-opens it first. */
  readonly onShowThreads?: () => void
  /** Header slot where the 「目录」 toggle is portaled. */
  readonly outlineSlot?: HTMLElement | null
}

// ---------------------------------------------------------------------------
// State and DOM effects
// ---------------------------------------------------------------------------

/** Shared DOM refs plus selection / draft state. */
function useAnnotationElements() {
  const gridRef = useRef<HTMLDivElement>(null)
  const docRef = useRef<HTMLDivElement>(null)
  const blocksRef = useRef<readonly LeafBlock[]>([])
  const cardEls = useRef(new Map<string, HTMLElement>())
  const [width, setWidth] = useState(0)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [heldActive, setHeldActive] = useState<string | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [toolbar, setToolbar] = useState<ToolbarState | null>(null)
  return { gridRef, docRef, blocksRef, cardEls, width, setWidth, activeId, setActiveId, heldActive, setHeldActive, draft, setDraft, toolbar, setToolbar }
}

/** Panel-level state: measured boxes/heights, archive and outline toggles. */
function useAnnotationPanelState(text: string) {
  const [boxes, setBoxes] = useState<ReadonlyMap<string, AnchorBox>>(new Map())
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(new Map())
  const [showResolved, setShowResolved] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const [rootWidth, setRootWidth] = useState(0)
  const [outlineOpen, setOutlineOpen] = useState<boolean | null>(null)
  const [archiveOpen, setArchiveOpen] = useState(false)
  const outline = useMemo<readonly OutlineEntry[]>(() => markdownOutline(text), [text])
  return { boxes, setBoxes, heights, setHeights, showResolved, setShowResolved, rootRef, rootWidth, setRootWidth, outlineOpen, setOutlineOpen, archiveOpen, setArchiveOpen, outline }
}

/** Body and root width observers: drives the rail breakpoint and the outline default. */
function useAnnotationWidth(args: {
  readonly elements: ReturnType<typeof useAnnotationElements>
  readonly panel: ReturnType<typeof useAnnotationPanelState>
}) {
  const { elements, panel } = args
  useLayoutEffect(() => {
    const grid = elements.gridRef.current
    if (grid === null) return undefined
    const measure = (): void => {
      elements.setWidth(grid.getBoundingClientRect().width)
      panel.setRootWidth(panel.rootRef.current?.getBoundingClientRect().width ?? 0)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(grid)
    if (panel.rootRef.current !== null) observer.observe(panel.rootRef.current)
    return () => observer.disconnect()
  }, [])
}

/** Placed cards, pending suggestions and the preview sink. */
function useAnnotationPlacement(args: {
  readonly view: DocumentView
  readonly text: string
  readonly revision: number
  readonly elements: ReturnType<typeof useAnnotationElements>
}) {
  const { view, text, revision, elements } = args
  const placed = useMemo(() => placeAnnotations(view, text, revision, elements.draft), [view, text, revision, elements.draft])
  const openSuggestions = useMemo(
    () => collectOpenSuggestions(placed.items, view.suggestions, text, revision),
    [placed.items, view.suggestions, text, revision],
  )
  const previewsRef = useRef<PreviewSink>({ inline: [], blocks: [] })
  const [stepIndex, setStepIndex] = useState(-1)
  const [acceptAll, setAcceptAll] = useState<{ readonly busy: boolean; readonly failed: number }>({ busy: false, failed: 0 })
  useEffect(() => {
    const next = heldActiveId(elements.heldActive, elements.activeId, placed.items)
    if (next !== elements.heldActive) elements.setHeldActive(next)
  }, [placed.items, elements.activeId, elements.heldActive])
  useEffect(() => {
    if (!shouldClearActive(elements.activeId, placed.items, openSuggestions, elements.heldActive)) return
    elements.setActiveId(null)
  }, [placed.items, openSuggestions, elements.activeId, elements.heldActive])
  const clearPreviews = useCallback((): void => {
    clearPreviewNodes(previewsRef.current)
    previewsRef.current = { inline: [], blocks: [] }
  }, [])
  return { items: placed.items, stale: placed.stale, resolved: placed.resolved, openSuggestions, previewsRef, stepIndex, setStepIndex, acceptAll, setAcceptAll, clearPreviews }
}

/** Anchor measurement and highlight painting effect. */
function useAnchorGeometry(args: {
  readonly text: string
  readonly revision: number
  readonly focusId: string | null
  readonly elements: ReturnType<typeof useAnnotationElements>
  readonly panel: ReturnType<typeof useAnnotationPanelState>
  readonly placement: ReturnType<typeof useAnnotationPlacement>
}) {
  const { text, revision, focusId, elements, panel, placement } = args
  const { items, openSuggestions, previewsRef, clearPreviews } = placement
  useLayoutEffect(() => {
    const grid = elements.gridRef.current
    const doc = elements.docRef.current
    if (grid === null || doc === null) return
    clearPreviews()
    const boxes = renderAnchorGeometry({
      grid, doc, text, items, openSuggestions, focusId,
      sink: previewsRef.current, blocksRef: elements.blocksRef,
    })
    panel.setBoxes((previous) => (sameBoxes(previous, boxes) ? previous : boxes))
  }, [items, openSuggestions, text, revision, focusId, elements.width, clearPreviews])
  useEffect(() => () => {
    clearPreviews()
    clearHighlights()
  }, [clearPreviews])
}

function useCardRef(cardEls: { readonly current: Map<string, HTMLElement> }): (id: string) => (el: HTMLElement | null) => void {
  const [, setResized] = useState(0)
  const resizeRef = useRef<ResizeObserver | null>(null)
  return useCallback((id: string) => (el: HTMLElement | null) => {
    if (el === null) {
      cardEls.current.delete(id)
      return
    }
    cardEls.current.set(id, el)
    resizeRef.current ??= new ResizeObserver(() => setResized((value) => value + 1))
    resizeRef.current.observe(el)
  }, [cardEls])
}

/** Card height measurement and the resulting card positions. */
function useCardLayout(args: {
  readonly items: readonly Item[]
  readonly openSuggestions: readonly OpenSuggestion[]
  readonly focusId: string | null
  readonly elements: ReturnType<typeof useAnnotationElements>
  readonly panel: ReturnType<typeof useAnnotationPanelState>
}) {
  const { items, openSuggestions, focusId, elements, panel } = args
  useLayoutEffect(() => {
    const next = measureCardHeights(elements.cardEls.current)
    panel.setHeights((previous) => (sameHeights(previous, next) ? previous : next))
  })
  const hasSummary = openSuggestions.length > 0
  const tops = useMemo(
    () => layoutAnnotationCards(items, panel.boxes, panel.heights, focusId, hasSummary, openSuggestions),
    [items, panel.boxes, panel.heights, focusId, hasSummary, openSuggestions],
  )
  const gutterHeight = useMemo(() => gutterBottom(tops, panel.heights), [tops, panel.heights])
  const cardRef = useCardRef(elements.cardEls)
  return { tops, gutterHeight, cardRef, hasSummary }
}

/** Selection reading, click-to-activate, draft start and Escape handling. */
function useAnnotationInteractions(args: {
  readonly text: string
  readonly elements: ReturnType<typeof useAnnotationElements>
  readonly placement: ReturnType<typeof useAnnotationPlacement>
  readonly onShowThreads?: (() => void) | undefined
}) {
  const { text, elements, placement, onShowThreads } = args
  const readSelection = (): void => {
    const grid = elements.gridRef.current
    const doc = elements.docRef.current
    if (grid === null || doc === null) {
      elements.setToolbar(null)
      return
    }
    elements.setToolbar(toolbarFromSelection(grid, doc, elements.blocksRef.current, text))
  }
  const onDocClick = (event: { readonly clientX: number; readonly clientY: number }): void => {
    if (hasSelection()) return
    const at = pointToSource(elements.blocksRef.current, event.clientX, event.clientY)
    elements.setActiveId(at === null ? null : annotationAt(placement.items, at))
  }
  const startDraft = (): void => {
    if (elements.toolbar === null) return
    onShowThreads?.()
    elements.setDraft({ kind: 'comment', start: elements.toolbar.start, end: elements.toolbar.end })
    elements.setToolbar(null)
    elements.setActiveId(null)
    window.getSelection()?.removeAllRanges()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return
    if (elements.draft !== null) {
      elements.setDraft(null)
      return
    }
    if (elements.toolbar !== null) {
      elements.setToolbar(null)
      return
    }
    elements.setActiveId(null)
  }
  return { readSelection, onDocClick, startDraft, onKeyDown }
}

/** Suggestion summary stepping, accept-all and comment draft submission. */
function useSuggestionCommands(args: {
  readonly text: string
  readonly revision: number
  readonly actions: DocumentActions | null
  readonly elements: ReturnType<typeof useAnnotationElements>
  readonly panel: ReturnType<typeof useAnnotationPanelState>
  readonly placement: ReturnType<typeof useAnnotationPlacement>
}) {
  const { text, revision, actions, elements, panel, placement } = args
  const stepSuggestion = (): void => {
    const step = nextSuggestionStepEntry(placement.stepIndex, placement.openSuggestions)
    if (step === null) return
    placement.setStepIndex(step.index)
    elements.setActiveId(step.entry.cardId)
    scrollToSuggestion(elements.gridRef.current, elements.blocksRef.current, step.entry, panel.boxes.get(step.entry.cardId))
  }
  const acceptAllSuggestions = (): void => {
    if (actions === null || placement.acceptAll.busy) return
    const ids = placement.openSuggestions.map((entry) => entry.suggestion.suggestionId)
    placement.setAcceptAll({ busy: true, failed: 0 })
    void acceptAllInOrder(ids, actions.resolveSuggestion).then((failed) => {
      placement.setAcceptAll({ busy: false, failed })
      placement.setStepIndex(-1)
    })
  }
  const submitDraft = async (
    entry: Extract<Item, { readonly kind: 'draft' }>,
    draftText: string,
    attachments: readonly CommentAttachmentInput[],
  ): Promise<void> => {
    if (actions === null) return
    const anchor = anchorFromRange(text, entry.start, entry.end, revision)
    const { threadId } = await actions.addAnnotation(anchor, draftText, attachments)
    elements.setDraft(null)
    elements.setHeldActive(threadId)
    elements.setActiveId(threadId)
  }
  return { stepSuggestion, acceptAllSuggestions, submitDraft }
}

/** Simple layer commands: draft cancel, active card pick, toggles. */
function useLayerCommands(args: {
  readonly elements: ReturnType<typeof useAnnotationElements>
  readonly panel: ReturnType<typeof useAnnotationPanelState>
}) {
  const { elements, panel } = args
  const cancelDraft = (): void => elements.setDraft(null)
  const activate = (id: string): void => elements.setActiveId(id)
  const pick = (id: string): void => elements.setActiveId(id === elements.activeId ? null : id)
  const toggleResolved = (): void => panel.setShowResolved((value) => !value)
  const toggleArchive = (): void => panel.setArchiveOpen((value) => !value)
  const toggleOutline = (): void => panel.setOutlineOpen(toggleOutlineValue(panel.outlineOpen, panel.rootWidth))
  return { cancelDraft, activate, pick, toggleResolved, toggleArchive, toggleOutline }
}

function useAnnotationController(props: AnnotatedDocumentProps) {
  const { view, actions, utcOffsetMinutes, onOpenPath, showThreads = true, onShowThreads, outlineSlot = null } = props
  const item = view.item
  const elements = useAnnotationElements()
  const panel = useAnnotationPanelState(item.text)
  useAnnotationWidth({ elements, panel })
  const placement = useAnnotationPlacement({ view, text: item.text, revision: item.revision, elements })
  const focusId = elements.draft !== null ? DRAFT_ID : elements.activeId
  useAnchorGeometry({ text: item.text, revision: item.revision, focusId, elements, panel, placement })
  const layout = useCardLayout({ items: placement.items, openSuggestions: placement.openSuggestions, focusId, elements, panel })
  const interactions = useAnnotationInteractions({ text: item.text, elements, placement, onShowThreads })
  const suggestionCommands = useSuggestionCommands({ text: item.text, revision: item.revision, actions, elements, panel, placement })
  const layerCommands = useLayerCommands({ elements, panel })
  const rail = elements.width > 0 && elements.width < RAIL_BELOW
  const hasArchive = placement.stale.length > 0 || placement.resolved.length > 0
  return {
    ...elements,
    ...panel,
    ...placement,
    ...layout,
    ...interactions,
    ...suggestionCommands,
    ...layerCommands,
    item,
    suggestions: view.suggestions,
    actions,
    utcOffsetMinutes,
    showThreads,
    onOpenPath,
    outlineSlot,
    focusId,
    rail,
    hasArchive,
  }
}

/** The annotation layer context shared by the view components. */
export type AnnotationContext = ReturnType<typeof useAnnotationController>

export function AnnotatedDocument(props: AnnotatedDocumentProps): ReactElement {
  const ctx = useAnnotationController(props)
  return <AnnotationRoot ctx={ctx} />
}
