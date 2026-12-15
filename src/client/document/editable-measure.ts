/**
 * 工作项编辑态的尺寸测量：把锚点所在块/高亮相对侧栏顶部的纵向位置，
 * 以及每张卡片的高度换成纯数据。
 *
 * DOM 元素只按最小结构读取（`getBoundingClientRect`、`querySelector`、
 * `offsetHeight`），React 之外可注入替身，单测在 unit lane 覆盖。
 */
import type { AsideCard } from './editable-aside.ts'
import type { BlockRange } from './editable-blocks.ts'

/** 可测量的 DOM 元素：只需要矩形顶部与按类名查找子元素。 */
export interface MeasurableElement {
  getBoundingClientRect(): { readonly top: number }
  querySelector(selector: string): MeasurableElement | null
}

/** 可测高度的卡片元素。 */
export interface MeasurableCard {
  readonly offsetHeight: number
}

/**
 * 量出每张卡片应对齐的纵坐标：锚点块的批注/建议高亮顶部相对侧栏顶部，
 * 找不到高亮时退回块顶部；结果不小于 0 并取整。
 */
export function measureDesiredTops(
  cards: readonly AsideCard[],
  ranges: readonly BlockRange[],
  blockEls: ReadonlyMap<number, MeasurableElement>,
  asideTop: number,
): Map<string, number> {
  const next = new Map<string, number>()
  for (const card of cards) {
    const hit = ranges.find((entry) => card.start >= entry.start && card.start <= entry.end)
    const blockEl = hit === undefined ? undefined : blockEls.get(hit.block.lineStart)
    if (blockEl !== undefined) {
      const markEl = card.kind === 'thread'
        ? blockEl.querySelector('.cwl-edit-anno-mark')
        : blockEl.querySelector('.cwl-edit-sugg-del')
      const targetEl = markEl ?? blockEl
      next.set(card.id, Math.max(0, Math.round(targetEl.getBoundingClientRect().top - asideTop)))
    }
  }
  return next
}

/** 量出每张卡片当前的高度。 */
export function measureCardHeights(
  cardEls: Iterable<readonly [string, MeasurableCard]>,
): Map<string, number> {
  const next = new Map<string, number>()
  for (const [id, el] of cardEls) next.set(id, el.offsetHeight)
  return next
}

/** 锚点纵坐标表是否与上一次相同（<1px 抖动视为未变，避免重排循环）。 */
export function sameTops(prev: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>): boolean {
  if (prev.size !== next.size) return false
  for (const [id, top] of next) {
    if (Math.abs((prev.get(id) ?? -999) - top) >= 1) return false
  }
  return true
}

/** 卡片高度表是否与上一次完全相同。 */
export function sameHeights(prev: ReadonlyMap<string, number>, next: ReadonlyMap<string, number>): boolean {
  if (prev.size !== next.size) return false
  for (const [id, height] of next) {
    if (prev.get(id) !== height) return false
  }
  return true
}
