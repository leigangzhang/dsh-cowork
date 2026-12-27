/**
 * The restatement gate: one rule, one home.
 *
 * Rules keep reappearing in a second wording: how to choose pre-push
 * evidence, how many times a failing command may be retried, how secrets and
 * `.env` are handled, and the four orchestration rules the dispatcher-sessions
 * skill owns (context caps, super mode, baseline sync, and the host budget).
 * The second wording drifts from the owner and, in the orchestration layer,
 * becomes a different number than the owner. The owner keeps the rule; every
 * other current document links it and states only the part that is specific to
 * its job.
 *
 * The first three checks are phrase-based: a co-located pre-push command list,
 * a retry count, and a secret-handling instruction. The four orchestration
 * rules match concept combinations per sentence: normalized numbers and
 * synonymous wording grouped by concept, with Markdown links, reference links,
 * images, link definitions, and code fences removed first. A pointer such as
 * "follow the root hard rule" or a Markdown link does not match.
 *
 * Boundary: these matchers guarantee only those concept combinations. A
 * restatement that replaces every term is left to review; this check does not
 * claim to catch all copies. History (plans, notes, postmortems) is exempt
 * because it records what was true then.
 *
 * The module is pure for `npm run check:repo-rules`, the guard test, and the self-test.
 */

import { patternMatches } from './doc-gate-engine.mjs'

/** The current-state trees the rules apply to. */
export const CURRENT_STATE = Object.freeze([
  'AGENTS.md',
  'README.md',
  'docs/*.md',
  'docs/subsystems/*.md',
  '.agents/skills/**',
])

/**
 * The legacy rules keep every extension of their original paths, including
 * `assets/**` fixtures such as `.yml` and `.txt`; the extension restriction
 * applies only to the added `.agents/skills/**` remainder and the four new
 * orchestration rules.
 */
const LEGACY_PATHS = Object.freeze([
  'AGENTS.md',
  'README.md',
  'docs/*.md',
  'docs/subsystems/*.md',
  '.agents/skills/dispatcher-sessions/assets/**',
])
const DOCUMENT_FILE = /\.(?:md|ya?ml)$/u

/** The dispatcher-sessions skill owns the four orchestration rule statements. */
const DISPATCHER_SKILL = '.agents/skills/dispatcher-sessions/SKILL.md'

/** The trees the four orchestration rule statements apply to. */
const ORCHESTRATION_SCOPE = Object.freeze([
  'AGENTS.md',
  'README.md',
  'docs/*.md',
  '.agents/skills/**',
])

/** Product subsystem references describe the product hook's separate cap table. */
const ORCHESTRATION_EXCLUDE = Object.freeze(['docs/subsystems/**', 'docs/plan/**'])

/**
 * The AgentTeams profile carries runtime-injected cap numbers and is checked
 * against SKILL.md by orchestration-lint's contextCapProblems consistency
 * check, so only the context-caps restatement rule excludes it; the other
 * orchestration rules still scan the profile file.
 */
const CONTEXT_CAP_EXCLUDE = Object.freeze([
  ...ORCHESTRATION_EXCLUDE,
  '.agents/skills/dispatcher-sessions/assets/profiles/**',
])

/** One restatement rule: its owner, its readership, and how to recognize a copy. */
export const RESTATEMENT_RULES = Object.freeze([
  {
    id: 'pre-push-selection',
    owner: '.agents/skills/pre-push-checks/SKILL.md',
    scope: CURRENT_STATE,
    legacyPaths: LEGACY_PATHS,
    documentOnly: true,
    why: 'the pre-push evidence procedure is owned by the pre-push-checks skill',
    matcher: prePushListProblems,
  },
  {
    id: 'retry-count',
    owner: 'AGENTS.md',
    scope: CURRENT_STATE,
    legacyPaths: LEGACY_PATHS,
    documentOnly: true,
    why: 'the retry limit is owned by the root AGENTS.md hard rule',
    matcher: retryCountProblems,
  },
  {
    id: 'secret-handling',
    owner: 'AGENTS.md',
    scope: Object.freeze(['.agents/skills/dispatcher-sessions/assets/**']),
    legacyPaths: LEGACY_PATHS,
    documentOnly: true,
    why: 'secret handling is owned by the root AGENTS.md hard rule',
    matcher: secretHandlingProblems,
  },
  {
    id: 'context-caps',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    documentOnly: true,
    exclude: CONTEXT_CAP_EXCLUDE,
    why: 'the context cap pairs and title marker are owned by the dispatcher-sessions skill',
    matcher: contextCapProblems,
  },
  {
    id: 'super-mode',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    documentOnly: true,
    exclude: ORCHESTRATION_EXCLUDE,
    why: 'the super-mode definition and its limits are owned by the dispatcher-sessions skill',
    matcher: superModeProblems,
  },
  {
    id: 'baseline-sync',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    documentOnly: true,
    exclude: ORCHESTRATION_EXCLUDE,
    why: 'base-advance handling and delta review are owned by the dispatcher-sessions skill',
    matcher: baselineSyncProblems,
  },
  {
    id: 'host-budget',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    documentOnly: true,
    exclude: ORCHESTRATION_EXCLUDE,
    why: 'the two-host heavy-session budget is owned by the dispatcher-sessions skill',
    matcher: hostBudgetProblems,
  },
])

/**
 * Problems for every copied rule statement.
 *
 * @param {Array<{path: string, text: string}>} files Candidate documents.
 * @param {ReadonlyArray<{id: string, owner: string, scope: readonly string[], exclude?: readonly string[], legacyPaths?: readonly string[], documentOnly?: boolean, why: string, matcher: (text: string) => Array<{line: number, detail: string}>}>} [rules] Rules to apply.
 * @returns {string[]} One problem per copied statement.
 */
export function restatementProblems(files, rules = RESTATEMENT_RULES) {
  const problems = []
  for (const file of files) {
    for (const rule of rules) {
      if (!ruleAppliesToFile(rule, file.path)) continue
      for (const hit of rule.matcher(file.text)) {
        problems.push(`${file.path}:${String(hit.line)}: restates ${rule.id} (${hit.detail}); ${rule.why}`)
      }
    }
  }
  return problems
}

/** Whether one rule scans a file: legacy paths keep all extensions; added paths are documents. */
function ruleAppliesToFile(rule, path) {
  if (path === rule.owner) return false
  if (!rule.scope.some((pattern) => patternMatches(pattern, path))) return false
  if (rule.exclude?.some((pattern) => patternMatches(pattern, path))) return false
  if (rule.legacyPaths?.some((pattern) => patternMatches(pattern, path))) return true
  return rule.documentOnly !== true || DOCUMENT_FILE.test(path)
}

/**
 * A paragraph that copies the pre-push command sequence.
 *
 * The skill names the scope command and the aggregate it selects; a second
 * document that puts both in one block is presenting the checklist again.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied blocks.
 */
function prePushListProblems(text) {
  const hits = []
  for (const block of blocks(text)) {
    if (!/change-scope/u.test(block.text)) continue
    if (!/(?:gates -- pr\b|gates pr\b)/u.test(block.text)) continue
    hits.push({ line: block.line, detail: 'change-scope and the pr aggregate in one block' })
  }
  return hits
}

/**
 * A retry count or an ordinal that fixes how many attempts are allowed.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied statements.
 */
function retryCountProblems(text) {
  const rules = [
    { pattern: /(?:最多|至多|只)\s*(?:重试|再试)\s*(?:一|1|两|2|三|3|[0-9]+)\s*次/u, detail: 'Chinese retry count' },
    { pattern: /(?:重试|再试)\s*(?:一|1|两|2|三|3|[0-9]+)\s*次/u, detail: 'Chinese retry count' },
    { pattern: /\b(?:one|two|three|1|2|3)\s+(?:honest\s+|identical\s+|more\s+){0,2}retr(?:y|ies)\b/iu, detail: 'English retry count' },
    { pattern: /\b(?:third|3rd)\s+(?:attempt|try|run|time)\b/iu, detail: 'attempt ordinal' },
    { pattern: /连续两次相同失败|第二次相同失败/u, detail: 'identical-failure count' },
  ]
  return lineHits(text, rules)
}

/**
 * A secret-handling instruction outside the root hard rule.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied statements.
 */
function secretHandlingProblems(text) {
  const rules = [
    { pattern: /不读取或回显\s*[`'"“]?\.env/u, detail: 'do not read/echo .env' },
    { pattern: /read (?:or|and) echo (?:the )?\.env/iu, detail: 'do not read/echo .env' },
    { pattern: /(?:不得|不要|禁止)(?:写入|记录|回显).{0,12}(?:密钥|令牌|私钥)/u, detail: 'do not write secrets' },
  ]
  return lineHits(text, rules)
}

/**
 * Normalize one cap-like number token to its numeric value.
 *
 * @param {string} raw Number text, optionally comma/underscore grouped.
 * @param {string|undefined} unit `k`, `K`, `万`, or `w`.
 * @returns {number} Numeric token count.
 */
export function capNumberValue(raw, unit) {
  const value = Number(raw.replace(/[,_]/gu, ''))
  if (unit === 'k' || unit === 'K') return value * 1000
  if (unit === '万' || unit === 'w' || unit === 'W') return value * 10_000
  return value
}

/**
 * Cap-like numbers in document order, normalized across `k` and `万` forms.
 * Shared slash pairs take the unit from either side; the `context-450k` event
 * name is excluded because its number follows a hyphen.
 *
 * @param {string} text Document text.
 * @returns {number[]} Normalized token values in source order.
 */
function isCapToken(value, unit) {
  return unit !== undefined || value >= 10_000
}

export function scanCapTokens(text) {
  const tokens = []
  const pattern = /(?<![\w-])(\d[\d,_]*)\s*(k|K|万|w|W)?(?:\s*\/\s*(\d[\d,_]*)\s*(k|K|万|w|W)?)?/gu
  for (const match of text.matchAll(pattern)) {
    const firstUnit = match[2] ?? match[4]
    const first = capNumberValue(match[1], firstUnit)
    if (isCapToken(first, firstUnit)) tokens.push(first)
    if (match[3] === undefined) continue
    const secondUnit = match[4] ?? match[2]
    const second = capNumberValue(match[3], secondUnit)
    if (isCapToken(second, secondUnit)) tokens.push(second)
  }
  return tokens
}

/** Cap-like numbers in context, dropping tokens whose own match is followed by an unrelated unit. */
function contextCapTokens(text) {
  const tokens = []
  const pattern = /(?<![\w-])(\d[\d,_]*)\s*(k|K|万|w|W)?(?:\s*\/\s*(\d[\d,_]*)\s*(k|K|万|w|W)?)?/gu
  for (const match of text.matchAll(pattern)) {
    if (OTHER_UNIT_AFTER_CAP.test(text.slice(match.index))) continue
    const firstUnit = match[2] ?? match[4]
    const first = capNumberValue(match[1], firstUnit)
    if (isCapToken(first, firstUnit)) tokens.push(first)
    if (match[3] === undefined) continue
    const secondUnit = match[4] ?? match[2]
    const second = capNumberValue(match[3], secondUnit)
    if (isCapToken(second, secondUnit)) tokens.push(second)
  }
  return tokens
}

/** Whether one sentence states a default or execution cap pair in domain context. */
function hasContextCapPair(text) {
  if (!CAP_DOMAIN_CONTEXT.test(text)) return false
  const numbers = new Set(contextCapTokens(text))
  return (numbers.has(300_000) && numbers.has(400_000)) || (numbers.has(450_000) && numbers.has(500_000))
}

const CONTEXT_CAP_WORDS = /\bhand(?:s|ed|ing)?\s*(?:over|off)\b|\bhandoff\b|\bstop(?:s|ped|ping)?\b|\bcaps?\b|\bcapped\b|\blimit(?:s|ed)?\b|\bceiling\b|\bdefault\b|\bexecution\b|\bmarker\b|交接|停止|上限|封顶|默认|执行/u
/** Domain context that ties a cap pair to a session or handoff, not batch sizes. */
const CAP_DOMAIN_CONTEXT = /\b(?:tokens?|contexts?|sessions?|conversations?|handoffs?|hand[- ]over|caps?|limits?|thresholds?|ceilings?|(?:default|execution)\s+pairs?)\b|会话|上下文|交接|上限|阈值|token/iu
/** A token followed by an unrelated unit such as rows, items, lines, or bytes. */
const OTHER_UNIT_AFTER_CAP = /(?<![\w-])\d[\d,_]*\s*(?:k|K|万|w|W)?(?:\s*\/\s*\d[\d,_]*\s*(?:k|K|万|w|W)?)?(?:\s*(?:,|and|和|与|、|至|到)\s*\d[\d,_]*\s*(?:k|K|万|w|W)?)?\s*(?:rows?|items?|entries|lines?|bytes?|characters?|records?|cells?|users?|requests?|runs?|times?)\b|(?<![\w-])\d[\d,_]*\s*(?:k|K|万|w|W)?\s*(?:行|条|字节|项|次|个)/iu

/**
 * Remove Markdown links, reference links, images, link definitions, and
 * fenced code blocks while preserving line numbers and paragraph breaks.
 *
 * @param {string} text Document text.
 * @returns {string} Prose with link syntax and code fences removed.
 */
function stripMarkdownNoise(text) {
  const lines = text.split('\n')
  const out = []
  let fenced = false
  let fenceChar = ''
  for (const line of lines) {
    const fence = /^\s*(```+|~~~+)/u.exec(line)
    if (fence !== null) {
      if (!fenced) {
        fenced = true
        fenceChar = fence[1][0]
      } else if (fence[1][0] === fenceChar) {
        fenced = false
      }
      out.push('')
      continue
    }
    if (fenced || /^\s*\[[^\]]+\]:\s*\S+/u.test(line)) {
      out.push('')
      continue
    }
    const cleaned = line
      .replace(/!\[[^\]]*\]\((?:[^()\\]|\\.)*\)/gu, ' ')
      .replace(/!\[[^\]]*\]\[[^\]]*\]/gu, ' ')
      .replace(/\[[^\]]*\]\((?:[^()\\]|\\.)*\)/gu, ' ')
      .replace(/\[[^\]]*\]\[[^\]]*\]/gu, ' ')
    out.push(cleaned)
  }
  return out.join('\n')
}

/**
 * Paragraphs split on blank lines or a new list item, after stripping
 * link syntax and code fences.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, text: string}>} Paragraph segments.
 */
function paragraphs(text) {
  const result = []
  let start = null
  let buffer = []
  const flush = () => {
    if (buffer.length > 0) result.push({ line: start, text: buffer.join('\n') })
    buffer = []
    start = null
  }
  stripMarkdownNoise(text).split('\n').forEach((line, index) => {
    if (line.trim() === '') {
      flush()
      return
    }
    if (/^\s*(?:[-*+]|\d+[.)])\s+/u.test(line) || /^\s*\|/u.test(line)) flush()
    if (buffer.length === 0) start = index + 1
    buffer.push(line)
  })
  flush()
  return result
}

/** Sentences inside one paragraph; a concept group must co-occur in one sentence. */
function sentences(text) {
  return text
    .split(/(?:[。！？]+\s*|[.!?]+(?=\s|$)\s*)/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0)
}

/**
 * Hits for one rule when every concept group matches in the same sentence.
 *
 * @param {string} text Document text.
 * @param {Array<(text: string) => boolean>} groups Concept predicates.
 * @param {string} detail Human-readable concept summary.
 * @returns {Array<{line: number, detail: string}>} Copied statements.
 */
function conceptHits(text, groups, detail) {
  const hits = []
  for (const paragraph of paragraphs(text)) {
    for (const sentence of sentences(paragraph.text)) {
      if (groups.every((group) => group(sentence))) {
        hits.push({ line: paragraph.line, detail })
        break
      }
    }
  }
  return hits
}

/**
 * A context-cap pair stated outside its owning skill.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied cap statements.
 */
function contextCapProblems(text) {
  return conceptHits(text, [
    hasContextCapPair,
    (paragraph) => CONTEXT_CAP_WORDS.test(paragraph),
  ], 'cap pair plus handoff/stop wording')
}

/** Super mode or its preset name. */
const SUPER_MODE_SUBJECT = /(?<![\w-])(?:super[- ]?mode|danger-full-access)(?![\w-])|超级权限/iu
const REMOVAL_PATTERN = /(?:remove[sd]?|removing|disable[sd]?|disabling|drop(?:s|ped)?|skip(?:s|ped)?|turn(?:s|ed)?\s+off|shut(?:s|ting)?\s+off|gone|without|no\s+longer|\bnever\b|\bno\b|取消|去掉|移除(?:了)?|关闭|跳过|免掉|免去|省去|不启用|不弹出?|绕过)/giu
const PROTECTION_PATTERN = /(?:file[- ]?sandbox|file\s+sandbox|sandbox|沙箱|(?:host\s+)?approvals?(?:\s+prompts?)?|审批(?:提示|弹窗)?|询问)/giu
const NEGATION_BEFORE_REMOVAL = /(?:\b(?:do|does|did|will|would|should|can|could|must|may)\s+not\s*|\bnot\s+|n't\s+|\bnever\s+|不要\s*|不能\s*|不得\s*|别\s*|未\s*|不\s*|无需\s*)$/iu

/** Position ranges of every match of a global regex. */
function matchRanges(sentence, pattern) {
  return [...sentence.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length }))
}

/** Whether one removal verb is negated immediately before it. */
function negatedRemoval(sentence, removal) {
  const before = sentence.slice(Math.max(0, removal.start - 20), removal.start)
  return NEGATION_BEFORE_REMOVAL.test(before)
}

/** Whether one removal word is within 40 characters of a protection target. */
function removalNearProtection(removal, targets) {
  return targets.some((target) => {
    if (target.start >= removal.end) return target.start - removal.end <= 40
    if (removal.start >= target.end) return removal.start - target.end <= 40
    return true
  })
}

/** A `never` or `no` that introduces a following removal verb is a negator, not a removal. */
function negatesFollowingRemoval(sentence, removal, removals) {
  if (!/^(?:never|no)$/iu.test(sentence.slice(removal.start, removal.end))) return false
  return removals.some((other) => other.start >= removal.end && other.start - removal.end <= 20)
}

/** Whether one sentence says the sandbox or host approval is removed or skipped. */
function removesProtection(sentence) {
  if (/无需\s*(?:宿主)?审批|不需要\s*(?:宿主)?审批/u.test(sentence)) return true
  const targets = matchRanges(sentence, PROTECTION_PATTERN)
  if (targets.length === 0) return false
  const removals = matchRanges(sentence, REMOVAL_PATTERN)
  return removals.some((removal) =>
    !negatesFollowingRemoval(sentence, removal, removals)
    && !negatedRemoval(sentence, removal)
    && removalNearProtection(removal, targets))
}

/**
 * The super-mode definition or its limits stated outside the owning skill.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied super-mode statements.
 */
function superModeProblems(text) {
  return conceptHits(text, [
    (sentence) => SUPER_MODE_SUBJECT.test(sentence),
    (sentence) => removesProtection(sentence),
  ], 'super mode or preset plus sandbox or approval removal')
}

/** The target branch advancing. */
const BASELINE_BRANCH_MOVED = /\b(?:base|target|main|primary|default)(?:\s+branch)?\s+(?:advance(?:s|d)?|move(?:s|d)?|update(?:s|d)?|change(?:s|d)?)\b|\bplan\s+branch\s+(?:advance(?:s|d)?|move(?:s|d)?|update(?:s|d)?|change(?:s|d)?)\b|\borigin\/main\s+(?:advance(?:s|d)?|move(?:s|d)?|update(?:s|d)?|change(?:s|d)?)\b|(?:base|基线|主分支|目标分支|主干|main|Plan\s*分支|默认分支)\s*(?:前进|更新|移动|变化|变更|推进|有新提交|有新改动|有新变化|有新变更|有新的提交|有更新)/iu
/** Reviewed content, paths, or the diff. */
const BASELINE_REVIEWED_MATERIAL = /\breviewed\b|\balready\s+reviewed\b|\bdiff\b|\boverlap(?:s|ping)?\b|已审|审查过的|审过的|重叠/iu
/** How the review is kept, reused, or reviewed again. */
const BASELINE_REVIEW_DISPOSITION = /re-?review|review\s+again|delta[- ]review|incremental\s+review|keep\s+(?:the\s+)?(?:existing\s+|old\s+|current\s+)?(?:verdict|review|approval|conclusion)|reuse\s+(?:the\s+)?(?:existing\s+|old\s+|current\s+)?(?:verdict|review|approval|conclusion)|remains?\s+valid|still\s+(?:valid|applies)|沿用|复用|保留(?:原|现有|已有)?.{0,4}(?:结论|评审|审查)|重新评审|重审|复审|增量评审|无需重审|审查结论仍适用|结论继续有效/iu

/**
 * Baseline-sync handling stated outside the owning skill.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied baseline-sync statements.
 */
function baselineSyncProblems(text) {
  return conceptHits(text, [
    (paragraph) => BASELINE_BRANCH_MOVED.test(paragraph),
    (paragraph) => BASELINE_REVIEWED_MATERIAL.test(paragraph),
    (paragraph) => BASELINE_REVIEW_DISPOSITION.test(paragraph),
  ], 'target-branch advance plus reviewed material and review disposition')
}

/** Per-host or per-machine scope. */
const HOST_SCOPE = /\b(?:per|each|every|one|a|single)\s+(?:host|machine)\b|每台\s*(?:宿主|机器|主机)|每个宿主|单台(?:宿主|机器)|单机/iu
/** A capacity cap of two. */
const HOST_CAP_WORD = /\b(?:at\s+most|no\s+more\s+than|up\s+to|max(?:imum)?|limit(?:ed)?|cap(?:ped)?)\b|最多|至多|不超过|上限/iu
const HOST_CAP_COUNT = /(?:\btwo\b|\b2\b)|两|二/u
/** Heavy execution sessions. */
const HEAVY_SESSION = /\bheavy\s+(?:execution\s+)?sessions?\b|\bheavy\s+execution\b|\bresource[- ]intensive\s+(?:execution\s+)?sessions?\b|重(?:执行|负载)?会话|重会话|高负载(?:执行)?会话/iu

/**
 * The two-host heavy-session budget stated outside the owning skill.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied host-budget statements.
 */
function hostBudgetProblems(text) {
  return conceptHits(text, [
    (paragraph) => HOST_SCOPE.test(paragraph),
    (paragraph) => HOST_CAP_WORD.test(paragraph) && HOST_CAP_COUNT.test(paragraph),
    (paragraph) => HEAVY_SESSION.test(paragraph),
  ], 'per-host scope plus a quantity cap and heavy sessions')
}

/**
 * Line matches for one set of patterns.
 *
 * @param {string} text Document text.
 * @param {Array<{pattern: RegExp, detail: string}>} rules Patterns to test.
 * @returns {Array<{line: number, detail: string}>} One hit per matching line and rule.
 */
function lineHits(text, rules) {
  const hits = []
  text.split('\n').forEach((line, index) => {
    const rule = rules.find((candidate) => candidate.pattern.test(line))
    if (rule !== undefined) hits.push({ line: index + 1, detail: rule.detail })
  })
  return hits
}

/**
 * Blank-line separated blocks with their starting line.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, text: string}>} Blocks in document order.
 */
function blocks(text) {
  const result = []
  let start = 0
  let buffer = []
  const flush = () => {
    if (buffer.length > 0) result.push({ line: start, text: buffer.join('\n') })
    buffer = []
  }
  for (const [index, line] of text.split('\n').entries()) {
    if (line.trim() === '') {
      flush()
      start = index + 2
      continue
    }
    if (buffer.length === 0) start = index + 1
    buffer.push(line)
  }
  flush()
  return result
}
