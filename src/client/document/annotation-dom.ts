/**
 * 批注层的 DOM 端（P4，Claude）：在宿主渲染好的 Markdown 上，把选区换成源码偏移、把源码区间换回 DOM Range。
 * 对齐规则见 annotation-map.ts。只读 DOM，不改宿主渲染出来的节点（高亮走 CSS Custom Highlight）。
 *
 * Browser lane: this module is exercised by the real-browser specs, not the
 * Node unit lane. Each function stays at cyclomatic complexity 4 or below and
 * 60 lines or fewer; the pure mapping rules live in annotation-map.ts.
 */
import { alignRendered, blockRange, renderedToSource, sourceToRendered } from './annotation-map.ts'

interface TextEntry {
  readonly node: Text
  /** 在块渲染文字里的起点。 */
  readonly from: number
}

/** 最内层的带行号块（段落、标题、列表项里的段落、表格行、代码块）。 */
export interface LeafBlock {
  readonly el: HTMLElement
  /** 块在源码里的 [start, end)。 */
  readonly start: number
  readonly end: number
  readonly map: readonly number[]
  readonly texts: readonly TextEntry[]
  readonly length: number
}

const LINE_ATTR = 'data-source-line-start'

/** 建议预览是批注层插进去的，不属于原文；对齐时跳过。 */
function isAnnotationText(node: Node): boolean {
  const parent = node.parentElement
  return parent !== null && parent.closest('.cwl-anno-ins-inline') !== null
}

/** 文本节点的内容，没有时为空白串。 */
function nodeValueOf(node: Node): string {
  return node.nodeValue === null ? '' : node.nodeValue
}

/** 按 TreeWalker 顺序收集块里的文本节点，拼出块渲染文字。 */
function collectBlockTexts(el: HTMLElement): { texts: TextEntry[]; rendered: string } {
  const texts: TextEntry[] = []
  let rendered = ''
  const walker = el.ownerDocument.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const value = nodeValueOf(node)
    if (value === '') continue
    if (isAnnotationText(node)) continue
    texts.push({ node: node as Text, from: rendered.length })
    rendered += value
  }
  return { texts, rendered }
}

/** 块的行范围；行号属性不合法时为 null。 */
function readLineRange(el: HTMLElement): { readonly lineStart: number; readonly lineEnd: number } | null {
  const lineStart = Number(el.getAttribute(LINE_ATTR))
  const endAttr = el.getAttribute('data-source-line-end')
  const lineEnd = endAttr === null ? lineStart : Number(endAttr)
  if (!Number.isFinite(lineStart)) return null
  if (!Number.isFinite(lineEnd)) return null
  return { lineStart, lineEnd }
}

export function collectBlocks(root: HTMLElement, text: string): readonly LeafBlock[] {
  const blocks: LeafBlock[] = []
  for (const el of root.querySelectorAll<HTMLElement>(`[${LINE_ATTR}]`)) {
    if (el.querySelector(`[${LINE_ATTR}]`) !== null) continue
    const lines = readLineRange(el)
    if (lines === null) continue
    const range = blockRange(text, lines.lineStart, lines.lineEnd)
    const { texts, rendered } = collectBlockTexts(el)
    blocks.push({
      el,
      start: range.start,
      end: range.end,
      map: alignRendered(rendered, text.slice(range.start, range.end)),
      texts,
      length: rendered.length,
    })
  }
  return blocks
}

/** 文本节点内的边界位置 → 块渲染文字里的位置。 */
function textOffset(block: LeafBlock, node: Node, offset: number): number | null {
  const entry = block.texts.find((text) => text.node === node)
  return entry === undefined ? null : entry.from + offset
}

/** 元素边界（非文本节点）→ 块渲染文字里的位置。 */
function boundaryOffset(block: LeafBlock, node: Node, offset: number): number | null {
  const doc = node.ownerDocument
  if (doc === null) return null
  const boundary = doc.createRange()
  boundary.setStart(node, offset)
  for (const entry of block.texts) {
    // 文本节点开头在边界之后：边界就在它前面。
    if (boundary.comparePoint(entry.node, 0) === 1) return entry.from
  }
  return block.length
}

/** 边界点在块渲染文字里的位置；不在块内为 null。 */
function renderedOffset(block: LeafBlock, node: Node, offset: number): number | null {
  if (!block.el.contains(node)) return null
  if (node.nodeType === Node.TEXT_NODE) return textOffset(block, node, offset)
  return boundaryOffset(block, node, offset)
}

function blockIndexOf(blocks: readonly LeafBlock[], node: Node): number {
  return blocks.findIndex((block) => block.el.contains(node))
}

/** 去掉首端空白后的下标。 */
function trimStart(text: string, start: number, end: number): number {
  let index = start
  while (index < end) {
    if (!/\s/.test(text.charAt(index))) break
    index += 1
  }
  return index
}

/** 去掉尾端空白后的下标。 */
function trimEnd(text: string, start: number, end: number): number {
  let index = end
  while (index > start) {
    if (!/\s/.test(text.charAt(index - 1))) break
    index -= 1
  }
  return index
}

function trimRange(text: string, start: number, end: number): { start: number; end: number } | null {
  const from = trimStart(text, start, end)
  const to = trimEnd(text, from, end)
  return from < to ? { start: from, end: to } : null
}

/** 选区起点所在的块；不在块里时取起点之后的第一个块。 */
function startBlockIndex(blocks: readonly LeafBlock[], range: Range): number {
  const direct = blockIndexOf(blocks, range.startContainer)
  if (direct >= 0) return direct
  return blocks.findIndex((block) => range.comparePoint(block.el, 0) >= 0)
}

/** 选区终点所在的块；不在块里时取终点之前的最后一个块。 */
function endBlockIndex(blocks: readonly LeafBlock[], range: Range): number {
  const direct = blockIndexOf(blocks, range.endContainer)
  if (direct >= 0) return direct
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i] as LeafBlock
    if (range.comparePoint(block.el, block.el.childNodes.length) <= 0) return i
  }
  return -1
}

/** 起点是否落在 first 块里；在其中时用选区位置，否则从块首开始。 */
function firstBlockStartOffset(blocks: readonly LeafBlock[], first: number, range: Range): number {
  if (blockIndexOf(blocks, range.startContainer) !== first) return 0
  return renderedOffset(blocks[first] as LeafBlock, range.startContainer, range.startOffset) ?? 0
}

/** 从 first 块往后找起点；起点在 first 块里的具体位置由选区给出。 */
function projectStart(blocks: readonly LeafBlock[], first: number, last: number, range: Range): number | null {
  const from = firstBlockStartOffset(blocks, first, range)
  for (let i = first; i <= last; i += 1) {
    const block = blocks[i] as LeafBlock
    const hit = renderedToSource(block.map, i === first ? from : 0, block.length)
    if (hit !== null) return block.start + hit.start
  }
  return null
}

/** 第 index 块里终点对应的渲染位置。 */
function endOffsetIn(
  blocks: readonly LeafBlock[],
  last: number,
  index: number,
  range: Range,
): number {
  const block = blocks[index] as LeafBlock
  if (index !== last) return block.length
  if (blockIndexOf(blocks, range.endContainer) !== last) return block.length
  return renderedOffset(block, range.endContainer, range.endOffset) ?? block.length
}

/** 从 last 块往前找终点；终点在 last 块里的具体位置由选区给出。 */
function projectEnd(blocks: readonly LeafBlock[], first: number, last: number, range: Range): number | null {
  for (let i = last; i >= first; i -= 1) {
    const block = blocks[i] as LeafBlock
    const to = endOffsetIn(blocks, last, i, range)
    const hit = renderedToSource(block.map, 0, to)
    if (hit !== null) return block.start + hit.end
  }
  return null
}

function hasBlocks(first: number, last: number): boolean {
  return first >= 0 && last >= first
}

function projectRange(
  blocks: readonly LeafBlock[],
  first: number,
  last: number,
  range: Range,
  text: string,
): { readonly start: number; readonly end: number } | null {
  const start = projectStart(blocks, first, last, range)
  if (start === null) return null
  const end = projectEnd(blocks, first, last, range)
  if (end === null) return null
  return trimRange(text, start, end)
}

/**
 * 选区 → 源码 [start, end)（去掉首尾空白）。选区两端都要在带行号的块里；落在块之间时，起点取下一块开头、终点取上一块结尾。
 */
export function rangeToSource(
  blocks: readonly LeafBlock[],
  range: Range,
  text: string,
): { readonly start: number; readonly end: number } | null {
  const first = startBlockIndex(blocks, range)
  const last = endBlockIndex(blocks, range)
  if (!hasBlocks(first, last)) return null
  return projectRange(blocks, first, last, range, text)
}

/** 渲染位置 index 是否落在这一条文本节点里。 */
function containsIndex(from: number, length: number, index: number, preferEnd: boolean): boolean {
  if (preferEnd) return index > from && index <= from + length
  return index >= from && index < from + length
}

function domPoint(block: LeafBlock, index: number, preferEnd: boolean): { node: Text; offset: number } | null {
  for (let i = 0; i < block.texts.length; i += 1) {
    const entry = block.texts[i] as TextEntry
    if (containsIndex(entry.from, entry.node.length, index, preferEnd)) {
      return { node: entry.node, offset: index - entry.from }
    }
  }
  return null
}

function overlaps(block: LeafBlock, start: number, end: number): boolean {
  return block.end > start && block.start < end
}

function rangeInBlock(block: LeafBlock, start: number, end: number): Range | null {
  const hit = sourceToRendered(block.map, Math.max(0, start - block.start), end - block.start)
  if (hit === null) return null
  const from = domPoint(block, hit.from, false)
  if (from === null) return null
  const to = domPoint(block, hit.to, true)
  if (to === null) return null
  const range = block.el.ownerDocument.createRange()
  range.setStart(from.node, from.offset)
  range.setEnd(to.node, to.offset)
  return range
}

/** 源码区间 → 每个相交块里的一段 DOM Range（按文档顺序）。 */
export function sourceToRanges(blocks: readonly LeafBlock[], start: number, end: number): readonly Range[] {
  const ranges: Range[] = []
  for (const block of blocks) {
    if (!overlaps(block, start, end)) continue
    const range = rangeInBlock(block, start, end)
    if (range !== null) ranges.push(range)
  }
  return ranges
}

interface Caret {
  readonly node: Node
  readonly offset: number
}

function caretPosition(doc: Document, x: number, y: number): Caret | null {
  const position = doc.caretPositionFromPoint(x, y)
  return position === null ? null : { node: position.offsetNode, offset: position.offset }
}

function caretRange(doc: Document, x: number, y: number): Caret | null {
  const range = doc.caretRangeFromPoint(x, y)
  return range === null ? null : { node: range.startContainer, offset: range.startOffset }
}

/** Same precedence as before: caretPositionFromPoint wins whenever the host exposes it. */
function caretFromPoint(doc: Document, x: number, y: number): Caret | null {
  if (typeof doc.caretPositionFromPoint === 'function') return caretPosition(doc, x, y)
  if (typeof doc.caretRangeFromPoint === 'function') return caretRange(doc, x, y)
  return null
}

/** 块里的源码位置（光标后面那个字符；在块尾时取前一个）。 */
function sourceHit(block: LeafBlock, at: number): { readonly start: number } | null {
  return renderedToSource(block.map, at, block.length) ?? renderedToSource(block.map, 0, at)
}

function sourceOffsetAt(blocks: readonly LeafBlock[], caret: Caret): number | null {
  const index = blockIndexOf(blocks, caret.node)
  if (index < 0) return null
  const block = blocks[index] as LeafBlock
  const at = renderedOffset(block, caret.node, caret.offset)
  if (at === null) return null
  const hit = sourceHit(block, at)
  return hit === null ? null : block.start + hit.start
}

/** 点击位置 → 源码偏移；不在带行号的块里为 null。 */
export function pointToSource(blocks: readonly LeafBlock[], x: number, y: number): number | null {
  const first = blocks[0]
  if (first === undefined) return null
  const caret = caretFromPoint(first.el.ownerDocument, x, y)
  if (caret === null) return null
  return sourceOffsetAt(blocks, caret)
}

/** CSS Custom Highlight 可用时才登记。 */
function highlightsAvailable(): boolean {
  return typeof CSS !== 'undefined' && 'highlights' in CSS && typeof Highlight !== 'undefined'
}

/** CSS Custom Highlight 可用时登记一组高亮；不可用时静默跳过（只少了底色，批注卡照常）。 */
export function setHighlight(name: string, ranges: readonly Range[]): void {
  if (!highlightsAvailable()) return
  if (ranges.length === 0) CSS.highlights.delete(name)
  else CSS.highlights.set(name, new Highlight(...ranges))
}
