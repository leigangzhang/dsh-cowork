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
 * The checks are deliberately narrow and phrase-based: a co-located pre-push
 * command list, a retry count, a secret-handling instruction, and the cap,
 * permission, base-sync, and host-budget statements. A pointer such as "follow
 * the root hard rule" or a Markdown link does not match. History (plans, notes,
 * postmortems) is exempt because it records what was true then.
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
  {
    id: 'context-caps',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    exclude: CONTEXT_CAP_EXCLUDE,
    why: 'the context cap pairs and title marker are owned by the dispatcher-sessions skill',
    matcher: contextCapProblems,
  },
  {
    id: 'super-mode',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    exclude: ORCHESTRATION_EXCLUDE,
    why: 'the super-mode definition and its limits are owned by the dispatcher-sessions skill',
    matcher: superModeProblems,
  },
  {
    id: 'baseline-sync',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    exclude: ORCHESTRATION_EXCLUDE,
    why: 'base-advance handling and delta review are owned by the dispatcher-sessions skill',
    matcher: baselineSyncProblems,
  },
  {
    id: 'host-budget',
    owner: DISPATCHER_SKILL,
    scope: ORCHESTRATION_SCOPE,
    exclude: ORCHESTRATION_EXCLUDE,
    why: 'the two-host heavy-session budget is owned by the dispatcher-sessions skill',
    matcher: hostBudgetProblems,
  },
])

/**
 * Problems for every copied rule statement.
 *
 * @param {Array<{path: string, text: string}>} files Candidate documents.
 * @param {ReadonlyArray<{id: string, owner: string, scope: readonly string[], exclude?: readonly string[], why: string, matcher: (text: string) => Array<{line: number, detail: string}>}>} [rules] Rules to apply.
 * @returns {string[]} One problem per copied statement.
 */
export function restatementProblems(files, rules = RESTATEMENT_RULES) {
  const problems = []
  for (const file of files) {
    for (const rule of rules) {
      if (file.path === rule.owner || !rule.scope.some((pattern) => patternMatches(pattern, file.path))) continue
      if (rule.exclude?.some((pattern) => patternMatches(pattern, file.path))) continue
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
 * A context-cap pair stated outside its owning skill.
 *
 * Only slash-separated pairs and comma/k-suffixed numbers match, including
 * the compact `30/40 万` and `45/50 万` forms; the profile protocol keeps its
 * Chinese numbers under a separate consistency check, and event names such as
 * `context-450k` are not a pair.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied cap statements.
 */
function contextCapProblems(text) {
  const hits = []
  const pair = /(?:300k\s*\/\s*400k|450k\s*\/\s*500k|300,?000\s*\/\s*400,?000|450,?000\s*\/\s*500,?000|30(?:\s*万)?\s*\/\s*40\s*万|45(?:\s*万)?\s*\/\s*50\s*万)/iu
  const codeContext = /\b(?:caps?|handoff|hand over|stop|default|execution|marker)\b|【执行】|上限|交接|停止|默认|执行/u
  text.split('\n').forEach((line, index) => {
    const prose = stripLinks(line)
    const matched = pair.exec(prose)
    if (matched === null || !codeContext.test(prose)) return
    const detail = /30|40/.test(matched[0]) ? 'default context cap pair' : 'execution context cap pair'
    hits.push({ line: index + 1, detail })
  })
  return hits
}

/**
 * The super-mode definition or its limits stated outside the owning skill.
 *
 * Requires the preset plus `never` or the rule phrase, so an operational
 * mention of the preset name alone does not match.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied super-mode statements.
 */
function superModeProblems(text) {
  const rules = [
    { pattern: /super mode.{0,80}danger-full-access|danger-full-access.{0,80}super mode/iu, detail: 'super mode definition' },
    { pattern: /danger-full-access.{0,80}\bnever\b|\bnever\b.{0,80}danger-full-access/iu, detail: 'super mode preset pair' },
    { pattern: /超级权限.{0,80}(?:danger-full-access|never)|(?:danger-full-access|never).{0,80}超级权限/u, detail: 'super mode definition' },
    { pattern: /(?:去掉|移除|关闭).{0,8}(?:文件)?沙箱.{0,80}(?:去掉|移除|关闭).{0,8}(?:宿主)?审批/u, detail: 'super mode removes sandbox and approval' },
    { pattern: /removes? (?:the )?file sandbox.{0,80}removes? host approval/iu, detail: 'super mode removes sandbox and approval' },
    { pattern: /super mode.{0,20}never covers.{0,20}merge/iu, detail: 'super mode merge exception' },
    { pattern: /超级权限.{0,20}不得用于合并/u, detail: 'super mode merge exception' },
  ]
  return proseHits(text, rules)
}

/**
 * Baseline-sync handling stated outside the owning skill.
 *
 * A bare phrase such as "base advance" is not enough; the copy must state a
 * re-review, reviewed-path, recheck, merge-main, or delta-review rule. Markdown
 * link targets are stripped before matching, so a link to the owning section
 * stays green.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied baseline-sync statements.
 */
function baselineSyncProblems(text) {
  const rules = [
    { pattern: /\bbase advance\b.{0,80}(?:re-?review|delta[- ]review|reviewed[- ]paths?|overlap|recheck|git merge|merge origin\/main)/iu, detail: 'base advance recheck or delta review' },
    { pattern: /(?:re-?review|delta[- ]review|reviewed[- ]paths?|overlap|recheck|git merge|merge origin\/main).{0,80}\bbase advance\b/iu, detail: 'base advance recheck or delta review' },
    { pattern: /\bgit merge origin\/main\b/u, detail: 'merge the base instead of rebasing' },
    { pattern: /\bmerge current main into\b/iu, detail: 'merge the base instead of rebasing' },
    { pattern: /\bdelta[- ]review\b/iu, detail: 'delta review at the new head' },
    { pattern: /reviewed[- ]paths?.{0,80}(?:overlap|conflict|recheck|delta[- ]review)/iu, detail: 'reviewed-path overlap handling' },
    { pattern: /(?:overlap|conflict).{0,80}reviewed[- ]paths?/iu, detail: 'reviewed-path overlap handling' },
    { pattern: /(?:base|基线)\s*前进.{0,80}(?:重新评审|不重审|增量评审|delta[- ]review)/u, detail: 'base advance recheck or delta review' },
  ]
  return proseHits(text, rules)
}

/**
 * The two-host heavy-session budget stated outside the owning skill.
 *
 * The machine lock alone belongs to heavy-run.md and is not matched here.
 *
 * @param {string} text Document text.
 * @returns {Array<{line: number, detail: string}>} Copied host-budget statements.
 */
function hostBudgetProblems(text) {
  const rules = [
    { pattern: /\btwo heavy execution sessions\b/iu, detail: 'two heavy execution sessions per host' },
    { pattern: /\bheavy execution sessions?\b.{0,80}(?:per host|127\.0\.0\.1:3081|second host|2\.5)/iu, detail: 'two heavy execution sessions per host' },
    { pattern: /127\.0\.0\.1:3081/u, detail: 'second host inspector address' },
    { pattern: /2\.5\s*[–-]\s*3\s*GB/iu, detail: 'main host footprint limit' },
    { pattern: /(?:最多|至多)\s*(?:两|2)\s*个?\s*重执行会话/u, detail: 'two heavy execution sessions per host' },
    { pattern: /重执行会话/u, detail: 'heavy execution session budget' },
  ]
  return proseHits(text, rules)
}

/**
 * Remove Markdown inline links so a link to the owning section, including its
 * label and target anchor, does not read as a copied statement.
 *
 * @param {string} line One document line.
 * @returns {string} The line with inline links removed.
 */
function stripLinks(line) {
  return line.replace(/\[[^\]]*\]\([^)]*\)/gu, '')
}

/**
 * Line matches for prose rules, with Markdown inline links stripped before
 * matching so a plain link stays green.
 *
 * @param {string} text Document text.
 * @param {Array<{pattern: RegExp, detail: string}>} rules Patterns to test.
 * @returns {Array<{line: number, detail: string}>} One hit per matching line and rule.
 */
function proseHits(text, rules) {
  const hits = []
  text.split('\n').forEach((line, index) => {
    const prose = stripLinks(line)
    const rule = rules.find((candidate) => candidate.pattern.test(prose))
    if (rule !== undefined) hits.push({ line: index + 1, detail: rule.detail })
  })
  return hits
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
