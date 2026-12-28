#!/usr/bin/env node
/**
 * `check:plan-check` gate: branch direction and plan snapshot rules for a PR.
 *
 * Managed PRs are those whose base is `plan/*`, whose head is `plan/*`,
 * `task/*`, or `sync/*`, or whose diff touches `.plan/**`. The gate reads
 * snapshots from the base and head git trees, compares only those two commits,
 * and reports each failing rule with the actual values and a next step.
 *
 * Usage:
 *   node tools/plan/check.mjs --base <ref> [--head <ref>] [--root <path>] [--json [path]]
 *
 * Exit codes: 0 pass (with optional warnings), 1 rule failure, 2 usage,
 * environment, or git error.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { decodeSnapshotBytes } from './decode.mjs'
import { evaluateIntegrationHotFiles, evaluateTaskHotFiles, hasHotFileChanges, readHotFileFacts } from './check-hot-files.mjs'
import { evaluateIntegrationRules } from './check-integration.mjs'
import { evaluateNamingEntries } from './check-naming.mjs'
import { checkReferences, extractReferences } from './check-refs.mjs'
import { evaluateSnapshotPrRules, FIRST_SNAPSHOT_WARNING } from './check-snapshot-pr.mjs'
import { evaluateSyncRules } from './check-sync.mjs'
import { localMergeBase, readSyncFacts } from './check-sync-git.mjs'
import { boundedQuote, describeValue, memberPath, PLAN_KEY_PATTERN } from './format.mjs'
import { convertScopePath, scopeMatchesPath } from './scope.mjs'
import { canonicalJson, compareCodePoints, validateSnapshot } from './snapshot.mjs'

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const EXIT_OK = 0
export const EXIT_RULE = 1
export const EXIT_USAGE = 2
export const HEAD_REF_ENV = 'PLAN_CHECK_HEAD_REF'
export const BASE_REF_ENV = 'PLAN_CHECK_BASE_REF'

/** Rule 7 is a warning while this is true; tighten the gate by flipping it once. */
export const ALLOW_MISSING_SNAPSHOT = true
export const MISSING_SNAPSHOT_WARNING = '这个 Plan 还没有快照'
export const SYNC_WARNING = '同步 PR：已跳过 scope、Finish 和批准检查，请评审核对下面的手工改动'
export const STALE_BASE_SNAPSHOT_WARNING = 'main 上已有这个 Plan 的旧快照，差异由评审核对'
export { FIRST_SNAPSHOT_WARNING }

/**
 * High-sensitivity paths that require the target Task to be `sensitivity: high`
 * with `approval.decision: approved`. Entries ending in `/` cover the whole
 * directory; the rest are exact repository paths. `package.json` counts only
 * when its `version` field changes between base and head (unparseable content
 * counts as a hit).
 *
 * Sources: docs/plan/v0.4/PLAN.md:14 and the「高敏感改动」list in
 * docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md.
 */
export const HIGH_SENSITIVITY_PATHS = Object.freeze([
  'tools/',
  'tests/guards/',
  'tests/e2e/',
  '.github/',
  '.githooks/',
  '.agents/skills/',
  'scripts/ci/',
  'scripts/evidence/',
  'scripts/review/',
  'scripts/release/',
  'src/domains/isolation/',
  'docs/plan/v0.2/design/github-flow/',
  'AGENTS.md',
  'docs/testing.md',
  'docs/github-workflow.md',
  'docs/agent-teams.md',
  'docs/heavy-run.md',
  'docs/plan/v0.3/handoff/REDESIGN_HANDOFF.md',
  'src/store/schema.ts',
  'src/store/migration.ts',
  'src/tools/isolation.ts',
  'src/panel/api.ts',
  'src/panel/inbox-api.ts',
  'src/domains/requests/authorization-decision.ts',
  'package.json',
])

const KEY_BODY = PLAN_KEY_PATTERN.source.slice(1, -1)
const PLAN_BRANCH = new RegExp(`^plan\\/(${KEY_BODY})-([A-Za-z0-9][A-Za-z0-9._-]*)$`, 'u')
const TASK_BRANCH = new RegExp(`^task\\/(${KEY_BODY})-([1-9][0-9]*)-([A-Za-z0-9][A-Za-z0-9._-]*)$`, 'u')
const SYNC_BRANCH = new RegExp(`^sync\\/(${KEY_BODY})-([0-9]{8})$`, 'u')
const SNAPSHOT_BRANCH = new RegExp(`^snapshot\\/(${KEY_BODY})-([0-9]{8})(?:-([2-9]|[1-9][0-9]+))?$`, 'u')
const KEY_RULE_TEXT = `Plan KEY 必须匹配 ${PLAN_KEY_PATTERN.source}，不允许连字符（hyphens are not allowed）`
const DIRECTIONS_TEXT = `task/<KEY>-<n>-<slug> → plan/<同一个 KEY>-<slug>；plan/<KEY>-<slug> → main；sync/<KEY>-<YYYYMMDD> → plan/<同一个 KEY>-<slug>；snapshot/<KEY>-<YYYYMMDD>[-<n>] → plan/<同一个 KEY>-<slug>；${KEY_RULE_TEXT}`
const MAX_REPORTED_DIFFS = 10
const MAX_REPORTED_RENAMES = 20
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const LOSSY_UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

/**
 * Parse one branch name with full-match patterns; KEY is case-sensitive.
 *
 * @param {string | null | undefined} branch Branch name.
 * @returns {{kind: string, key: string | null} | null} Parsed branch.
 */
export function parseBranch(branch) {
  if (typeof branch !== 'string') return null
  const task = TASK_BRANCH.exec(branch)
  if (task !== null) return { kind: 'task', key: task[1], number: task[2] }
  const plan = PLAN_BRANCH.exec(branch)
  if (plan !== null) return { kind: 'plan', key: plan[1] }
  const sync = SYNC_BRANCH.exec(branch)
  if (sync !== null) return { kind: 'sync', key: sync[1] }
  const snapshot = SNAPSHOT_BRANCH.exec(branch)
  if (snapshot !== null) return { kind: 'snapshot', key: snapshot[1] }
  return branch === 'main' ? { kind: 'main', key: null } : null
}

function prefixKind(branch) {
  if (typeof branch !== 'string') return 'other'
  for (const kind of ['plan', 'task', 'sync', 'snapshot']) {
    if (branch.startsWith(`${kind}/`)) return kind
  }
  return 'other'
}

function isPlanPrefix(branch) {
  return prefixKind(branch) === 'plan'
}

function isGovernedHead(branch) {
  const kind = prefixKind(branch)
  return kind === 'plan' || kind === 'task' || kind === 'sync' || kind === 'snapshot'
}

/**
 * Whether one PR is governed by the plan rules.
 *
 * @param {{baseBranch?: string, headBranch?: string, changed?: string[]}} input PR facts.
 * @returns {{managed: boolean, reasons: string[]}} Management verdict and matching reasons.
 */
export function isManagedChange({ baseBranch, headBranch, changed = [] } = {}) {
  const reasons = []
  if (isPlanPrefix(baseBranch)) reasons.push('base-is-plan')
  if (isGovernedHead(headBranch)) reasons.push(`head-is-${prefixKind(headBranch)}`)
  if (changed.some((path) => path === '.plan' || path.startsWith('.plan/'))) reasons.push('touches-plan')
  return { managed: reasons.length > 0, reasons }
}

function taskToPlan(head, base) {
  return head?.kind === 'task' && base?.kind === 'plan' && head.key === base.key
}

function planToMain(head, base) {
  return head?.kind === 'plan' && base?.kind === 'main'
}

function syncToPlan(head, base) {
  return head?.kind === 'sync' && base?.kind === 'plan' && head.key === base.key
}

function snapshotToPlan(head, base) {
  return head?.kind === 'snapshot' && base?.kind === 'plan' && head.key === base.key
}

function directionOf(headBranch, baseBranch) {
  const head = parseBranch(headBranch)
  const base = parseBranch(baseBranch)
  if (taskToPlan(head, base)) return { direction: 'task-to-plan', key: head.key }
  if (planToMain(head, base)) return { direction: 'plan-to-main', key: head.key }
  if (syncToPlan(head, base)) return { direction: 'sync-to-plan', key: head.key, warning: `规则 5：${SYNC_WARNING}` }
  if (snapshotToPlan(head, base)) return { direction: 'snapshot-to-plan', key: head.key }
  return { error: directionError(headBranch, baseBranch, head, base) }
}

const KEYED_TARGET_HEAD_KINDS = new Set(['task', 'sync', 'snapshot'])

function directionKeyMismatch(head, base) {
  return base?.kind === 'plan' && KEYED_TARGET_HEAD_KINDS.has(head?.kind) && head.key !== base.key
}

function directionError(headBranch, baseBranch, head, base) {
  const detail = `规则 6：受管 PR 的分支方向不允许：head ${boundedQuote(headBranch)} → base ${boundedQuote(baseBranch)}`
  const mismatch = directionKeyMismatch(head, base)
    ? `（KEY 不一致：${boundedQuote(head.key)} ≠ ${boundedQuote(base.key)}）` : ''
  return `${detail}${mismatch}。下一步：改为 ${DIRECTIONS_TEXT}`
}

function planPathProblem(entries, key) {
  const allowed = `.plan/${key}.lock.json`
  for (const entry of entries) {
    const path = entry.matchPath
    if (path !== '.plan' && !path.startsWith('.plan/')) continue
    if (path !== allowed) return entry.display
  }
  return null
}

function pathEntryFromString(text) {
  return { valid: true, key: `s:${text}`, text, matchPath: text, display: text }
}

export function pathEntryFromBytes(bytes) {
  const hex = bytes.toString('hex')
  let valid = true
  let text
  try {
    text = STRICT_UTF8.decode(bytes)
  } catch {
    valid = false
    text = LOSSY_UTF8.decode(bytes)
  }
  return {
    valid,
    key: hex,
    text,
    matchPath: valid ? text : `\u0000invalid-utf8:${hex}`,
    display: valid ? text : `${text}（无效 UTF-8：0x${hex}）`,
  }
}

function entriesOf(input) {
  return input.changedEntries ?? (input.changed ?? []).map(pathEntryFromString)
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether one changed path is high-sensitivity. `package.json` is special:
 * only a `version` change between base and head counts; parse failures count.
 */
export function isHighSensitivityPath(path, { packageJsonChanged = true } = {}) {
  if (path === 'package.json') return packageJsonChanged
  return HIGH_SENSITIVITY_PATHS.some((entry) => entry.endsWith('/') ? path.startsWith(entry) : path === entry)
}

function parsePackageJsonText(text) {
  try {
    const parsed = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Whether package.json's version changed between two texts; parse failure is a hit. */
export function packageJsonVersionChanged(baseText, headText) {
  const base = parsePackageJsonText(baseText)
  const head = parsePackageJsonText(headText)
  if (base === null || head === null) return true
  return base.version !== head.version
}

function unionKeys(left, right) {
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort(compareCodePoints)
}

function missingValue(object, key) {
  return Object.hasOwn(object, key) ? describeValue(object[key]) : '缺失'
}

function diffObject(base, head, path, skip, diffs) {
  for (const key of unionKeys(base, head)) {
    const childPath = memberPath(path, key)
    if (!Object.hasOwn(base, key) || !Object.hasOwn(head, key)) {
      diffs.push({ path: childPath, base: missingValue(base, key), head: missingValue(head, key) })
      continue
    }
    diffValue(base[key], head[key], childPath, skip, diffs)
  }
}

function diffExtraItems(items, start, side, path, diffs) {
  for (let index = start; index < items.length; index += 1) {
    const present = describeValue(items[index])
    diffs.push({
      path: `${path}[${index}]`,
      base: side === 'base' ? present : '缺失',
      head: side === 'head' ? present : '缺失',
    })
  }
}

function diffArray(base, head, path, skip, diffs) {
  if (base.length !== head.length) {
    diffs.push({ path: `${path}.length`, base: String(base.length), head: String(head.length) })
  }
  const shared = Math.min(base.length, head.length)
  for (let index = 0; index < shared; index += 1) {
    diffValue(base[index], head[index], `${path}[${index}]`, skip, diffs)
  }
  diffExtraItems(base, shared, 'base', path, diffs)
  diffExtraItems(head, shared, 'head', path, diffs)
}

function diffValue(base, head, path, skip, diffs) {
  if (skip.has(path)) return
  if (isPlainObject(base) && isPlainObject(head)) {
    diffObject(base, head, path, skip, diffs)
    return
  }
  if (Array.isArray(base) && Array.isArray(head)) {
    diffArray(base, head, path, skip, diffs)
    return
  }
  if (base !== head) diffs.push({ path, base: describeValue(base), head: describeValue(head) })
}

function targetFinishPaths(base, head, targetKey) {
  const paths = new Set()
  for (const snapshot of [base, head]) {
    if (!isPlainObject(snapshot) || !Array.isArray(snapshot.tasks)) continue
    const index = snapshot.tasks.findIndex((task) => isPlainObject(task) && task.key === targetKey)
    if (index >= 0) paths.add(`$.tasks[${index}].finish`)
  }
  return paths
}

/**
 * Parsed-content differences between two snapshots, ignoring only the target
 * Task's `finish`. Object key order is ignored; Task order is compared.
 */
export function snapshotDifferences(base, head, targetTaskKey) {
  const diffs = []
  diffValue(base, head, '$', targetFinishPaths(base, head, targetTaskKey), diffs)
  return diffs
}

function formatDiffList(diffs) {
  const shown = diffs
    .slice(0, MAX_REPORTED_DIFFS)
    .map((entry) => `${entry.path}（base ${entry.base}，head ${entry.head}）`)
  const rest = diffs.length - shown.length
  return `${shown.join('；')}${rest > 0 ? `；另有 ${String(rest)} 处未列出` : ''}`
}

function formatRule13Message(targetKey, diffs) {
  return `规则 13：快照除目标 Task ${boundedQuote(targetKey)} 的 finish 外与 base 不同（${String(diffs.length)} 处）：${formatDiffList(diffs)}；下一步：还原这些字段，只保留目标 Task 的 finish 变化`
}

function formatRule15Message(targetKey, violations) {
  const shown = violations
    .slice(0, MAX_REPORTED_DIFFS)
    .map((entry) => `${boundedQuote(entry.path)}（${entry.kind === 'outOfScope' ? '在 outOfScope' : '不在 scope'}）`)
  const rest = violations.length - shown.length
  return `规则 15：改动路径不在目标 Task ${boundedQuote(targetKey)} 允许的范围内：${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 个路径未列出` : ''}；下一步：把改动限制在 Task scope 内，或先更新快照的 scope/outOfScope`
}

function rule16MissingItems(record) {
  if (record === undefined) {
    return ['sensitivity=high（实际：base 快照中没有这个 Task）', 'approval.decision=approved（实际：base 快照中没有这个 Task）']
  }
  const missing = []
  if (record.sensitivity !== 'high') {
    missing.push(`sensitivity=high（实际 ${describeValue(record.sensitivity)}）`)
  }
  const decision = record.approval?.decision
  if (decision !== 'approved') {
    missing.push(`approval.decision=approved（实际 ${decision === undefined ? '缺失' : describeValue(decision)}）`)
  }
  return missing
}

function formatRule16Message(targetKey, paths, missing) {
  const shown = paths.slice(0, MAX_REPORTED_DIFFS).map((path) => boundedQuote(path))
  const rest = paths.length - shown.length
  return `规则 16：改动命中高敏感路径：${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 个路径未列出` : ''}；目标 Task ${boundedQuote(targetKey)} 缺少 ${missing.join('、')}；下一步：高敏感改动需要用户批准，并在 Task 上记录 sensitivity: high 与 approval.decision: approved`
}

function baseSnapshotCheck(key, input) {
  const issues = []
  for (const issue of input.baseDecodeIssues ?? []) issues.push(issue)
  if (issues.length > 0) return { ok: false, issues }
  const validation = validateSnapshot(input.baseSnapshot ?? null, {
    expectedKey: key,
    pathExists: input.basePathExists ?? input.pathExists ?? (() => false),
  })
  for (const issue of validation.issues) {
    if (issue.severity === 'error') issues.push(issue)
  }
  return { ok: issues.length === 0, issues }
}

export function matchTargetTask(tasks, key, branch) {
  const list = Array.isArray(tasks) ? tasks : []
  const number = parseBranch(branch)?.number ?? ''
  const candidates = [`${key}${number}`, `${key}-${number}`]
  const matches = list.filter((task) => isPlainObject(task) && candidates.includes(task.key))
  return { candidates, matches }
}

function selectTargetTask(result, key, input) {
  const tasks = Array.isArray(input.headSnapshot?.tasks) ? input.headSnapshot.tasks : []
  const { candidates, matches } = matchTargetTask(tasks, key, input.headBranch)
  if (matches.length === 1) return matches[0]
  if (matches.length === 0) {
    const existing = tasks.map((task) => boundedQuote(task?.key)).join('、') || '无'
    failRule(result, 11, `规则 11：分支 ${boundedQuote(input.headBranch)} 需要 key 为 ${candidates.map((candidate) => boundedQuote(candidate)).join(' 或 ')} 的 Task，但 .plan/${key}.lock.json 里没有（现有 Task：${existing}）；下一步：让分支名与快照里的 Task key 对应，或先在快照里添加这个 Task`)
  } else {
    failRule(result, 11, `规则 11：分支 ${boundedQuote(input.headBranch)} 同时匹配 ${matches.map((task) => boundedQuote(task.key)).join('、')}，必须恰好一个；下一步：只保留一种 Task key 写法（<KEY><n> 或 <KEY>-<n>），让分支只对应一个 Task`)
  }
  return null
}

function applyRule12(result, key, input, baseHas, target) {
  if (!baseHas) {
    result.warnings.push({ rule: 13, code: 'first_snapshot', message: FIRST_SNAPSHOT_WARNING })
    return { valid: false, snapshot: null, target: undefined }
  }
  const checked = baseSnapshotCheck(key, input)
  if (!checked.ok) {
    for (const issue of checked.issues) {
      failRule(result, 12, `规则 12：base 上的快照 .plan/${key}.lock.json 损坏（不是本 PR 的问题）[${issue.code}]（${issue.path}）：${issue.message}；下一步：先修复 base 分支上的快照`)
    }
    return { valid: false, snapshot: null, target: undefined }
  }
  const snapshot = input.baseSnapshot
  const baseTarget = Array.isArray(snapshot.tasks) ? snapshot.tasks.find((task) => task?.key === target.key) : undefined
  return { valid: true, snapshot, target: baseTarget }
}

function applyRule14(result, target, base) {
  const finish = target.finish
  if (finish === null) {
    failRule(result, 14, `规则 14：目标 Task ${boundedQuote(target.key)} 的 finish 为 null；下一步：先标 Finish，再推送这个 Task PR`)
    return
  }
  if (!base.valid || base.target === undefined) return
  const previous = base.target.finish
  if (previous === null || previous === undefined) return
  if (canonicalJson(previous) !== canonicalJson(finish)) return
  failRule(result, 14, `规则 14：目标 Task ${boundedQuote(target.key)} 的 finish 与 base 相同（at=${boundedQuote(finish.at)}，by=${boundedQuote(finish.by)}，headSha=${boundedQuote(finish.headSha)}）；下一步：这个 Task 已经完成，要先 reopen 或新建 Task`)
}

function applyRule15(result, target, key, entries) {
  const scope = target.scope.map(convertScopePath)
  const outOfScope = target.outOfScope.map(convertScopePath)
  const allowedSnapshot = `.plan/${key}.lock.json`
  const violations = []
  for (const entry of entries) {
    if (entry.matchPath === allowedSnapshot) continue
    if (scopeMatchesPath(outOfScope, entry.matchPath)) {
      violations.push({ path: entry.display, kind: 'outOfScope' })
    } else if (!scopeMatchesPath(scope, entry.matchPath)) {
      violations.push({ path: entry.display, kind: 'notInScope' })
    }
  }
  if (violations.length > 0) failRule(result, 15, formatRule15Message(target.key, violations))
}

function applyRule16(result, target, input, base, entries) {
  const packageJsonChanged = input.packageJsonVersionChanged ?? true
  const sensitive = entries
    .filter((entry) => isHighSensitivityPath(entry.matchPath, { packageJsonChanged }))
    .map((entry) => entry.display)
  if (sensitive.length === 0) return
  const record = base.valid ? base.target : target
  const missing = rule16MissingItems(record)
  if (missing.length > 0) failRule(result, 16, formatRule16Message(target.key, sensitive, missing))
}

function failRuleMessages(result, rule, messages) {
  const shown = messages.slice(0, MAX_REPORTED_DIFFS)
  const rest = messages.length - shown.length
  if (rest > 0) shown[shown.length - 1] = `${shown[shown.length - 1]}；另有 ${String(rest)} 条失败未列出`
  for (const message of shown) failRule(result, rule, message)
}

function applyRule17(result, target, input) {
  const refs = []
  target.acceptance.forEach((item, index) => {
    for (const ref of extractReferences(item)) refs.push({ ...ref, acceptanceIndex: index + 1 })
  })
  if (refs.length === 0) {
    result.warnings.push({
      rule: 17,
      code: 'no_references',
      message: `规则 17：目标 Task ${boundedQuote(target.key)} 的 acceptance 没有识别出任何引用，跳过引用检查`,
    })
    return
  }
  const messages = checkReferences(refs, input.refFacts).map((missing) => (
    `规则 17：目标 Task ${boundedQuote(target.key)} 的 acceptance 第 ${missing.ref.acceptanceIndex} 条引用的 ${boundedQuote(missing.ref.text)} 不存在：${missing.reasons.join('；')}；下一步：改掉这个引用，或补上对应的脚本、gate、命令或测试文件`
  ))
  failRuleMessages(result, 17, messages)
}

function applyRule18(result, input) {
  const refs = []
  for (const file of input.skillFiles ?? []) {
    for (const ref of extractReferences(file.text)) refs.push({ ...ref, skillPath: file.path })
  }
  const messages = checkReferences(refs, input.refFacts).map((missing) => (
    `规则 18：skill 文件 ${boundedQuote(missing.ref.skillPath)} 第 ${missing.ref.line} 行的引用 ${boundedQuote(missing.ref.text)} 不存在：${missing.reasons.join('；')}；下一步：修正 skill 里的引用，或补上对应的脚本、gate、命令或测试文件`
  ))
  failRuleMessages(result, 18, messages)
}

function renamePairText(pair) {
  if (pair.oldPath !== undefined) return `${boundedQuote(pair.oldPath)} → ${boundedQuote(pair.newPath)}`
  return `${boundedQuote(pair.oldName)} → ${boundedQuote(pair.newName)}`
}

function formatNamingWarning(renames) {
  const shown = renames.slice(0, MAX_REPORTED_RENAMES).map(renamePairText)
  const rest = renames.length - shown.length
  const list = shown.length === 0
    ? '（没有名称变化）'
    : `：${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 对未列出` : ''}`
  return `规则 20：naming 维度只识别出名称替换，请评审确认确实只是改名${list}`
}

function applyRule20(result, target, input, key) {
  if (target.dimension !== 'naming') return
  const snapshotPath = `.plan/${key}.lock.json`
  const entries = input.namingEntries ?? readNamingEntries(input)
  const checked = evaluateNamingEntries(
    entries.filter((entry) => entry.oldPath !== snapshotPath && entry.newPath !== snapshotPath),
  )
  if (!checked.ok) {
    const messages = checked.problems.map((problem) => (
      `规则 20：${boundedQuote(problem.file)} 第 ${problem.line} 行：${problem.reason}；下一步：naming 维度只允许改名并同步更新引用`
    ))
    failRuleMessages(result, 20, messages)
    return
  }
  result.warnings.push({ rule: 20, code: 'naming_renames', message: formatNamingWarning(checked.renames) })
}

function applyTaskRules(result, input, key) {
  const target = selectTargetTask(result, key, input)
  if (target === null) return result
  result.taskKey = target.key
  const baseHas = input.baseSnapshotExists ?? false
  const base = applyRule12(result, key, input, baseHas, target)
  if (base.valid) {
    const diffs = snapshotDifferences(base.snapshot, input.headSnapshot, target.key)
    if (diffs.length > 0) failRule(result, 13, formatRule13Message(target.key, diffs))
  }
  applyRule14(result, target, base)
  const entries = entriesOf(input)
  applyRule15(result, target, key, entries)
  applyHotFileOutcome(result, evaluateTaskHotFiles({
    snapshot: input.headSnapshot,
    targetTask: target,
    entries,
    key,
    hotFileFacts: input.hotFileFacts,
  }))
  applyRule16(result, target, input, base, entries)
  applyRule17(result, target, input)
  applyRule18(result, input)
  applyRule20(result, target, input, key)
  return result
}

function snapshotIssueRule(issue) {
  return issue.code === 'invalid_value' && /^\$\.tasks\[\d+\]\.dimension$/u.test(issue.path) ? 19 : 9
}

function snapshotErrors(key, headSnapshot, headDecodeIssues, pathExists) {
  const errors = []
  const warnings = []
  if (headDecodeIssues.length > 0) {
    for (const issue of headDecodeIssues) {
      errors.push({ rule: 9, code: issue.code, message: `规则 9：快照 .plan/${key}.lock.json 无法解码 [${issue.code}]（${issue.path}）：${issue.message}` })
    }
    return { errors, warnings }
  }
  const validation = validateSnapshot(headSnapshot, { expectedKey: key, pathExists })
  for (const issue of validation.issues) {
    if (issue.severity === 'error') {
      const rule = snapshotIssueRule(issue)
      errors.push({ rule, code: issue.code, message: `规则 ${String(rule)}：快照 .plan/${key}.lock.json 校验失败 [${issue.code}]（${issue.path}）：${issue.message}` })
    } else {
      warnings.push({ rule: 9, code: issue.code, message: `规则 9 快照警告 [${issue.code}]（${issue.path}）：${issue.message}` })
    }
  }
  return { errors, warnings }
}

function emptyResult() {
  return {
    ok: true,
    exitCode: EXIT_OK,
    managed: false,
    key: null,
    taskKey: null,
    direction: null,
    warnings: [],
    errors: [],
    notes: [],
    missingEnv: [],
  }
}

function failRule(result, rule, message, code = undefined) {
  result.ok = false
  result.exitCode = EXIT_RULE
  result.errors.push(code === undefined ? { rule, message } : { rule, code, message })
  return result
}

function missingEnvNames(headBranch, baseBranch) {
  const missing = []
  if (typeof headBranch !== 'string' || headBranch === '') missing.push(HEAD_REF_ENV)
  if (typeof baseBranch !== 'string' || baseBranch === '') missing.push(BASE_REF_ENV)
  return missing
}

function ruleTwoFailure(result, missing) {
  result.ok = false
  result.exitCode = EXIT_USAGE
  result.managed = null
  result.missingEnv = missing
  result.errors.push({
    rule: 2,
    message: `规则 2：受管 PR 缺少分支名环境变量 ${missing.join('、')}；下一步：在 CI static 步骤用 env 传入 head/base 分支名，或本地同时设置 ${HEAD_REF_ENV} 与 ${BASE_REF_ENV}`,
  })
  return result
}

function formatRule21Message(entries) {
  const shown = entries.slice(0, MAX_REPORTED_DIFFS).map((entry) => boundedQuote(entry.display))
  const rest = entries.length - shown.length
  return `规则 21：受管 PR 的改动路径不是合法 UTF-8：${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 个路径未列出` : ''}；下一步：把文件名改成合法的 UTF-8 名称`
}

function evaluateManagedRules(result, input) {
  const direction = directionOf(input.headBranch, input.baseBranch)
  if (direction.error !== undefined) return failRule(result, 6, direction.error)
  result.key = direction.key
  result.direction = direction.direction
  if (direction.warning !== undefined) result.warnings.push({ rule: 5, message: direction.warning })
  const entries = entriesOf(input)
  if (direction.direction !== 'sync-to-plan') {
    const badPath = planPathProblem(entries, direction.key)
    if (badPath !== null) {
      failRule(result, 10, `规则 10：改动涉及不允许的 .plan 文件 ${boundedQuote(badPath)}；下一步：只允许改动 .plan/${direction.key}.lock.json`)
    }
  }
  const invalid = entries.filter((entry) => !entry.valid)
  if (invalid.length > 0) failRule(result, 21, formatRule21Message(invalid))
  return result
}

function evaluateBranchRules(input) {
  const result = emptyResult()
  if (!input.prContext) {
    result.notes.push(input.eventName === undefined || input.eventName === null
      ? '没有 PR 上下文，不受管'
      : `没有 PR 上下文（事件 ${input.eventName}），不受管`)
    return result
  }
  const missing = missingEnvNames(input.headBranch, input.baseBranch)
  if (missing.length > 0) return ruleTwoFailure(result, missing)
  const management = isManagedChange(input)
  result.managed = management.managed
  if (!management.managed) {
    result.notes.push('不受管，直接通过')
    return result
  }
  return evaluateManagedRules(result, input)
}

function snapshotPresence(input) {
  return {
    baseHas: input.baseSnapshotExists ?? false,
    headHas: input.headSnapshotExists ?? false,
  }
}

function applySnapshotPresenceRules(result, input, key, { baseHas, headHas }) {
  if (!baseHas && !headHas) {
    missingSnapshotOutcome(result, input, key)
    return
  }
  if (baseHas && !headHas) {
    failRule(result, 8, `规则 8：base 有 .plan/${key}.lock.json 但 head 没有；不能删除快照，下一步：恢复该文件`)
  }
}

function applySnapshotRules(result, input, key) {
  const presence = snapshotPresence(input)
  applySnapshotPresenceRules(result, input, key, presence)
  if (presence.headHas && validateHeadSnapshot(result, input, key)) applyHeadRules(result, input, key)
  if (result.direction === 'sync-to-plan') applySyncOutcome(result, input, key)
  if (result.direction === 'snapshot-to-plan') applySnapshotPrOutcome(result, input, key)
  return result
}

function applyHeadRules(result, input, key) {
  if (result.direction === 'task-to-plan') applyTaskRules(result, input, key)
  else if (result.direction === 'plan-to-main') applyIntegrationOutcome(result, input, key)
}

function missingSnapshotOutcome(result, input, key) {
  if (input.allowMissingSnapshot ?? ALLOW_MISSING_SNAPSHOT) {
    result.warnings.push({ rule: 7, code: 'missing_snapshot', message: MISSING_SNAPSHOT_WARNING })
    return result
  }
  return failRule(result, 7, `规则 7：找不到 .plan/${key}.lock.json；下一步：补充这个 Plan 的快照`)
}

function validateHeadSnapshot(result, input, key) {
  const checked = snapshotErrors(key, input.headSnapshot ?? null, input.headDecodeIssues ?? [], input.pathExists ?? (() => false))
  result.warnings.push(...checked.warnings)
  result.errors.push(...checked.errors)
  if (checked.errors.length > 0) {
    result.ok = false
    result.exitCode = EXIT_RULE
    return false
  }
  return true
}

function applyHotFileOutcome(result, outcome) {
  for (const error of outcome.errors) failRule(result, error.rule, error.message, error.code)
  result.warnings.push(...outcome.warnings)
}

function applyIntegrationOutcome(result, input, key) {
  if (input.baseSnapshotExists ?? false) {
    result.warnings.push({ rule: 13, code: 'stale_base_snapshot', message: STALE_BASE_SNAPSHOT_WARNING })
  }
  const entries = entriesOf(input)
  const outcome = evaluateIntegrationRules({
    snapshot: input.headSnapshot,
    entries,
    key,
    packageJsonChanged: input.packageJsonVersionChanged ?? true,
    refFacts: input.refFacts,
  }, {
    isHighSensitivityPath,
    missingHighSensitivity: rule16MissingItems,
  })
  for (const error of outcome.errors) failRule(result, error.rule, error.message, error.code)
  result.warnings.push(...outcome.warnings)
  applyHotFileOutcome(result, evaluateIntegrationHotFiles({
    snapshot: input.headSnapshot,
    entries,
    key,
    hotFileFacts: input.hotFileFacts,
  }))
  applyRule18(result, input)
}

function applySnapshotPrOutcome(result, input, key) {
  const outcome = evaluateSnapshotPrRules({
    baseSnapshotExists: input.baseSnapshotExists ?? false,
    baseSnapshot: input.baseSnapshot,
    baseDecodeIssues: input.baseDecodeIssues ?? [],
    basePathExists: input.basePathExists,
    headSnapshot: input.headSnapshot,
    diffEntries: input.snapshotDiffEntries ?? [],
  }, key)
  for (const error of outcome.errors) failRule(result, error.rule, error.message, error.code)
  result.warnings.push(...outcome.warnings)
}

function applySyncOutcome(result, input, key) {
  const outcome = evaluateSyncRules(input.syncFacts, key)
  if (outcome.usage) {
    result.ok = false
    result.exitCode = EXIT_USAGE
    result.errors.push(...outcome.errors)
    return
  }
  for (const error of outcome.errors) failRule(result, error.rule, error.message, error.code)
  result.warnings.push(...outcome.warnings)
}

/**
 * Evaluate the plan-check rules purely over the PR facts.
 *
 * @param {object} [input] PR context and snapshot facts.
 * @returns {object} Structured verdict with warnings, errors, and an exit code.
 */
export function evaluatePlanCheck(input = {}) {
  const result = evaluateBranchRules(input)
  if (!result.ok || result.managed !== true || result.key === null) return result
  return applySnapshotRules(result, input, result.key)
}

const GIT_LOCATION_ENV = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX',
]

export function cleanedGitEnv(env) {
  const sanitized = { ...env }
  for (const key of GIT_LOCATION_ENV) delete sanitized[key]
  return sanitized
}

function git(root, args, { buffer = false, env = undefined } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(env === undefined ? {} : { env }),
  })
  if (result.error !== undefined) throw new Error(`git ${args.join(' ')}: ${result.error.message}`)
  if (result.status !== 0) {
    const raw = buffer ? Buffer.from(result.stderr ?? '').toString('utf8') : result.stderr
    throw new Error(`git ${args.join(' ')}: ${String(raw).trim()}`)
  }
  return result.stdout
}

function splitNul(buffer) {
  const tokens = []
  let start = 0
  for (let index = 0; index < buffer.length; index += 1) {
    if (buffer[index] !== 0) continue
    tokens.push(buffer.subarray(start, index))
    start = index + 1
  }
  if (start < buffer.length) tokens.push(buffer.subarray(start))
  return tokens
}

function changedPathEntries(root, baseSha, headSha) {
  const raw = git(root, [
    'diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', baseSha, headSha,
  ], { buffer: true })
  const entries = []
  const seen = new Set()
  for (const bytes of splitNul(raw)) {
    if (bytes.length === 0) continue
    const entry = pathEntryFromBytes(bytes)
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    entries.push(entry)
  }
  return entries
}

function treeHas(root, commit, path) {
  return String(git(root, ['ls-tree', '-z', commit, '--', path])) !== ''
}

function lsTreeEntry(root, commit, path) {
  const raw = String(git(root, ['ls-tree', '-z', commit, '--', path]))
  const record = raw.split('\0').find((item) => item !== '')
  if (record === undefined) return null
  const tab = record.indexOf('\t')
  if (tab === -1) return null
  const [mode, type, oid] = record.slice(0, tab).split(' ')
  const entryPath = record.slice(tab + 1)
  return entryPath === path ? { mode, type, oid } : null
}

function parseBatchOutput(out, count) {
  const results = []
  let offset = 0
  for (let index = 0; index < count; index += 1) {
    const newline = out.indexOf(0x0a, offset)
    if (newline === -1) throw new Error('git cat-file --batch: truncated output')
    const header = out.subarray(offset, newline).toString('utf8')
    offset = newline + 1
    const fields = header.split(' ')
    if (fields.length < 3) {
      results.push(null)
      continue
    }
    const size = Number(fields[2])
    if (!Number.isFinite(size)) {
      results.push(null)
      continue
    }
    const bytes = Buffer.from(out.subarray(offset, offset + size))
    offset += size
    if (out[offset] === 0x0a) offset += 1
    results.push({ type: fields[1], bytes })
  }
  return results
}

function catFileBatch(root, requests, env = undefined) {
  if (requests.length === 0) return []
  const result = spawnSync('git', ['-C', root, 'cat-file', '--batch'], {
    input: Buffer.from(`${requests.join('\n')}\n`),
    encoding: 'buffer',
    maxBuffer: 64 * 1024 * 1024,
    ...(env === undefined ? {} : { env }),
  })
  if (result.error !== undefined) throw new Error(`git cat-file --batch: ${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`git cat-file --batch: ${Buffer.from(result.stderr ?? '').toString('utf8').trim()}`)
  }
  return parseBatchOutput(Buffer.from(result.stdout ?? []), requests.length)
}

function readBlobsByOid(root, oids, env = undefined) {
  const blobs = new Map()
  if (oids.length === 0) return blobs
  const results = catFileBatch(root, oids, env)
  oids.forEach((oid, index) => {
    const result = results[index]
    if (result === null || result.type !== 'blob') throw new Error(`git cat-file --batch: missing blob ${oid}`)
    blobs.set(oid, result.bytes)
  })
  return blobs
}

function listSkillBlobs(root, commit, env = undefined) {
  const raw = git(root, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', '.agents/skills'], { buffer: true, env })
  const entries = []
  for (const record of splitNul(raw)) {
    if (record.length === 0) continue
    const tab = record.indexOf(0x09)
    if (tab === -1) continue
    const meta = record.subarray(0, tab).toString('utf8').split(' ')
    const path = LOSSY_UTF8.decode(record.subarray(tab + 1))
    if (meta[1] === 'blob' && path.endsWith('.md')) entries.push({ oid: meta[2], path })
  }
  return entries
}

function loadHeadReferenceSources(root, commit, env = undefined) {
  const skills = listSkillBlobs(root, commit, env)
  const results = catFileBatch(root, [`${commit}:package.json`, ...skills.map((skill) => skill.oid)], env)
  let scripts = []
  const packageBlob = results[0]
  if (packageBlob !== null && packageBlob.type === 'blob') {
    const parsed = parsePackageJsonText(packageBlob.bytes.toString('utf8'))
    if (isPlainObject(parsed) && isPlainObject(parsed.scripts)) scripts = Object.keys(parsed.scripts)
  }
  const skillFiles = []
  skills.forEach((skill, index) => {
    const blob = results[index + 1]
    if (blob !== null && blob.type === 'blob') skillFiles.push({ path: skill.path, text: blob.bytes.toString('utf8') })
  })
  return { scripts, skillFiles }
}

function headPathExistsSet(root, commit, paths, env = undefined) {
  const existing = new Set()
  const list = [...paths]
  if (list.length === 0) return existing
  const input = `${list.map((path) => `${commit}:${path}`).join('\n')}\n`
  const result = spawnSync('git', ['-C', root, 'cat-file', '--batch-check'], {
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(env === undefined ? {} : { env }),
  })
  if (result.error !== undefined) throw new Error(`git cat-file --batch-check: ${result.error.message}`)
  if (result.status !== 0) throw new Error(`git cat-file --batch-check: ${String(result.stderr).trim()}`)
  const lines = result.stdout.split('\n')
  list.forEach((path, index) => {
    const fields = (lines[index] ?? '').split(' ')
    if (fields[1] === 'blob') existing.add(path)
  })
  return existing
}

function collectReferenceTestPaths(skillFiles, snapshot) {
  const paths = new Set()
  const add = (text) => {
    for (const ref of extractReferences(text)) if (ref.kind === 'test-path') paths.add(ref.path)
  }
  for (const file of skillFiles) add(file.text)
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  for (const task of tasks) {
    const acceptance = Array.isArray(task?.acceptance) ? task.acceptance : []
    for (const item of acceptance) if (typeof item === 'string') add(item)
  }
  return paths
}

export function attachReferenceFacts(root, commit, input, env = undefined) {
  const sources = loadHeadReferenceSources(root, commit, env)
  const paths = collectReferenceTestPaths(sources.skillFiles, input.headSnapshot)
  input.skillFiles = sources.skillFiles
  input.refFacts = {
    scripts: new Set(sources.scripts),
    existingPaths: headPathExistsSet(root, commit, paths, env),
  }
}

function decodePathLossy(bytes) {
  return LOSSY_UTF8.decode(bytes)
}

function parseRawDiffZ(raw) {
  const tokens = splitNul(raw)
  const entries = []
  let index = 0
  while (index < tokens.length) {
    const header = tokens[index].toString('utf8')
    index += 1
    if (header === '') continue
    if (!header.startsWith(':')) throw new Error('unexpected git diff-tree raw output')
    const [oldMode, newMode, oldOid, newOid, status] = header.slice(1).split(' ')
    const first = decodePathLossy(tokens[index] ?? Buffer.alloc(0))
    index += 1
    let oldPath = first
    let newPath = first
    if (status !== undefined && (status.startsWith('R') || status.startsWith('C'))) {
      newPath = decodePathLossy(tokens[index] ?? Buffer.alloc(0))
      index += 1
    }
    entries.push({ oldMode, newMode, oldOid, newOid, status, oldPath, newPath })
  }
  return entries
}

function needsNamingBlobs(entry) {
  const status = typeof entry.status === 'string' ? entry.status : ''
  if (status !== 'M' && !status.startsWith('R')) return false
  if (entry.oldMode !== entry.newMode) return false
  if (entry.oldMode === '160000' || entry.newMode === '160000') return false
  return entry.oldOid !== entry.newOid
}

function namingEntryWithBytes(entry, blobs) {
  if (entry.oldOid === entry.newOid) {
    const same = Buffer.alloc(0)
    return { ...entry, oldBytes: same, newBytes: same }
  }
  return { ...entry, oldBytes: blobs.get(entry.oldOid), newBytes: blobs.get(entry.newOid) }
}

// Git's default rename similarity is 50%: tiny files or heavily rewritten ones
// become delete+add entries and rule 20 fails. Splitting a pure rename and its
// reference edits into two commits does not change that classification; split
// them into two PRs or mark the task `structure` instead.
function readNamingEntries(input) {
  const context = input.gitContext
  if (context === undefined) return []
  const env = context.env === undefined ? undefined : cleanedGitEnv(context.env)
  const raw = git(context.root, [
    'diff-tree', '-r', '-z', '--raw', '--no-abbrev', '-M', '-l0', '--ignore-submodules=none',
    context.baseSha, context.headSha,
  ], { buffer: true, env })
  const entries = parseRawDiffZ(raw)
  const needed = new Set()
  for (const entry of entries) {
    if (!needsNamingBlobs(entry)) continue
    needed.add(entry.oldOid)
    needed.add(entry.newOid)
  }
  const blobs = readBlobsByOid(context.root, [...needed], env)
  return entries.map((entry) => namingEntryWithBytes(entry, blobs))
}

function treePathExists(root, commit) {
  const cache = new Map()
  return (path) => {
    if (!cache.has(path)) {
      const result = spawnSync('git', ['-C', root, 'cat-file', '-e', `${commit}:${path}`], { stdio: 'ignore' })
      cache.set(path, result.status === 0)
    }
    return cache.get(path)
  }
}

function detectPrContext(env) {
  const eventName = typeof env.GITHUB_EVENT_NAME === 'string' && env.GITHUB_EVENT_NAME !== '' ? env.GITHUB_EVENT_NAME : null
  if (eventName !== null) return { prContext: eventName === 'pull_request', eventName }
  const hasHead = typeof env[HEAD_REF_ENV] === 'string' && env[HEAD_REF_ENV] !== ''
  const hasBase = typeof env[BASE_REF_ENV] === 'string' && env[BASE_REF_ENV] !== ''
  return { prContext: hasHead || hasBase, eventName: null }
}

function normalizeJsonArgs(argv) {
  const output = []
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('-')) {
        output.push('--json-file', next)
        index += 1
      } else {
        output.push('--json')
      }
    } else if (arg.startsWith('--json=')) {
      const value = arg.slice('--json='.length)
      if (value === '') throw new Error('--json needs a path or no value')
      output.push('--json-file', value)
    } else {
      output.push(arg)
    }
  }
  return output
}

function parseCliArgs(argv) {
  const { values } = parseArgs({
    args: normalizeJsonArgs(argv),
    options: {
      base: { type: 'string' },
      head: { type: 'string', default: 'HEAD' },
      root: { type: 'string', default: DEFAULT_ROOT },
      json: { type: 'boolean', default: false },
      'json-file': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.json && values['json-file'] !== undefined) throw new Error('give --json either no value or one path')
  return { ...values, root: resolve(values.root) }
}

function printHuman(result, stdout, stderr) {
  for (const note of result.notes) stdout.write(`plan-check: ${note}\n`)
  for (const warning of result.warnings) stdout.write(`WARN ${warning.message}\n`)
  for (const error of result.errors) stderr.write(`FAIL ${error.message}\n`)
  if (result.ok) stdout.write('PASS plan-check\n')
  else stderr.write(`FAIL plan-check: ${String(result.errors.length)} error(s)\n`)
}

function attachHeadSnapshot(root, key, commit, input) {
  const snapshotPath = `.plan/${key}.lock.json`
  const bytes = git(root, ['show', `${commit}:${snapshotPath}`], { buffer: true })
  const decoded = decodeSnapshotBytes(bytes)
  if (decoded.ok) input.headSnapshot = decoded.value
  else input.headDecodeIssues = [decoded.issue]
  input.pathExists = treePathExists(root, commit)
}

function baseSnapshotReadIssue(code, message) {
  return { severity: 'error', code, path: '$', message }
}

function baseSnapshotEntryProblem(entry) {
  if (entry === null) return '未找到普通文件条目'
  if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755')) return `${entry.mode} ${entry.type}`
  return null
}

function readBaseSnapshotBytes(root, commit, snapshotPath) {
  try {
    const results = catFileBatch(root, [`${commit}:${snapshotPath}`])
    const blob = results[0]
    if (blob === null || blob.type !== 'blob') {
      return { issue: baseSnapshotReadIssue('missing_object', 'base 快照对象缺失或不是普通文件') }
    }
    return { bytes: blob.bytes }
  } catch (error) {
    return { issue: baseSnapshotReadIssue('unreadable_snapshot', error instanceof Error ? error.message : String(error)) }
  }
}

function attachBaseSnapshot(root, key, commit, input) {
  const snapshotPath = `.plan/${key}.lock.json`
  input.basePathExists = treePathExists(root, commit)
  const problem = baseSnapshotEntryProblem(lsTreeEntry(root, commit, snapshotPath))
  if (problem !== null) {
    input.baseDecodeIssues = [baseSnapshotReadIssue('invalid_file', `base 快照不是普通文件（${problem}）`)]
    return
  }
  const read = readBaseSnapshotBytes(root, commit, snapshotPath)
  if (read.issue !== undefined) {
    input.baseDecodeIssues = [read.issue]
    return
  }
  const decoded = decodeSnapshotBytes(read.bytes)
  if (decoded.ok) input.baseSnapshot = decoded.value
  else input.baseDecodeIssues = [decoded.issue]
}

function attachSnapshots(root, key, baseSha, headSha, input, direction) {
  const snapshotPath = `.plan/${key}.lock.json`
  input.baseSnapshotExists = treeHas(root, baseSha, snapshotPath)
  input.headSnapshotExists = treeHas(root, headSha, snapshotPath)
  if (input.headSnapshotExists) attachHeadSnapshot(root, key, headSha, input)
  if ((direction === 'task-to-plan' || direction === 'snapshot-to-plan') && input.baseSnapshotExists) {
    attachBaseSnapshot(root, key, baseSha, input)
  }
}

function packageJsonChangeFromTrees(root, baseSha, headSha) {
  try {
    const baseText = String(git(root, ['show', `${baseSha}:package.json`]))
    const headText = String(git(root, ['show', `${headSha}:package.json`]))
    return packageJsonVersionChanged(baseText, headText)
  } catch {
    return true
  }
}

function commitSha(root, ref) {
  return String(git(root, ['rev-parse', '--verify', `${ref}^{commit}`])).trim()
}

function changedEntriesBetween(root, baseSha, headSha) {
  return baseSha === headSha ? [] : changedPathEntries(root, baseSha, headSha)
}

function isLocalPrContext(context) {
  return context.eventName === null && context.prContext
}

function buildCheckInput(context, env, allowMissingSnapshot, changedEntries) {
  const { prContext, eventName } = context
  return {
    prContext,
    eventName,
    localPr: isLocalPrContext(context),
    headBranch: env[HEAD_REF_ENV],
    baseBranch: env[BASE_REF_ENV],
    changed: changedEntries.map((entry) => entry.display),
    changedEntries,
    allowMissingSnapshot,
  }
}

const INTEGRATION_DIRECTIONS = new Set(['task-to-plan', 'plan-to-main'])

function isIntegrationDirection(direction) {
  return INTEGRATION_DIRECTIONS.has(direction)
}

function packageJsonTouched(changedEntries) {
  return changedEntries.some((entry) => entry.valid && entry.text === 'package.json')
}

function attachIntegrationFacts(root, input, result, { baseSha, headSha, changedEntries }) {
  if (!isIntegrationDirection(result.direction)) return
  if (packageJsonTouched(changedEntries)) {
    input.packageJsonVersionChanged = packageJsonChangeFromTrees(root, baseSha, headSha)
  }
  if (input.headSnapshotExists) attachReferenceFacts(root, headSha, input)
}

function attachSnapshotDiffEntries(root, input, facts) {
  const raw = git(root, [
    'diff-tree', '-r', '-z', '--raw', '--no-abbrev', '-M', '-l0', '--ignore-submodules=none',
    facts.baseSha, facts.headSha,
  ], { buffer: true })
  input.snapshotDiffEntries = parseRawDiffZ(raw)
}

function attachDirectionFacts(root, input, result, facts) {
  if (result.direction === 'snapshot-to-plan') {
    attachSnapshotDiffEntries(root, input, facts)
    return
  }
  if (result.direction === 'sync-to-plan') {
    input.syncFacts = readSyncFacts({
      root,
      key: result.key,
      baseSha: facts.baseSha,
      headSha: facts.headSha,
      local: input.localPr,
    })
    return
  }
  if (hasHotFileChanges(facts.changedEntries, result.key)) {
    input.hotFileFacts = readHotFileFacts({
      root,
      key: result.key,
      maxBuffer: facts.hotFileMaxBuffer,
    })
  }
  attachIntegrationFacts(root, input, result, facts)
}

function shouldStopAfterBranchRules(result) {
  return !result.ok || result.managed !== true || result.key === null
}

/**
 * Read git facts and evaluate the check for one repository and branch pair.
 *
 * @param {{root: string, base: string, head?: string, env?: object, allowMissingSnapshot?: boolean, hotFileMaxBuffer?: number}} options Check inputs.
 * @returns {{baseSha: string, headSha: string, changed: string[], result: object}} Git facts and verdict.
 */
export function checkRepository({
  root,
  base,
  head = 'HEAD',
  env = process.env,
  allowMissingSnapshot = ALLOW_MISSING_SNAPSHOT,
  hotFileMaxBuffer,
}) {
  const rootPath = resolve(root)
  const context = detectPrContext(env)
  const baseRefSha = commitSha(rootPath, base)
  const headSha = commitSha(rootPath, head)
  const baseSha = isLocalPrContext(context) ? localMergeBase(rootPath, baseRefSha, headSha) : baseRefSha
  const changedEntries = changedEntriesBetween(rootPath, baseSha, headSha)
  const input = buildCheckInput(context, env, allowMissingSnapshot, changedEntries)
  const result = evaluateBranchRules(input)
  if (shouldStopAfterBranchRules(result)) return { baseSha, headSha, changed: input.changed, result }
  attachSnapshots(rootPath, result.key, baseSha, headSha, input, result.direction)
  input.gitContext = { root: rootPath, baseSha, headSha, env }
  attachDirectionFacts(rootPath, input, result, { baseSha, headSha, changedEntries, hotFileMaxBuffer })
  return { baseSha, headSha, changed: input.changed, result: applySnapshotRules(result, input, result.key) }
}

function emitResult(result, structured, values, stdout, stderr) {
  if (values['json-file'] !== undefined) {
    const target = resolve(values['json-file'])
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(structured, null, 2)}\n`, 'utf8')
    printHuman(result, stdout, stderr)
    return
  }
  if (values.json) {
    stdout.write(`${JSON.stringify(structured, null, 2)}\n`)
    for (const error of result.errors) stderr.write(`FAIL ${error.message}\n`)
    return
  }
  printHuman(result, stdout, stderr)
}

function main(argv, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  let values
  try {
    values = parseCliArgs(argv)
  } catch (error) {
    stderr.write(`FAIL plan-check: ${error instanceof Error ? error.message : String(error)}\n`)
    return EXIT_USAGE
  }
  if (values.help) {
    stdout.write('usage: node tools/plan/check.mjs --base <ref> [--head <ref>] [--root <path>] [--json [path]]\n')
    return EXIT_OK
  }
  if (values.base === undefined) {
    stderr.write('FAIL plan-check: --base is required; pass the PR base commit\n')
    return EXIT_USAGE
  }
  let run
  try {
    run = checkRepository({ root: values.root, base: values.base, head: values.head, env })
  } catch (error) {
    stderr.write(`FAIL plan-check: ${error instanceof Error ? error.message : String(error)}\n`)
    return EXIT_USAGE
  }
  const structured = { formatVersion: 1, base: run.baseSha, head: run.headSha, changed: run.changed, ...run.result }
  emitResult(run.result, structured, values, stdout, stderr)
  return run.result.exitCode
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2))
}
