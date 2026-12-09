/**
 * Pure three-layer routing core (PLAN-V0.2 §5.3, M9.1).
 *
 * This module replaced the keyword-only router. It owns the decision rules,
 * not the side effects: no I/O, no clock read and no randomness. The caller
 * injects `context.nowMs`, so a decision is reproducible from its inputs alone.
 *
 * The three layers:
 *
 * 1. Locality: only an explicit `topicId` is handled directly, by
 *    {@link decideExplicitRoute}. The focus topic never routes on its own; it
 *    adds one point to a topic that layer 2 has already matched.
 * 2. Structured match: every non-`resolved` topic is scored against the
 *    intent's title/scope/ownedPaths/aliases/digest tokens; each candidate
 *    carries the reasons that produced its score. A new-topic phrase always
 *    creates and never earns the focus bonus, and an intent with no subject
 *    that would otherwise create returns `profile_required` instead.
 * 3. Model fallback (M9.2) only receives the 1–3 candidates that layer 2 could
 *    not separate; this module never calls a model itself.
 *
 * `resolved` topics never enter the automatic candidates. Renaming intent
 * tokens into aliases ({@link applyRouteCorrection}) and the legacy automatic
 * title ({@link routeCreateTitle}) are pure too, so the write path can call
 * them inside the project lock without re-reading anything.
 */
import type { TopicRecordV2 } from '../../store/schema.js'

/** A candidate must reach this score before it can be reused. */
export const ROUTE_THRESHOLD = 4
/** The top candidate must lead the runner-up by this much to be reused. */
export const ROUTE_MARGIN = 1
/** At most this many candidates are handed to the model layer. */
export const ROUTE_MAX_CANDIDATES = 3
/** Automatic titles keep this many Unicode code points. */
export const TOPIC_TITLE_MAX_CHARS = 24
/** A topic keeps at most this many aliases. */
export const ALIAS_MAX_ITEMS = 50
/** One alias longer than this is not a routing token. */
export const ALIAS_MAX_LENGTH = 32

/**
 * Phrases that ask for a new topic. An intent carrying one is created (never
 * reused) and its candidates never earn the focus bonus.
 */
export const ROUTE_NEW_TOPIC_SIGNALS = [
  '新开一个',
  '新开',
  '新建',
  '换个主题',
  '换个模块',
  '另一个主题',
  '另开一个',
  '新主题',
] as const

/**
 * Follow-up words that name no subject. An intent made only of these (plus
 * single CJK characters, punctuation and {@link ROUTE_NEW_TOPIC_SIGNALS})
 * cannot title or profile a topic; see {@link hasRouteSubject}.
 */
const ROUTE_FOLLOW_UP_PHRASES = [
  '这个主题',
  '那个主题',
  '这个任务',
  '下一步',
  '没问题',
  '然后',
  '继续',
  '接着',
  '这个',
  '那个',
  '刚才',
  '上面',
  '好的',
  '好吧',
  '是的',
  '对的',
  '可以',
  '一下',
] as const

/** ASCII words that name no subject; compared against whole lowercase words. */
const ROUTE_FOLLOW_UP_WORDS = [
  'ok',
  'okay',
  'yes',
  'yep',
  'sure',
  'continue',
  'proceed',
  'go',
  'on',
  'keep',
  'going',
  'next',
  'then',
  'and',
  'please',
  'thanks',
] as const

/**
 * What a routing decision asks the caller to do. `profile_required` means the
 * intent names no subject and matched nothing reusable, or the caller did not
 * supply the title and scope a new topic needs: the caller must not create or
 * prompt a topic (R8 proposal §2, `route/profile-required`).
 */
export type RouteAction = 'reuse' | 'create' | 'needs_model' | 'resolved_match' | 'profile_required'

/** One scored topic plus the reasons that produced its score. */
export interface RouteCandidate {
  topicId: string
  title: string
  score: number
  reasons: string[]
}

/** What the caller knows when it routes one intent. */
export interface RouteContext {
  /** Injected clock, in epoch milliseconds; only recency reads it. */
  nowMs: number
  /** Topic the user currently has open, or null (PLAN §5.3 layer 2). */
  focusTopicId: string | null
}

/** The outcome of one routing decision. */
export interface RouteDecision {
  action: RouteAction
  /** Set for `reuse`; the topic to continue. */
  topicId?: string
  /** Set for `resolved_match`; the resolved topic the intent named. */
  resolvedMatch?: { topicId: string; title: string }
  /** Human-readable explanation; always names the layer that decided. */
  reason: string
  /** Scored topics, bounded for `needs_model`; empty when nothing matched. */
  candidates: RouteCandidate[]
}

// Score weights. A path or an alias is a strong signal, a title/scope token is
// medium, and a digest token is weak (the digest is a free-form summary).
const PATH_WEIGHT = 3
const ALIAS_WEIGHT = 3
const TITLE_WEIGHT = 2
const SCOPE_WEIGHT = 2
const DIGEST_WEIGHT = 1
/** The open focus topic earns this when layer 2 already matched it. */
const FOCUS_BONUS = 1
/** A recently touched topic wins ties; this is the only clock-dependent term. */
const RECENCY_BONUS = 0.5
/** How long "recent" lasts, in milliseconds (7 days). */
const RECENCY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
/** A single correction adds at most this many aliases. */
const MAX_NEW_ALIASES_PER_CORRECTION = 8
/** Aliases shorter than this would route far too much. */
const ALIAS_MIN_LENGTH = 2

const ASCII_LOWER_A = 0x61
const ASCII_LOWER_Z = 0x7a
const ASCII_ZERO = 0x30
const ASCII_NINE = 0x39

/** Uppercase input is lowercased first, so only [a-z0-9] needs testing. */
function isAsciiAlnum(code: number): boolean {
  return (code >= ASCII_LOWER_A && code <= ASCII_LOWER_Z) || (code >= ASCII_ZERO && code <= ASCII_NINE)
}

/** BMP ideograph ranges: Ext-A, the common unified block, and compatibility. */
function isCjkIdeograph(code: number): boolean {
  return (
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff)
  )
}

/**
 * Split text into comparable tokens: lowercase ASCII words plus adjacent
 * two-character bigrams for CJK runs (a one-character run stays itself, since
 * it has no neighbour). Duplicates are dropped and first-seen order kept, so
 * the output is deterministic and cheap to assert on.
 */
export function tokenize(text: string): string[] {
  const lowered = text.toLowerCase()
  const tokens: string[] = []
  const seen = new Set<string>()

  const push = (token: string): void => {
    if (token.length === 0 || seen.has(token)) return
    seen.add(token)
    tokens.push(token)
  }

  let ascii = ''
  let cjk = ''
  const flushAscii = (): void => {
    if (ascii.length === 0) return
    push(ascii)
    ascii = ''
  }
  const flushCjk = (): void => {
    if (cjk.length === 0) return
    if (cjk.length === 1) push(cjk)
    else for (let i = 0; i + 1 < cjk.length; i += 1) push(cjk.slice(i, i + 2))
    cjk = ''
  }

  for (let i = 0; i < lowered.length; i += 1) {
    const code = lowered.charCodeAt(i)
    if (isAsciiAlnum(code)) {
      flushCjk()
      ascii += lowered[i]
      continue
    }
    if (isCjkIdeograph(code)) {
      flushAscii()
      cjk += lowered[i]
      continue
    }
    flushAscii()
    flushCjk()
  }
  flushAscii()
  flushCjk()

  return tokens
}

/** Whether the intent explicitly asks for a new topic. */
function hasNewTopicSignal(intent: string): boolean {
  const lowered = intent.toLowerCase()
  return ROUTE_NEW_TOPIC_SIGNALS.some((signal) => lowered.includes(signal))
}

/**
 * Whether the intent names a subject a topic could be titled and profiled by.
 *
 * Remove every {@link ROUTE_NEW_TOPIC_SIGNALS} and {@link ROUTE_FOLLOW_UP_PHRASES}
 * occurrence (longest first), then look for a CJK run of at least two
 * characters or an ASCII word of at least two characters that is not in
 * {@link ROUTE_FOLLOW_UP_WORDS}. A lone CJK character ("吧", "做") is not a
 * subject. "继续", "好的，继续吧", "ok", "go on" and "新开一个" have none;
 * "继续 写部署脚本" and "fix the router" do.
 */
function hasRouteSubject(intent: string): boolean {
  return hasSubjectToken(stripFollowUpWords(intent))
}

/** Remove new-topic signals and subjectless follow-up phrases from an intent. */
function stripFollowUpWords(intent: string): string {
  let rest = intent.toLowerCase()
  const phrases = [...ROUTE_NEW_TOPIC_SIGNALS, ...ROUTE_FOLLOW_UP_PHRASES]
    .sort((left, right) => right.length - left.length)
  for (const phrase of phrases) rest = rest.replaceAll(phrase, ' ')
  return rest
}

/** Whether a stripped intent still contains a two-character subject token. */
function hasSubjectToken(rest: string): boolean {
  const fillers: ReadonlySet<string> = new Set(ROUTE_FOLLOW_UP_WORDS)
  let ascii = ''
  let cjkRun = 0
  for (let i = 0; i <= rest.length; i += 1) {
    const code = i < rest.length ? rest.charCodeAt(i) : -1
    if (code !== -1 && isAsciiAlnum(code)) {
      ascii += rest[i]
      cjkRun = 0
      continue
    }
    if (ascii.length >= 2 && !fillers.has(ascii)) return true
    ascii = ''
    if (code !== -1 && isCjkIdeograph(code)) {
      cjkRun += 1
      if (cjkRun >= 2) return true
      continue
    }
    cjkRun = 0
  }
  return false
}

/** Normalize a path for containment checks; intent text uses either slash. */
function normalizePath(value: string): string {
  return value.toLowerCase().replaceAll('\\', '/').replace(/^\.\//, '')
}

/** The score and reasons one topic earns against one intent. */
function scoreTopic(
  topic: TopicRecordV2,
  intentText: string,
  intentTokens: ReadonlySet<string>,
  nowMs: number,
): RouteCandidate {
  const reasons: string[] = []
  let score = 0

  // Paths are compared as literal substrings: an intent that names a file is
  // a stronger signal than the same words spread across the title.
  for (const path of topic.ownedPaths) {
    const normalized = normalizePath(path)
    if (normalized !== '' && intentText.includes(normalized)) {
      score += PATH_WEIGHT
      reasons.push(`path:${path}`)
    }
  }

  // An alias matches when every token of the alias appears in the intent, so a
  // stored "store" cannot be matched by "restore".
  for (const alias of topic.aliases) {
    const aliasTokens = tokenize(alias)
    if (aliasTokens.length === 0) continue
    if (!aliasTokens.every((token) => intentTokens.has(token))) continue
    score += ALIAS_WEIGHT
    reasons.push(`alias:${alias}`)
  }

  for (const token of tokenize(topic.title)) {
    if (!intentTokens.has(token)) continue
    score += TITLE_WEIGHT
    reasons.push(`title-overlap:${token}`)
  }
  for (const token of tokenize(topic.scope)) {
    if (!intentTokens.has(token)) continue
    score += SCOPE_WEIGHT
    reasons.push(`scope:${token}`)
  }
  for (const token of tokenize(topic.digest)) {
    if (!intentTokens.has(token)) continue
    score += DIGEST_WEIGHT
    reasons.push(`digest:${token}`)
  }

  // The only clock-dependent term: a topic touched within the window wins ties.
  // An unparseable `updatedAt` earns nothing rather than guessing.
  const updatedMs = Date.parse(topic.updatedAt)
  if (!Number.isNaN(updatedMs) && nowMs - updatedMs <= RECENCY_WINDOW_MS) {
    score += RECENCY_BONUS
    reasons.push('recency')
  }

  return { topicId: topic.topicId, title: topic.title, score, reasons }
}

/**
 * Score every non-`resolved` topic and rank it: highest score first, then
 * topicId ascending so equal scores never reorder between calls. Topics with no
 * match reason are omitted — recency and the focus bonus are not signals on
 * their own.
 */
function rankCandidates(
  intent: string,
  topics: readonly TopicRecordV2[],
  nowMs: number,
  focusTopicId: string | null,
): RouteCandidate[] {
  const intentText = normalizePath(intent)
  const intentTokens = new Set(tokenize(intent))
  const scored: RouteCandidate[] = []
  for (const topic of topics) {
    if (topic.status === 'resolved') continue
    const candidate = scoreTopic(topic, intentText, intentTokens, nowMs)
    // Focus is a bonus, never a candidate: it only lifts a topic layer 2 has
    // already matched, so an unrelated intent still finds nothing.
    if (topic.topicId === focusTopicId && candidate.reasons.some((reason) => reason !== 'recency')) {
      candidate.score += FOCUS_BONUS
      candidate.reasons.push('focus')
    }
    if (candidate.reasons.some((reason) => reason !== 'recency' && reason !== 'focus')) scored.push(candidate)
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    if (left.topicId === right.topicId) return 0
    return left.topicId < right.topicId ? -1 : 1
  })
  return scored
}

/** A route decision that continues `topic` without scoring anything. */
function reuseDecision(topic: TopicRecordV2, reason: string): RouteDecision {
  return { action: 'reuse', topicId: topic.topicId, reason, candidates: [] }
}

/**
 * The decision for an intent with no subject that would otherwise create a
 * topic: never a create (the title would be the follow-up words) and never a
 * locality fallback (the removed last-route reuse under another name).
 */
function profileRequired(candidates: RouteCandidate[]): RouteDecision {
  return { action: 'profile_required', reason: 'layer2:profile-required', candidates }
}

/**
 * Route one intent onto an existing or new topic.
 *
 * A new-topic phrase always creates and never earns the focus bonus. Otherwise
 * layer 2 ranks every non-`resolved` topic, with the open focus topic earning
 * one extra point when it is already a candidate. A clear winner is reused, a
 * score below {@link ROUTE_THRESHOLD} creates a new topic, and anything in
 * between asks the model layer with at most {@link ROUTE_MAX_CANDIDATES}
 * candidates. Where the result would create a topic but
 * {@link hasRouteSubject} finds no subject, the decision is
 * `profile_required` instead.
 */
export function decideRoute(
  intent: string,
  topics: readonly TopicRecordV2[],
  context: RouteContext,
): RouteDecision {
  const subject = hasRouteSubject(intent)
  if (hasNewTopicSignal(intent)) {
    // An explicit request for a new topic is never pushed toward the focus.
    const candidates = rankCandidates(intent, topics, context.nowMs, null)
    return subject
      ? { action: 'create', reason: 'layer2:new-topic-signal', candidates }
      : profileRequired(candidates)
  }

  const ranked = rankCandidates(intent, topics, context.nowMs, context.focusTopicId)
  const top = ranked[0]
  if (top === undefined) {
    return subject
      ? { action: 'create', reason: 'layer2:no-candidates', candidates: [] }
      : profileRequired([])
  }
  if (top.score < ROUTE_THRESHOLD) {
    if (!subject) return profileRequired(ranked)
    return {
      action: 'create',
      reason: `layer2:below-threshold(score=${top.score})`,
      candidates: ranked,
    }
  }

  const runnerUp = ranked[1]
  const margin = runnerUp === undefined ? top.score : top.score - runnerUp.score
  if (runnerUp === undefined || margin >= ROUTE_MARGIN) {
    return {
      action: 'reuse',
      topicId: top.topicId,
      reason: `layer2:top-candidate(score=${top.score},margin=${margin})`,
      candidates: ranked,
    }
  }
  return {
    action: 'needs_model',
    reason: `layer2:ambiguous(score=${top.score},margin=${margin})`,
    candidates: ranked.slice(0, ROUTE_MAX_CANDIDATES),
  }
}

/**
 * Handle the explicit `topicId` form of `cowork_route`.
 *
 * `null` means the id names no topic (the caller reports an explicit error).
 * A `resolved` topic is reported as `resolved_match` so the caller creates a
 * new topic instead of messaging a finished one. Anything else is reused; an
 * explicit id bypasses both scoring and the new-topic signals.
 */
export function decideExplicitRoute(
  topicId: string,
  topics: readonly TopicRecordV2[],
): RouteDecision | null {
  const topic = topics.find((entry) => entry.topicId === topicId)
  if (topic === undefined) return null
  if (topic.status === 'resolved') {
    return {
      action: 'resolved_match',
      resolvedMatch: { topicId: topic.topicId, title: topic.title },
      reason: 'explicit:resolved',
      candidates: [],
    }
  }
  return reuseDecision(topic, 'explicit:topic')
}

/**
 * Learn from a misroute: append the intent tokens to the topic's aliases.
 *
 * Only `aliases` changes — the status, timestamps and every other field are
 * copied unchanged. Tokens are deduplicated (against existing aliases too),
 * bounded in length ({@link ALIAS_MAX_LENGTH}), added at most
 * {@link MAX_NEW_ALIASES_PER_CORRECTION} at a time, and the list never grows
 * past {@link ALIAS_MAX_ITEMS}. A correction that adds nothing returns the
 * topic itself.
 */
export function applyRouteCorrection(topic: TopicRecordV2, intent: string): TopicRecordV2 {
  const room = ALIAS_MAX_ITEMS - topic.aliases.length
  if (room <= 0) return topic

  const known = new Set(topic.aliases)
  const additions: string[] = []
  for (const token of tokenize(intent)) {
    if (additions.length >= MAX_NEW_ALIASES_PER_CORRECTION || additions.length >= room) break
    if (token.length < ALIAS_MIN_LENGTH || token.length > ALIAS_MAX_LENGTH) continue
    if (known.has(token)) continue
    known.add(token)
    additions.push(token)
  }
  if (additions.length === 0) return topic
  return { ...topic, aliases: [...topic.aliases, ...additions] }
}

/**
 * The legacy automatic title of a new topic: all whitespace folded to one
 * space, trimmed, and cut to {@link TOPIC_TITLE_MAX_CHARS} Unicode code points
 * so an emoji is never split in half. A cut prefers the last word boundary
 * inside the limit, so a caller that still derives its title from the intent
 * does not store a half word. An empty intent has a fixed fallback.
 */
export function routeCreateTitle(intent: string): string {
  const collapsed = intent.replace(/\s+/gu, ' ').trim()
  if (collapsed === '') return '未命名主题'
  const codePoints = Array.from(collapsed)
  if (codePoints.length <= TOPIC_TITLE_MAX_CHARS) return collapsed
  const clipped = codePoints.slice(0, TOPIC_TITLE_MAX_CHARS).join('')
  const lastSpace = clipped.lastIndexOf(' ')
  if (lastSpace <= 0) return clipped.trim()
  return clipped.slice(0, lastSpace).trim()
}
