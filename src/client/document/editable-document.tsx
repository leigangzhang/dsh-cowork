/**
 * 工作项编辑态（P4；对齐设计稿 WorkItemDoc）：
 * - 三栏工作区：左目录（宽屏自动显示，按 Markdown 标题提取）+ 中白纸文档
 *   （700px 居中，按顶层块就地编辑）+ 右批注/建议栏（对齐锚点所在块，支持
 *   回复、解决、接受/拒绝建议）。
 * - 窄屏自动收起目录与侧栏，保证编辑区可读、无溢出。
 * - 顶层块取 markdown-it 顶层 token 的行范围，代码块里的空行不会把块切开。
 *
 * 定位/排布计算在 editable-blocks / editable-aside / editable-measure 的纯
 * 函数里，HTML 结构与测量在 editable-paper / editable-cards 里；本文件只做
 * 状态与工作区编排。
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type ReactElement,
  type RefObject,
  type SetStateAction,
} from 'react'
import type { DocumentView } from '../../protocol/index.ts'
import type { DocumentActions, UploadAttachment } from './document-actions.ts'
import { documentErrorText } from './document-actions.ts'
import { EditToc, EditPaper } from './editable-paper.tsx'
import { EditAside } from './editable-cards.tsx'
import {
  activeHeadingLine,
  asideCardTops,
  asideMinHeight,
  buildAsideData,
  effectiveActiveCard,
  type AsideCard,
} from './editable-aside.ts'
import {
  beginBlockEdit,
  blockRanges,
  extractHeadings,
  topLevelBlocks,
  WIDE_MIN_PX,
  type BlockEditSession,
  type BlockRange,
  type HeadingItem,
  type TopBlock,
} from './editable-blocks.ts'
import {
  measureCardHeights,
  measureDesiredTops,
  sameHeights,
  sameTops,
} from './editable-measure.ts'

export { WIDE_MIN_PX } from './editable-blocks.ts'

export interface EditableDocumentProps {
  readonly view: DocumentView
  readonly actions: DocumentActions | null
  readonly utcOffsetMinutes?: number
  readonly showThreads?: boolean
  readonly topicName?: string | null
  readonly onOpenPath?: (path: string) => void
  /** 重新读取当前工作项；保存冲突时「重新载入」入口调用它。 */
  readonly onReload?: (() => void) | null
}

/** 文档块与目录标题。 */
function useDocumentBlocks(text: string): {
  readonly blocks: readonly TopBlock[]
  readonly headings: readonly HeadingItem[]
} {
  const blocks = useMemo(() => topLevelBlocks(text), [text])
  const headings = useMemo(() => extractHeadings(text, blocks), [text, blocks])
  return { blocks, headings }
}

/** 编辑态的全部本地状态。 */
function useDocumentUiState() {
  const [editing, setEditing] = useState<BlockEditSession | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedHeading, setSelectedHeading] = useState<number | null>(null)
  const [activeCardId, setActiveCardId] = useState<string | null>(null)
  const [showAllThreads, setShowAllThreads] = useState(false)
  const [busyCard, setBusyCard] = useState<string | null>(null)
  const [cardError, setCardError] = useState<string | null>(null)
  return {
    editing,
    setEditing,
    saving,
    setSaving,
    error,
    setError,
    selectedHeading,
    setSelectedHeading,
    activeCardId,
    setActiveCardId,
    showAllThreads,
    setShowAllThreads,
    busyCard,
    setBusyCard,
    cardError,
    setCardError,
  }
}

type DocumentUi = ReturnType<typeof useDocumentUiState>

/** 工作区、纸张、侧栏的 ref 与宽度/卡片位置的测量状态。 */
function useDocumentLayout() {
  const workspaceRef = useRef<HTMLDivElement>(null)
  const paperRef = useRef<HTMLElement>(null)
  const asideListRef = useRef<HTMLDivElement>(null)
  const blockEls = useRef(new Map<number, HTMLElement>())
  const cardEls = useRef(new Map<string, HTMLElement>())
  const [width, setWidth] = useState(0)
  const [desiredTops, setDesiredTops] = useState<ReadonlyMap<string, number>>(new Map())
  const [cardHeights, setCardHeights] = useState<ReadonlyMap<string, number>>(new Map())

  useLayoutEffect(() => {
    const el = workspaceRef.current
    if (el === null) return undefined
    const measure = (): void => setWidth(el.getBoundingClientRect().width)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  return {
    workspaceRef,
    paperRef,
    asideListRef,
    blockEls,
    cardEls,
    width,
    desiredTops,
    setDesiredTops,
    cardHeights,
    setCardHeights,
  }
}

type DocumentLayout = ReturnType<typeof useDocumentLayout>

/** 侧栏卡片数据、目录当前项与默认激活卡片。 */
function useAsideCards(
  view: DocumentView,
  text: string,
  revision: number,
  blocks: readonly TopBlock[],
  headings: readonly HeadingItem[],
  selectedHeading: number | null,
  activeCardId: string | null,
) {
  const { cards, resolved, stale, blockHighlights, firstThreadLine } = useMemo(
    () => buildAsideData(view, text, revision, blocks),
    [view.threads, view.suggestions, text, revision, blocks],
  )
  const activeHeading = useMemo(
    () => activeHeadingLine(headings, selectedHeading, firstThreadLine),
    [selectedHeading, headings, firstThreadLine],
  )
  const activeCard = useMemo(() => effectiveActiveCard(cards, activeCardId), [activeCardId, cards])
  return {
    cards,
    resolved,
    stale,
    blockHighlights,
    activeHeadingLine: activeHeading,
    effectiveActiveCard: activeCard,
  }
}

/** 卡片高度变化时重新触发一次渲染（回复框加附件会让卡片变高）。 */
function observeCardHeights(
  cardEls: Map<string, HTMLElement>,
  resizeRef: MutableRefObject<ResizeObserver | null>,
  onResize: () => void,
): void {
  resizeRef.current ??= new ResizeObserver(onResize)
  for (const el of cardEls.values()) resizeRef.current.observe(el)
}

interface AsideMeasureArgs {
  readonly wide: boolean
  readonly showThreads: boolean
  readonly asideListRef: RefObject<HTMLDivElement>
  readonly blockEls: MutableRefObject<Map<number, HTMLElement>>
  readonly cardEls: MutableRefObject<Map<string, HTMLElement>>
  readonly cards: readonly AsideCard[]
  readonly ranges: readonly BlockRange[]
  readonly width: number
  readonly editing: BlockEditSession | null
  readonly setDesiredTops: Dispatch<SetStateAction<ReadonlyMap<string, number>>>
  readonly setCardHeights: Dispatch<SetStateAction<ReadonlyMap<string, number>>>
}

/** 测量每条批注/建议锚点所在块相对侧栏顶部的纵向位置，以及卡片高度。 */
function useAsideMeasurements(args: AsideMeasureArgs): void {
  const { wide, showThreads, asideListRef, blockEls, cardEls, cards, ranges, width, editing, setDesiredTops, setCardHeights } = args
  useLayoutEffect(() => {
    if (!wide || !showThreads) return
    const asideEl = asideListRef.current
    if (asideEl === null) return
    const asideTop = asideEl.getBoundingClientRect().top
    const next = measureDesiredTops(cards, ranges, blockEls.current, asideTop)
    setDesiredTops((prev) => (sameTops(prev, next) ? prev : next))
  }, [wide, showThreads, cards, ranges, width, editing])

  const [, setResized] = useState(0)
  const resizeRef = useRef<ResizeObserver | null>(null)
  useLayoutEffect(() => {
    if (!wide || !showThreads) return
    const next = measureCardHeights(cardEls.current)
    observeCardHeights(cardEls.current, resizeRef, () => setResized((value) => value + 1))
    setCardHeights((prev) => (sameHeights(prev, next) ? prev : next))
  })
}

/** 卡片排布与侧栏最小高度；激活卡片消失时清空选择。 */
function useAsideLayout(
  cards: readonly AsideCard[],
  desiredTops: ReadonlyMap<string, number>,
  cardHeights: ReadonlyMap<string, number>,
  activeCard: string | null,
  activeCardId: string | null,
  setActiveCardId: Dispatch<SetStateAction<string | null>>,
) {
  const cardTops = useMemo(
    () => asideCardTops(cards, desiredTops, cardHeights, activeCard),
    [cards, desiredTops, cardHeights, activeCard],
  )
  const minHeight = useMemo(() => asideMinHeight(cardTops, cardHeights), [cardTops, cardHeights])
  useEffect(() => {
    if (activeCardId !== null && !cards.some((card) => card.id === activeCardId)) setActiveCardId(null)
  }, [cards, activeCardId])
  return { cardTops, asideMinHeight: minHeight }
}

/** 侧栏数据、测量与排布一次算好。 */
function useAsideState(
  showThreads: boolean,
  view: DocumentView,
  text: string,
  revision: number,
  blocks: readonly TopBlock[],
  headings: readonly HeadingItem[],
  ui: DocumentUi,
  layout: DocumentLayout,
  wide: boolean,
) {
  const ranges = useMemo(() => blockRanges(text, blocks), [text, blocks])
  const aside = useAsideCards(view, text, revision, blocks, headings, ui.selectedHeading, ui.activeCardId)
  useAsideMeasurements({
    wide,
    showThreads,
    asideListRef: layout.asideListRef,
    blockEls: layout.blockEls,
    cardEls: layout.cardEls,
    cards: aside.cards,
    ranges,
    width: layout.width,
    editing: ui.editing,
    setDesiredTops: layout.setDesiredTops,
    setCardHeights: layout.setCardHeights,
  })
  const placed = useAsideLayout(
    aside.cards,
    layout.desiredTops,
    layout.cardHeights,
    aside.effectiveActiveCard,
    ui.activeCardId,
    ui.setActiveCardId,
  )
  return { ...aside, ...placed }
}

type AsideState = ReturnType<typeof useAsideState>

/** 保存整篇新文本；失败显示中文错误并保留编辑态与草稿以便重试/重新载入。 */
function useSaveHandler(
  actions: DocumentActions | null,
  ui: DocumentUi,
  draftRef: MutableRefObject<string | null>,
) {
  return (next: string, baseRevision: number): void => {
    if (actions === null) return
    ui.setSaving(true)
    ui.setError(null)
    actions.revise(baseRevision, next).then(
      () => {
        draftRef.current = null
        ui.setSaving(false)
        ui.setEditing(null)
      },
      (reason: unknown) => {
        ui.setSaving(false)
        ui.setError(documentErrorText(reason))
      },
    )
  }
}

/** 卡片动作（回复/解决/接受拒绝）：一次只处理一张卡，失败显示错误。 */
function useCardActionHandler(actions: DocumentActions | null, ui: DocumentUi) {
  return (cardId: string, fn: () => Promise<unknown>): void => {
    if (actions === null || ui.busyCard !== null) return
    ui.setBusyCard(cardId)
    ui.setCardError(null)
    fn().then(
      () => ui.setBusyCard(null),
      (reason: unknown) => {
        ui.setBusyCard(null)
        ui.setCardError(documentErrorText(reason))
      },
    )
  }
}

/** 目录点击：记住选中标题并滚动到对应块。 */
function useJumpHandler(ui: DocumentUi, layout: DocumentLayout) {
  return (lineStart: number): void => {
    ui.setSelectedHeading(lineStart)
    const el = layout.blockEls.current.get(lineStart)
    if (el !== undefined && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }
}

/** 块/卡片元素的注册表（用于滚动与卡片定位）。 */
function useRegisterHandlers(layout: DocumentLayout) {
  const registerBlock = (lineStart: number, el: HTMLElement | null): void => {
    if (el === null) layout.blockEls.current.delete(lineStart)
    else layout.blockEls.current.set(lineStart, el)
  }
  const registerCard = (id: string, el: HTMLElement | null): void => {
    if (el === null) layout.cardEls.current.delete(id)
    else layout.cardEls.current.set(id, el)
  }
  return { registerBlock, registerCard }
}

/** 进入/退出块编辑；开始编辑时捕获保存基准、文本快照与锚点，已有编辑块时点别的块不切换。 */
function useEditingHandlers(
  ui: DocumentUi,
  actions: DocumentActions | null,
  text: string,
  revision: number,
  draftRef: MutableRefObject<string | null>,
) {
  const cancelEdit = (): void => {
    draftRef.current = null
    ui.setEditing(null)
    ui.setError(null)
  }
  const beginEdit = (block: TopBlock): void => {
    if (ui.editing === null && actions !== null) {
      draftRef.current = null
      ui.setEditing(beginBlockEdit(block, text, revision))
    }
  }
  return { cancelEdit, beginEdit }
}

/** 工作区用到的全部回调。 */
function useEditableHandlers(
  actions: DocumentActions | null,
  ui: DocumentUi,
  layout: DocumentLayout,
  text: string,
  revision: number,
  draftRef: MutableRefObject<string | null>,
) {
  return {
    save: useSaveHandler(actions, ui, draftRef),
    runCardAction: useCardActionHandler(actions, ui),
    jumpToHeading: useJumpHandler(ui, layout),
    ...useRegisterHandlers(layout),
    ...useEditingHandlers(ui, actions, text, revision, draftRef),
    draftChanged: (draft: string): void => {
      draftRef.current = draft
    },
    toggleAllThreads: (): void => ui.setShowAllThreads((value) => !value),
  }
}

type EditableHandlers = ReturnType<typeof useEditableHandlers>

interface WorkspaceState {
  readonly text: string
  readonly revision: number
  readonly blocks: readonly TopBlock[]
  readonly headings: readonly HeadingItem[]
  readonly ui: DocumentUi
  readonly layout: DocumentLayout
  readonly wide: boolean
  readonly aside: AsideState
  readonly handlers: EditableHandlers
  readonly draft: string | null
}

interface WorkspaceProps {
  readonly actions: DocumentActions | null
  readonly utcOffsetMinutes: number
  readonly showThreads: boolean
  readonly topicName: string | null
  readonly onOpenPath?: (path: string) => void
  readonly onReload: (() => void) | null
  readonly state: WorkspaceState
}

/** 三栏工作区的 DOM：只负责把状态摆到目录、白纸与侧栏上。 */
function EditableWorkspace(props: WorkspaceProps): ReactElement {
  const { actions, state } = props
  const { ui, layout, aside, handlers } = state
  const upload: UploadAttachment | null = actions === null ? null : actions.uploadAttachment
  return (
    <div
      className="cwl-edit-workspace"
      ref={layout.workspaceRef}
      data-layout={state.wide ? 'wide' : 'narrow'}
    >
      <EditToc
        wide={state.wide}
        headings={state.headings}
        activeHeadingLine={aside.activeHeadingLine}
        onJump={handlers.jumpToHeading}
      />
      <EditPaper
        blocks={state.blocks}
        text={state.text}
        revision={state.revision}
        editing={ui.editing}
        draft={state.draft}
        saving={ui.saving}
        error={ui.error}
        actions={actions}
        blockHighlights={aside.blockHighlights}
        paperRef={layout.paperRef}
        onSave={handlers.save}
        onCancelEdit={handlers.cancelEdit}
        onBeginEdit={handlers.beginEdit}
        onDraftChange={handlers.draftChanged}
        onRegister={handlers.registerBlock}
        onReload={props.onReload}
        onOpenPath={props.onOpenPath}
      />
      <EditAside
        wide={state.wide}
        showThreads={props.showThreads}
        asideListRef={layout.asideListRef}
        asideMinHeight={aside.asideMinHeight}
        cards={aside.cards}
        effectiveActiveCard={aside.effectiveActiveCard}
        cardTops={aside.cardTops}
        topicName={props.topicName}
        utcOffsetMinutes={props.utcOffsetMinutes}
        actions={actions}
        upload={upload}
        busyCard={ui.busyCard}
        cardError={ui.cardError}
        resolved={aside.resolved}
        stale={aside.stale}
        showAllThreads={ui.showAllThreads}
        onToggleAll={handlers.toggleAllThreads}
        onActivate={ui.setActiveCardId}
        onRegister={handlers.registerCard}
        onCardAction={handlers.runCardAction}
      />
    </div>
  )
}

export function EditableDocument({
  view,
  actions,
  utcOffsetMinutes = 0,
  showThreads = true,
  topicName = null,
  onOpenPath,
  onReload = null,
}: EditableDocumentProps): ReactElement {
  const { text, revision } = view.item
  const { blocks, headings } = useDocumentBlocks(text)
  const ui = useDocumentUiState()
  const layout = useDocumentLayout()
  const draftRef = useRef<string | null>(null)
  const wide = layout.width === 0 || layout.width >= WIDE_MIN_PX
  const aside = useAsideState(showThreads, view, text, revision, blocks, headings, ui, layout, wide)
  const handlers = useEditableHandlers(actions, ui, layout, text, revision, draftRef)
  return (
    <EditableWorkspace
      actions={actions}
      utcOffsetMinutes={utcOffsetMinutes}
      showThreads={showThreads}
      topicName={topicName}
      onOpenPath={onOpenPath}
      onReload={onReload}
      state={{ text, revision, blocks, headings, ui, layout, wide, aside, handlers, draft: draftRef.current }}
    />
  )
}
