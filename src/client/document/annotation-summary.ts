/**
 * Annotation layer text rules (L12a, split out of the lab annotation layer):
 * how a suggestion previews in the body, the author/title labels, and the
 * suggestion summary card copy. Pure functions only, so the unit lane can pin
 * every branch without mounting React or a DOM.
 */
import type { DocumentAuthor, Suggestion } from '../../protocol/index.ts'

/** Author names shown on annotation cards. */
export const AUTHOR_LABEL: Readonly<Record<DocumentAuthor, string>> = {
  user: '你',
  topic: '主题',
  master: '主控',
}

/** The one-character avatar for an author. */
export const AVATAR_CHAR: Readonly<Record<DocumentAuthor, string>> = {
  user: '你',
  topic: '题',
  master: '主',
}

/** Suggestion status copy, keyed by the protocol status. */
export const SUGGESTION_STATUS_LABEL: Readonly<Record<Suggestion['status'], string>> = {
  open: '待处理',
  accepted: '已接受',
  rejected: '已拒绝',
  stale: '原文已改动',
}

/** How a suggestion is drawn in the body: inline replacement or a new block below the anchor. */
export interface SuggestionPreview {
  readonly kind: 'inline' | 'block'
  /** Text actually written into the body (a block insert takes only what follows the blank line). */
  readonly text: string
  /** Whether the original quote is struck through. Insert-only suggestions are not. */
  readonly markAnchor: boolean
}

/**
 * A suggestion that starts with the original quote and then a blank line is a
 * whole-block insert; the rest replace the quote inline with the quote struck.
 */
export function suggestionPreview(suggestion: Suggestion): SuggestionPreview | null {
  const replacement = suggestion.replacement
  if (replacement === '') return null
  const quote = suggestion.anchor.quote
  if (!replacement.startsWith(quote)) return { kind: 'inline', text: replacement, markAnchor: true }
  const rest = replacement.slice(quote.length)
  if (!/^\s*\n\s*\n/.test(rest)) return { kind: 'inline', text: replacement, markAnchor: true }
  const text = rest.trim()
  return text === '' ? null : { kind: 'block', text, markAnchor: false }
}

/** Shorten the quoted anchor shown inline on a thread head. */
export function shortQuote(quote: string): string {
  return quote.length > 24 ? `${quote.slice(0, 24)}…` : quote
}

/** The author shown on the summary card (the first pending suggestion). */
export function summaryAuthor(entries: ReadonlyArray<{ readonly suggestion: Suggestion }>): DocumentAuthor {
  return entries[0]?.suggestion.author ?? 'topic'
}

/**
 * Summary copy: an independent suggestion, or a thread with several
 * suggestions, uses the topic's one-line rationale; a single suggestion under a
 * thread still lists the change so the reader sees old and new text.
 */
export function summaryText(entries: ReadonlyArray<{ readonly suggestion: Suggestion }>): string {
  const perThread = new Map<string, number>()
  for (const { suggestion } of entries) {
    if (suggestion.threadId === null) continue
    perThread.set(suggestion.threadId, (perThread.get(suggestion.threadId) ?? 0) + 1)
  }
  const lines = entries.slice(0, 3).map(({ suggestion }) => summaryEntryLine(suggestion, perThread))
  const body = lines.join('；')
  if (body === '') return ''
  return `${body}${/。$/u.test(body) ? '' : '。'}${entries.length > 3 ? ' …' : ''}`
}

/** One summary line: the rationale when it makes sense, otherwise the diff itself. */
function summaryEntryLine(suggestion: Suggestion, perThread: ReadonlyMap<string, number>): string {
  const rationale = suggestion.rationale.trim().replace(/[。；;]+$/u, '')
  const grouped = suggestion.threadId !== null && (perThread.get(suggestion.threadId) ?? 0) > 1
  const useRationale = rationale !== '' && (suggestion.threadId === null || grouped)
  return useRationale ? rationale : summaryLine(suggestion)
}

/** 「原文」改为「新文」 / 删除「原文」. */
function summaryLine(suggestion: Suggestion): string {
  const cut = (text: string): string => {
    const chars = Array.from(text.replace(/\s+/g, ' ').trim())
    return chars.length > 16 ? `${chars.slice(0, 16).join('')}…` : chars.join('')
  }
  return suggestion.replacement === ''
    ? `删除「${cut(suggestion.anchor.quote)}」`
    : `「${cut(suggestion.anchor.quote)}」改为「${cut(suggestion.replacement)}」`
}
