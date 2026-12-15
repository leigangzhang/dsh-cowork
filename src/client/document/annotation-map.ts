/**
 * 批注层的纯函数（P4，Claude）：源码偏移 ↔ 阅读态渲染文字的对齐，以及贴边卡片的纵向排布。
 *
 * 阅读态由宿主 MarkdownText 渲染，块级元素只带源码行范围（`data-source-line-start/end`）。
 * 块里渲染出来的文字是源码去掉 Markdown 记号后的子序列（`**`、反引号、`[](url)`、列表标记、表格竖线……），
 * 所以按顺序贪心对齐：渲染文字的每个字符在源码里从当前位置往后找第一个相同字符；空白互相匹配
 * （软换行渲染成空格）。找不到的字符（实体 `&copy;` 之类）记 -1、不前进。
 * 这是原型的近似：渲染字符恰好等于一个更早的记号字符时会对偏，批注仍落在同一块里。
 */

/** 每行起点的偏移；下标 0 是第 1 行。 */
export function lineStarts(text: string): readonly number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

/** 第 lineStart..lineEnd 行（1 起、闭区间）在原文里的 [start, end)，不含最后一行的换行。越界时收进原文。 */
export function blockRange(text: string, lineStart: number, lineEnd: number): { readonly start: number; readonly end: number } {
  const starts = lineStarts(text)
  const first = Math.min(Math.max(lineStart, 1), starts.length)
  const last = Math.min(Math.max(lineEnd, first), starts.length)
  const start = starts[first - 1] ?? 0
  const next = starts[last]
  const end = next === undefined ? text.length : next - 1
  return { start, end: Math.max(start, end) }
}

const isSpace = (code: number): boolean => code === 32 || code === 9 || code === 10 || code === 13 || code === 160

/** 渲染文字的每个 UTF-16 码元 → 源码片段里的偏移（找不到为 -1）。 */
export function alignRendered(rendered: string, source: string): readonly number[] {
  const map: number[] = new Array<number>(rendered.length)
  let cursor = 0
  for (let i = 0; i < rendered.length; i += 1) {
    const code = rendered.charCodeAt(i)
    const space = isSpace(code)
    let found = -1
    for (let j = cursor; j < source.length; j += 1) {
      const candidate = source.charCodeAt(j)
      if (candidate === code || (space && isSpace(candidate))) {
        found = j
        break
      }
    }
    map[i] = found
    if (found >= 0) cursor = found + 1
  }
  return map
}

/**
 * 渲染区间 [from, to) → 源码区间：取区间里第一个、最后一个对上的字符。都对不上为 null。
 */
export function renderedToSource(
  map: readonly number[],
  from: number,
  to: number,
): { readonly start: number; readonly end: number } | null {
  let start = -1
  let end = -1
  for (let i = Math.max(0, from); i < Math.min(to, map.length); i += 1) {
    const at = map[i] ?? -1
    if (at < 0) continue
    if (start < 0) start = at
    end = at + 1
  }
  return start < 0 ? null : { start, end }
}

/**
 * 源码区间 [start, end) → 渲染区间：落在区间里的渲染字符的最小、最大下标。一个都没有为 null。
 */
export function sourceToRendered(
  map: readonly number[],
  start: number,
  end: number,
): { readonly from: number; readonly to: number } | null {
  let from = -1
  let to = -1
  for (let i = 0; i < map.length; i += 1) {
    const at = map[i] ?? -1
    if (at < start || at >= end) continue
    if (from < 0) from = i
    to = i + 1
  }
  return from < 0 ? null : { from, to }
}

export interface CardSlot {
  readonly id: string
  /** 锚点顶部，相对卡片栏。 */
  readonly desired: number
  readonly height: number
}

/**
 * 贴边卡片排布：按 desired 排序后依次往下放，两张卡至少隔 gap。
 * 有当前卡时它对齐自己的锚点；它上面的卡从它往上收（不越过 0 时允许压在锚点之上），下面的往下推。
 * 返回 id → top。
 */
export function layoutCards(slots: readonly CardSlot[], activeId: string | null, gap: number): ReadonlyMap<string, number> {
  const sorted = [...slots].sort((left, right) => left.desired - right.desired || left.id.localeCompare(right.id))
  const tops = new Map<string, number>()
  const activeIndex = activeId === null ? -1 : sorted.findIndex((slot) => slot.id === activeId)

  if (activeIndex < 0) {
    let floor = 0
    for (const slot of sorted) {
      const top = Math.max(slot.desired, floor)
      tops.set(slot.id, top)
      floor = top + slot.height + gap
    }
    return tops
  }

  const active = sorted[activeIndex] as CardSlot
  const activeTop = Math.max(0, active.desired)
  tops.set(active.id, activeTop)
  // 往下推。
  let floor = activeTop + active.height + gap
  for (const slot of sorted.slice(activeIndex + 1)) {
    const top = Math.max(slot.desired, floor)
    tops.set(slot.id, top)
    floor = top + slot.height + gap
  }
  // 往上收：每张卡的底不能越过下一张卡的顶。
  let ceiling = activeTop - gap
  for (const slot of sorted.slice(0, activeIndex).reverse()) {
    const top = Math.min(slot.desired, ceiling - slot.height)
    tops.set(slot.id, top)
    ceiling = top - gap
  }
  // 收到 0 以上放不下时整体往下平移，保持顺序与间距。
  const minTop = Math.min(...tops.values())
  if (minTop < 0) {
    for (const [id, top] of tops) tops.set(id, top - minTop)
  }
  return tops
}
