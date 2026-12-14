/**
 * 文字锚点与建议（P4）：纯函数。规则以 tests/domains/document/text-anchor.test.mjs（模块 text-anchor）为准。
 * 位置一律是 UTF-16 码元下标（JS 字符串下标），区间左闭右开 [start, end)。行号从 1 开始。
 *
 * 一、anchorFromRange(text, start, end, revision)
 *  - 要求 0 ≤ start < end ≤ text.length，否则抛 RangeError。
 *  - quote = text[start, end)；prefix = text[max(0, start − ANCHOR_CONTEXT_CHARS), start)；
 *    suffix = text[end, min(len, end + ANCHOR_CONTEXT_CHARS))。
 *  - startLine = 1 + text[0, start) 里的换行数；endLine = 1 + text[0, end − 1) 里的换行数（原文最后一个字符所在行）。
 *
 * 二、relocateAnchor(text, revision, anchor) → { status, anchor, start, end }
 *  1. 候选 = text 里所有等于 anchor.quote 的位置 i（可以重叠，按 i 升序）。没有候选 →
 *     { status: 'stale', anchor: 原锚点不变, start: null, end: null }。
 *  2. 每个候选打分：前文分 = anchor.prefix 与 text[i − |prefix|, i)（不足时取到开头）的最长公共后缀长度；
 *     后文分 = anchor.suffix 与 text[i + |quote|, …) 的最长公共前缀长度（最多比 |suffix| 个）；总分 = 两者之和。
 *  3. 取总分最高的；同分取 |候选的 startLine − anchor.startLine| 最小的；再同取 i 最小的。
 *  4. 新锚点 = anchorFromRange(text, i, i + |quote|, revision)。status：新锚点的 prefix、suffix、startLine
 *     都与原锚点相同 → 'exact'，否则 'moved'。start = i，end = i + |quote|。
 *
 * 三、applySuggestion(text, revision, suggestion) → { ok: true, text, start, end } | { ok: false, reason: 'stale' }
 *    r = relocateAnchor(text, revision, suggestion.anchor)；stale → { ok: false }；
 *    否则 text[0, r.start) + replacement + text[r.end, …)，start = r.start，end = r.start + |replacement|。
 *
 * 四、suggestionSegments(text, revision, suggestions) → { segments, conflicts, stale }
 *    把待处理建议叠在原文上给建议模式渲染。
 *  1. 只看 status = 'open' 的建议。逐个 relocateAnchor：找不到的 suggestionId 进 stale（按输入顺序）。
 *  2. 其余按 (start 升序, createdAt 升序, 输入顺序) 排序后依次放置：start < 已放置建议的最大 end 的（重叠）
 *     进 conflicts（按放置顺序），不放。
 *  3. segments 按原文顺序：未被建议覆盖的原文为 { kind: 'text', text }；每个放置的建议依次给
 *     { kind: 'delete', text: quote, suggestionId }，replacement 非空时再给 { kind: 'insert', text: replacement, suggestionId }。
 *     相邻的 text 段合并，空的 text 段不输出。text 为空串且没有建议时 segments 为 []。
 */
import { ANCHOR_CONTEXT_CHARS, type Suggestion, type TextAnchor } from '../../protocol/index.js'

function countNewlinesBefore(text: string, end: number): number {
  let count = 0
  for (let index = 0; index < end; index++) {
    if (text[index] === '\n') count++
  }
  return count
}

function commonSuffixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length)
  let length = 0
  while (length < limit && left[left.length - 1 - length] === right[right.length - 1 - length]) {
    length++
  }
  return length
}

function commonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length)
  let length = 0
  while (length < limit && left[length] === right[length]) length++
  return length
}

export function anchorFromRange(text: string, start: number, end: number, revision: number): TextAnchor {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end > text.length || start >= end) {
    throw new RangeError(`锚点区间非法：[${start}, ${end})，文本长度 ${text.length}`)
  }
  return {
    quote: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - ANCHOR_CONTEXT_CHARS), start),
    suffix: text.slice(end, Math.min(text.length, end + ANCHOR_CONTEXT_CHARS)),
    startLine: 1 + countNewlinesBefore(text, start),
    endLine: 1 + countNewlinesBefore(text, end - 1),
    revision,
  }
}

export type RelocateResult =
  | { readonly status: 'exact' | 'moved'; readonly anchor: TextAnchor; readonly start: number; readonly end: number }
  | { readonly status: 'stale'; readonly anchor: TextAnchor; readonly start: null; readonly end: null }

interface Candidate {
  readonly index: number
  readonly startLine: number
  readonly score: number
}

function findCandidates(text: string, anchor: TextAnchor): Candidate[] {
  const candidates: Candidate[] = []
  let startLine = 1
  let counted = 0
  let searchFrom = 0
  for (;;) {
    const index = text.indexOf(anchor.quote, searchFrom)
    if (index < 0) break
    for (; counted < index; counted++) {
      if (text[counted] === '\n') startLine++
    }
    const before = text.slice(Math.max(0, index - anchor.prefix.length), index)
    const after = text.slice(index + anchor.quote.length, index + anchor.quote.length + anchor.suffix.length)
    candidates.push({
      index,
      startLine,
      score: commonSuffixLength(anchor.prefix, before) + commonPrefixLength(anchor.suffix, after),
    })
    searchFrom = index + 1
  }
  return candidates
}

function pickBestCandidate(candidates: readonly Candidate[], anchorLine: number): Candidate {
  let best = candidates[0]
  for (let position = 1; position < candidates.length; position++) {
    const candidate = candidates[position]
    if (candidate.score > best.score) {
      best = candidate
    } else if (
      candidate.score === best.score
      && Math.abs(candidate.startLine - anchorLine) < Math.abs(best.startLine - anchorLine)
    ) {
      // 完全同分时保留更靠前的候选（扫描顺序已按 index 升序）。
      best = candidate
    }
  }
  return best
}

function relocationStatus(relocated: TextAnchor, anchor: TextAnchor): 'exact' | 'moved' {
  return relocated.prefix === anchor.prefix
    && relocated.suffix === anchor.suffix
    && relocated.startLine === anchor.startLine
    ? 'exact'
    : 'moved'
}

export function relocateAnchor(text: string, revision: number, anchor: TextAnchor): RelocateResult {
  // 协议要求 quote 非空；空原文没有任何可定位的含义。
  if (anchor.quote === '') return { status: 'stale', anchor, start: null, end: null }

  const candidates = findCandidates(text, anchor)
  if (candidates.length === 0) return { status: 'stale', anchor, start: null, end: null }

  const best = pickBestCandidate(candidates, anchor.startLine)
  const start = best.index
  const end = start + anchor.quote.length
  const relocated = anchorFromRange(text, start, end, revision)
  return { status: relocationStatus(relocated, anchor), anchor: relocated, start, end }
}

export type ApplySuggestionResult =
  | { readonly ok: true; readonly text: string; readonly start: number; readonly end: number }
  | { readonly ok: false; readonly reason: 'stale' }

export function applySuggestion(
  text: string,
  revision: number,
  suggestion: Pick<Suggestion, 'anchor' | 'replacement'>,
): ApplySuggestionResult {
  const relocated = relocateAnchor(text, revision, suggestion.anchor)
  if (relocated.status === 'stale') return { ok: false, reason: 'stale' }
  return {
    ok: true,
    text: text.slice(0, relocated.start) + suggestion.replacement + text.slice(relocated.end),
    start: relocated.start,
    end: relocated.start + suggestion.replacement.length,
  }
}

export type SuggestionSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'delete' | 'insert'; readonly text: string; readonly suggestionId: string }

export interface SuggestionLayout {
  readonly segments: readonly SuggestionSegment[]
  readonly conflicts: readonly string[]
  readonly stale: readonly string[]
}

interface PlacedSuggestion {
  readonly suggestion: Suggestion
  readonly start: number
  readonly end: number
  readonly inputIndex: number
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function suggestionSegments(text: string, revision: number, suggestions: readonly Suggestion[]): SuggestionLayout {
  const stale: string[] = []
  const open: PlacedSuggestion[] = []
  suggestions.forEach((suggestion, inputIndex) => {
    if (suggestion.status !== 'open') return
    const relocated = relocateAnchor(text, revision, suggestion.anchor)
    if (relocated.status === 'stale') {
      stale.push(suggestion.suggestionId)
      return
    }
    open.push({ suggestion, start: relocated.start, end: relocated.end, inputIndex })
  })
  open.sort((left, right) => (
    left.start - right.start
    || compareText(left.suggestion.createdAt, right.suggestion.createdAt)
    || left.inputIndex - right.inputIndex
  ))

  const placed: PlacedSuggestion[] = []
  const conflicts: string[] = []
  let placedEnd = 0
  for (const candidate of open) {
    if (candidate.start < placedEnd) {
      conflicts.push(candidate.suggestion.suggestionId)
      continue
    }
    placed.push(candidate)
    placedEnd = Math.max(placedEnd, candidate.end)
  }

  const segments: SuggestionSegment[] = []
  // 每段未被建议覆盖的原文都紧跟在 delete / insert 段之后（或位于开头），不会与已有 text 段相邻。
  const pushText = (value: string): void => {
    if (value === '') return
    segments.push({ kind: 'text', text: value })
  }

  let cursor = 0
  for (const candidate of placed) {
    pushText(text.slice(cursor, candidate.start))
    const suggestionId = candidate.suggestion.suggestionId
    segments.push({ kind: 'delete', text: text.slice(candidate.start, candidate.end), suggestionId })
    if (candidate.suggestion.replacement !== '') {
      segments.push({ kind: 'insert', text: candidate.suggestion.replacement, suggestionId })
    }
    cursor = candidate.end
  }
  pushText(text.slice(cursor))

  return { segments, conflicts, stale }
}
