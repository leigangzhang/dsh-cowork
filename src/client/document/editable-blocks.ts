/**
 * 工作项编辑态（P4）的文档块与文本工具：顶层块行范围、目录标题、mermaid
 * 围栏节点链、作者标签，以及块容器上的样式/可访问性取值。
 *
 * 顶层块取 markdown-it 顶层 token 的行范围，代码块里的空行不会把块切开。
 * 这些函数不依赖 React 或 DOM，单测在 unit lane 覆盖。
 */
import MarkdownIt from 'markdown-it'
import { blockSource } from './block-edit.ts'
import { blockRange } from './annotation-map.ts'
import type { DocumentAuthor } from '../../protocol/index.ts'

const PARSER = new MarkdownIt({ html: false })

/** 宽屏与窄屏的分界：达到这个宽度才显示目录与批注栏。 */
export const WIDE_MIN_PX = 1080

/** 邻卡之间的最小间隙（px），与 annotation-map 的排布间距一致。 */
export const CARD_GAP = 24

export interface TopBlock {
  readonly lineStart: number
  readonly lineEnd: number
}

/** 顶层块的行范围（1 起、闭区间），按文档顺序。 */
export function topLevelBlocks(text: string): readonly TopBlock[] {
  const blocks: TopBlock[] = []
  for (const token of PARSER.parse(text, {})) {
    if (token.level !== 0 || token.nesting === -1 || token.map === null) continue
    blocks.push({ lineStart: token.map[0] + 1, lineEnd: token.map[1] })
  }
  return blocks
}

export interface HeadingItem {
  readonly lineStart: number
  readonly level: number
  readonly title: string
}

/** 从顶层块中提取 1–3 级 ATX 标题，供左目录与「当前章节」高亮使用。 */
export function extractHeadings(text: string, blocks: readonly TopBlock[]): readonly HeadingItem[] {
  const items: HeadingItem[] = []
  for (const block of blocks) {
    const src = blockSource(text, block.lineStart, block.lineEnd).trim()
    const match = /^(#{1,3})\s+(.+)$/.exec(src)
    if (match === null) continue
    items.push({
      lineStart: block.lineStart,
      level: match[1]!.length,
      title: match[2]!.trim(),
    })
  }
  return items
}

/** 解析 ```mermaid 围栏块里的简单节点链（用于编辑态内联预览卡）。 */
export function parseMermaidChain(source: string): readonly string[] | null {
  const match = /^```mermaid\s*\n([\s\S]*?)\n```$/.exec(source.trim())
  if (match === null) return null
  const body = match[1] ?? ''
  const lines = body.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !/^(flowchart|graph)\b/i.test(line))
  const first = lines[0]
  if (first === undefined) return []
  return first.split(/\s*-->\s*/).map((part) => part.replace(/^[^[\]()]+\[([^\]]+)\]$/, '$1').trim()).filter(Boolean)
}

/** 一个顶层块在全文中的字符范围。 */
export interface BlockRange {
  readonly block: TopBlock
  readonly start: number
  readonly end: number
}

/** 每个顶层块的行范围换算成全文偏移；偏移定位与侧栏卡片共用。 */
export function blockRanges(text: string, blocks: readonly TopBlock[]): readonly BlockRange[] {
  return blocks.map((block) => ({ block, ...blockRange(text, block.lineStart, block.lineEnd) }))
}

/** 锚点偏移落在哪个顶层块（按文档顺序取第一个命中）。 */
export function blockForOffset(ranges: readonly BlockRange[], offset: number): TopBlock | null {
  for (const entry of ranges) {
    if (offset >= entry.start && offset <= entry.end) return entry.block
  }
  return null
}

/** 批注/建议的作者显示名；主题作者没有名字时退回「主题」。 */
export function authorLabel(author: DocumentAuthor, topicName: string | null): string {
  if (author === 'user') return '你'
  if (author === 'master') return '主控'
  return topicName ?? '主题'
}

/** 头像里的单字徽标。 */
export function authorBadge(author: DocumentAuthor): string {
  if (author === 'user') return '你'
  if (author === 'master') return '主'
  return '题'
}

/** 块容器的类名：mermaid 预览块多一个修饰类。 */
export function blockClassName(isMermaid: boolean): string {
  return isMermaid ? 'cwl-edit-block cwl-edit-block-mermaid' : 'cwl-edit-block'
}

/** 块容器是否可聚焦：阅读态没有动作时退出 tab 顺序。 */
export function blockTabIndex(hasActions: boolean): number {
  return hasActions ? 0 : -1
}

/** 块容器的 `data-disabled`：正在编辑或没有动作时标记为不可点。 */
export function blockDataDisabled(editing: boolean, hasActions: boolean): 'true' | undefined {
  return editing || !hasActions ? 'true' : undefined
}

/** 这个块是否正是当前编辑块（行范围必须同时相同）。 */
export function isEditingBlock(editing: TopBlock | null, block: TopBlock): boolean {
  return editing !== null && editing.lineStart === block.lineStart && editing.lineEnd === block.lineEnd
}

/**
 * 一次块内编辑开始时捕获的快照：基础版本、整篇文本、块源文本与定位锚点。
 * 编辑期间视图重读不刷新这些值，保存始终以它为基准，冲突交给服务端判定。
 */
export interface BlockEditSession {
  readonly block: TopBlock
  readonly baseRevision: number
  readonly text: string
  readonly source: string
}

/** 进入块编辑时捕获保存基准与定位锚点。 */
export function beginBlockEdit(block: TopBlock, text: string, revision: number): BlockEditSession {
  return {
    block: { lineStart: block.lineStart, lineEnd: block.lineEnd },
    baseRevision: revision,
    text,
    source: blockSource(text, block.lineStart, block.lineEnd),
  }
}

/** 当前顶层块里是否还有快照锚定的原块（行范围完全相同）。 */
export function hasEditingBlock(blocks: readonly TopBlock[], editing: BlockEditSession | null): boolean {
  return editing !== null && blocks.some((block) => isEditingBlock(editing.block, block))
}
