/**
 * 工作项编辑态的侧栏数据：未解决的批注/建议按锚点放到所在块，已解决与
 * 已脱离的进归档；目录当前项、默认激活卡片、卡片纵坐标与侧栏最小高度。
 *
 * 这些函数只做定位与排布计算，不读 DOM；DOM 尺寸由 editable-measure.ts
 * 在浏览器侧量好后传进来，单测在 unit lane 覆盖。
 */
import { relocateAnchor } from '../../domains/document/text-anchor.ts'
import type { AnnotationThread, DocumentView, Suggestion } from '../../protocol/index.ts'
import { layoutCards, type CardSlot } from './annotation-map.ts'
import { blockForOffset, blockRanges, CARD_GAP, type TopBlock } from './editable-blocks.ts'
import type { MarkdownHighlight } from './markdown-text.tsx'
import type { DocumentActions } from './document-actions.ts'

/** 侧栏里的一张批注卡。 */
export interface ThreadCard {
  readonly id: string
  readonly kind: 'thread'
  readonly thread: AnnotationThread
  readonly start: number
  readonly end: number
}

/** 侧栏里的一张建议卡。 */
export interface SuggestionCard {
  readonly id: string
  readonly kind: 'suggestion'
  readonly suggestion: Suggestion
  readonly start: number
  readonly end: number
}

export type AsideCard = ThreadCard | SuggestionCard

export interface ThreadPlacement {
  readonly cards: AsideCard[]
  readonly resolved: AnnotationThread[]
  readonly stale: AnnotationThread[]
  readonly firstLine: number | null
}

/** 侧栏卡片、已解决/已脱离批注、正文高亮与第一条批注所在行。 */
export interface AsideData {
  readonly cards: AsideCard[]
  readonly resolved: readonly AnnotationThread[]
  readonly stale: readonly AnnotationThread[]
  readonly blockHighlights: ReadonlyMap<number, MarkdownHighlight[]>
  readonly firstThreadLine: number | null
}

/** 同一块上的批注/建议高亮按行累积；MarkdownText 逐块消费。 */
function addHighlight(map: Map<number, MarkdownHighlight[]>, lineStart: number, highlight: MarkdownHighlight): void {
  const list = map.get(lineStart)
  if (list === undefined) map.set(lineStart, [highlight])
  else list.push(highlight)
}

/** 放置未解决的批注：命中锚点进侧栏卡片并给所在块加高亮，脱离的进「已脱离」。 */
function locateThreads(
  threads: readonly AnnotationThread[],
  text: string,
  revision: number,
  ranges: ReturnType<typeof blockRanges>,
  addHl: (lineStart: number, highlight: MarkdownHighlight) => void,
): ThreadPlacement {
  const cards: AsideCard[] = []
  const resolved: AnnotationThread[] = []
  const stale: AnnotationThread[] = []
  let firstLine: number | null = null
  for (const thread of threads) {
    if (thread.resolved) {
      resolved.push(thread)
      continue
    }
    const hit = thread.anchorStatus === 'stale' || thread.anchor === null
      ? null
      : relocateAnchor(text, revision, thread.anchor)
    if (hit === null || hit.status === 'stale') {
      stale.push(thread)
      continue
    }
    cards.push({ id: thread.threadId, kind: 'thread', thread, start: hit.start, end: hit.end })
    const hitBlock = blockForOffset(ranges, hit.start)
    if (hitBlock === null) continue
    if (firstLine === null) firstLine = hitBlock.lineStart
    addHl(hitBlock.lineStart, { text: text.slice(hit.start, hit.end), className: 'cwl-edit-anno-mark' })
  }
  return { cards, resolved, stale, firstLine }
}

/** 放置待处理建议：命中锚点进侧栏卡片，单行替换给正文加删除/插入高亮。 */
function locateSuggestions(
  suggestions: readonly Suggestion[],
  text: string,
  revision: number,
  ranges: ReturnType<typeof blockRanges>,
  addHl: (lineStart: number, highlight: MarkdownHighlight) => void,
): AsideCard[] {
  const cards: AsideCard[] = []
  for (const suggestion of suggestions) {
    if (suggestion.status !== 'open') continue
    const hit = relocateAnchor(text, revision, suggestion.anchor)
    if (hit.status === 'stale') continue
    cards.push({ id: suggestion.suggestionId, kind: 'suggestion', suggestion, start: hit.start, end: hit.end })
    const hitBlock = blockForOffset(ranges, hit.start)
    if (hitBlock === null || suggestion.replacement.includes('\n')) continue
    addHl(hitBlock.lineStart, {
      text: text.slice(hit.start, hit.end),
      className: 'cwl-edit-sugg-del',
      replacement: suggestion.replacement,
      replacementClassName: 'cwl-edit-sugg-ins',
    })
  }
  return cards
}

/** 侧栏卡片、已解决/已脱离批注、正文高亮与第一条批注所在行。 */
export function buildAsideData(
  view: DocumentView,
  text: string,
  revision: number,
  blocks: readonly TopBlock[],
): AsideData {
  const ranges = blockRanges(text, blocks)
  const blockHighlights = new Map<number, MarkdownHighlight[]>()
  const addHl = (lineStart: number, highlight: MarkdownHighlight): void => addHighlight(blockHighlights, lineStart, highlight)
  const threads = locateThreads(view.threads, text, revision, ranges, addHl)
  const suggestions = locateSuggestions(view.suggestions, text, revision, ranges, addHl)
  return {
    cards: [...threads.cards, ...suggestions],
    resolved: threads.resolved,
    stale: threads.stale,
    blockHighlights,
    firstThreadLine: threads.firstLine,
  }
}

/** 目录当前项：优先用户选中的标题，否则包含第一条批注的章节，再否则第一个标题。 */
export function activeHeadingLine(
  headings: readonly { readonly lineStart: number }[],
  selectedHeading: number | null,
  firstThreadLine: number | null,
): number | null {
  if (selectedHeading !== null && headings.some((heading) => heading.lineStart === selectedHeading)) return selectedHeading
  if (firstThreadLine !== null) {
    let current: number | null = null
    for (const heading of headings) {
      if (heading.lineStart <= firstThreadLine) current = heading.lineStart
    }
    if (current !== null) return current
  }
  return headings[0]?.lineStart ?? null
}

/** 默认激活的卡片：保留仍存在的选择，否则第一条批注卡，再否则第一张卡。 */
export function effectiveActiveCard(cards: readonly AsideCard[], activeCardId: string | null): string | null {
  if (activeCardId !== null && cards.some((card) => card.id === activeCardId)) return activeCardId
  return cards.find((card) => card.kind === 'thread')?.id ?? cards[0]?.id ?? null
}

/** 按锚点位置与卡片高度排布侧栏卡片；有激活卡时它对齐自己的锚点。 */
export function asideCardTops(
  cards: readonly AsideCard[],
  desiredTops: ReadonlyMap<string, number>,
  cardHeights: ReadonlyMap<string, number>,
  activeCardId: string | null,
): ReadonlyMap<string, number> {
  const slots: CardSlot[] = cards.map((card) => ({
    id: card.id,
    desired: desiredTops.get(card.id) ?? 0,
    height: cardHeights.get(card.id) ?? 120,
  }))
  return layoutCards(slots, activeCardId, CARD_GAP)
}

/** 侧栏列表的最小高度：最后一张卡片底边。 */
export function asideMinHeight(
  cardTops: ReadonlyMap<string, number>,
  cardHeights: ReadonlyMap<string, number>,
): number {
  let bottom = 0
  for (const [id, top] of cardTops) bottom = Math.max(bottom, top + (cardHeights.get(id) ?? 120))
  return bottom
}

/** 卡片操作是否禁用：没有动作接口或有另一张卡正在处理。 */
export function cardDisabled(actions: DocumentActions | null, busyCard: string | null): boolean {
  return actions === null || busyCard !== null
}

/** 建议卡的正文：有一句话理由用理由，否则显示替换后的文本。 */
export function suggestionBody(suggestion: Suggestion): string {
  return suggestion.rationale ?? `改为「${suggestion.replacement}」`
}

/** 归档区是否显示：打开了「全部批注」且确实有已解决或已脱离的批注。 */
export function archiveVisible(
  showAllThreads: boolean,
  resolved: readonly AnnotationThread[],
  stale: readonly AnnotationThread[],
): boolean {
  return showAllThreads && (resolved.length > 0 || stale.length > 0)
}
