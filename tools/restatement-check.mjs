/**
 * The restatement gate: one rule, one home.
 *
 * Three rules kept reappearing in a second wording: how to choose pre-push
 * evidence, how many times a failing command may be retried, and how secrets
 * and `.env` are handled. The second wording drifts from the owner and, in the
 * orchestration layer, becomes a different number than the root hard rule. The
 * owner keeps the rule; every other current document links it and states only
 * the part that is specific to its job.
 *
 * The checks are deliberately narrow and phrase-based: a co-located pre-push
 * command list, a retry count, and a secret-handling instruction. A pointer
 * such as "follow the root hard rule" does not match. History (plans, notes,
 * postmortems) is exempt because it records what was true then.
 *
 * The module is pure for `npm run check:repo-rules`, the guard test, and the self-test.
 */

import { patternMatches } from './doc-gate-engine.mjs'

/** The current-state trees the rules apply to. */
const CURRENT_STATE = Object.freeze([
  'AGENTS.md',
  'README.md',
  'docs/*.md',
  'docs/subsystems/*.md',
  '.agents/skills/dispatcher-sessions/assets/**',
])

/** One restatement rule: its owner, its readership, and how to recognize a copy. */
export const RESTATEMENT_RULES = Object.freeze([
  {
    id: 'pre-push-selection',
    owner: '.agents/skills/pre-push-checks/SKILL.md',
    scope: CURRENT_STATE,
    why: 'the pre-push evidence procedure is owned by the pre-push-checks skill',
    matcher: prePushListProblems,
  },
  {
    id: 'retry-count',
    owner: 'AGENTS.md',
    scope: CURRENT_STATE,
    why: 'the retry limit is owned by the root AGENTS.md hard rule',
    matcher: retryCountProblems,
  },
  {
    id: 'secret-handling',
    owner: 'AGENTS.md',
    scope: Object.freeze(['.agents/skills/dispatcher-sessions/assets/**']),
    why: 'secret handling is owned by the root AGENTS.md hard rule',
    matcher: secretHandlingProblems,
  },
])

/**
 * Problems for every copied rule statement.
 *
 * @param {Array<{path: string, text: string}>} files Candidate documents.
 * @param {ReadonlyArray<{id: string, owner: string, scope: readonly string[], why: string, matcher: (text: string) => Array<{line: number, detail: string}>}>} [rules] Rules to apply.
 * @returns {string[]} One problem per copied statement.
 */
export function restatementProblems(files, rules = RESTATEMENT_RULES) {
  const problems = []
  for (const file of files) {
    for (const rule of rules) {
      if (file.path === rule.owner || !rule.scope.some((pattern) => patternMatches(pattern, file.path))) continue
      for (const hit of rule.matcher(file.text)) {
        problems.push(`${file.path}:${String(hit.line)}: restates ${rule.id} (${hit.detail}); ${rule.why}`)
      }
    }
  }
  return problems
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
