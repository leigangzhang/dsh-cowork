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
export const SYNC_WARNING = '同步规则尚未实现'
export const REMAINING_RULES_WARNING = '其余快照规则在后续 PR 实现'
export const TASK_REMAINING_RULES_WARNING = '尚未实现的快照规则：验收标准引用、skill 命令、维度'
export const FIRST_SNAPSHOT_WARNING = '第一次引入快照，没有 base 可比对，内容和批准记录由评审核对'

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
const KEY_RULE_TEXT = `Plan KEY 必须匹配 ${PLAN_KEY_PATTERN.source}，不允许连字符（hyphens are not allowed）`
const DIRECTIONS_TEXT = `task/<KEY>-<n>-<slug> → plan/<同一个 KEY>-<slug>；plan/<KEY>-<slug> → main；sync/<KEY>-<YYYYMMDD> → plan/<同一个 KEY>-<slug>；${KEY_RULE_TEXT}`
const MAX_REPORTED_DIFFS = 10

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
  return branch === 'main' ? { kind: 'main', key: null } : null
}

function prefixKind(branch) {
  if (typeof branch !== 'string') return 'other'
  for (const kind of ['plan', 'task', 'sync']) {
    if (branch.startsWith(`${kind}/`)) return kind
  }
  return 'other'
}

function isPlanPrefix(branch) {
  return prefixKind(branch) === 'plan'
}

function isGovernedHead(branch) {
  const kind = prefixKind(branch)
  return kind === 'plan' || kind === 'task' || kind === 'sync'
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

function directionOf(headBranch, baseBranch) {
  const head = parseBranch(headBranch)
  const base = parseBranch(baseBranch)
  if (taskToPlan(head, base)) return { direction: 'task-to-plan', key: head.key }
  if (planToMain(head, base)) return { direction: 'plan-to-main', key: head.key }
  if (syncToPlan(head, base)) return { direction: 'sync-to-plan', key: head.key, warning: `规则 5：${SYNC_WARNING}` }
  return { error: directionError(headBranch, baseBranch, head, base) }
}

function directionError(headBranch, baseBranch, head, base) {
  let detail = `规则 6：受管 PR 的分支方向不允许：head ${boundedQuote(headBranch)} → base ${boundedQuote(baseBranch)}`
  if ((head?.kind === 'task' || head?.kind === 'sync') && base?.kind === 'plan' && head.key !== base.key) {
    detail += `（KEY 不一致：${boundedQuote(head.key)} ≠ ${boundedQuote(base.key)}）`
  }
  return `${detail}。下一步：改为 ${DIRECTIONS_TEXT}`
}

function planPathProblem(changed, key) {
  const allowed = `.plan/${key}.lock.json`
  for (const path of changed) {
    if (path !== '.plan' && !path.startsWith('.plan/')) continue
    if (path !== allowed) return path
  }
  return null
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

function selectTargetTask(result, key, input) {
  const tasks = Array.isArray(input.headSnapshot?.tasks) ? input.headSnapshot.tasks : []
  const number = parseBranch(input.headBranch)?.number ?? ''
  const candidates = [`${key}${number}`, `${key}-${number}`]
  const matches = tasks.filter((task) => isPlainObject(task) && candidates.includes(task.key))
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

function applyRule15(result, target, key, changed) {
  const scope = target.scope.map(convertScopePath)
  const outOfScope = target.outOfScope.map(convertScopePath)
  const allowedSnapshot = `.plan/${key}.lock.json`
  const violations = []
  for (const path of changed) {
    if (path === allowedSnapshot) continue
    if (scopeMatchesPath(outOfScope, path)) violations.push({ path, kind: 'outOfScope' })
    else if (!scopeMatchesPath(scope, path)) violations.push({ path, kind: 'notInScope' })
  }
  if (violations.length > 0) failRule(result, 15, formatRule15Message(target.key, violations))
}

function applyRule16(result, target, input, base, changed) {
  const packageJsonChanged = input.packageJsonVersionChanged ?? true
  const sensitive = changed.filter((path) => isHighSensitivityPath(path, { packageJsonChanged }))
  if (sensitive.length === 0) return
  const record = base.valid ? base.target : target
  const missing = rule16MissingItems(record)
  if (missing.length > 0) failRule(result, 16, formatRule16Message(target.key, sensitive, missing))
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
  const changed = input.changed ?? []
  applyRule15(result, target, key, changed)
  applyRule16(result, target, input, base, changed)
  return result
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
      errors.push({ rule: 9, code: issue.code, message: `规则 9：快照 .plan/${key}.lock.json 校验失败 [${issue.code}]（${issue.path}）：${issue.message}` })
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

function evaluateManagedRules(result, input) {
  const direction = directionOf(input.headBranch, input.baseBranch)
  if (direction.error !== undefined) return failRule(result, 6, direction.error)
  result.key = direction.key
  result.direction = direction.direction
  if (direction.warning !== undefined) result.warnings.push({ rule: 5, message: direction.warning })
  const badPath = planPathProblem(input.changed ?? [], direction.key)
  if (badPath !== null) {
    return failRule(result, 10, `规则 10：改动涉及不允许的 .plan 文件 ${boundedQuote(badPath)}；下一步：只允许改动 .plan/${direction.key}.lock.json`)
  }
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

function applySnapshotRules(result, input, key) {
  const baseHas = input.baseSnapshotExists ?? false
  const headHas = input.headSnapshotExists ?? false
  if (!baseHas && !headHas) return missingSnapshotOutcome(result, input, key)
  if (baseHas && !headHas) {
    return failRule(result, 8, `规则 8：base 有 .plan/${key}.lock.json 但 head 没有；不能删除快照，下一步：恢复该文件`)
  }
  return validateHeadOutcome(result, input, key)
}

function missingSnapshotOutcome(result, input, key) {
  if (input.allowMissingSnapshot ?? ALLOW_MISSING_SNAPSHOT) {
    result.warnings.push({ rule: 7, code: 'missing_snapshot', message: MISSING_SNAPSHOT_WARNING })
    return result
  }
  return failRule(result, 7, `规则 7：找不到 .plan/${key}.lock.json；下一步：补充这个 Plan 的快照`)
}

function validateHeadOutcome(result, input, key) {
  const checked = snapshotErrors(key, input.headSnapshot ?? null, input.headDecodeIssues ?? [], input.pathExists ?? (() => false))
  result.warnings.push(...checked.warnings)
  result.errors.push(...checked.errors)
  const remaining = result.direction === 'task-to-plan' ? TASK_REMAINING_RULES_WARNING : REMAINING_RULES_WARNING
  result.warnings.push({ rule: 9, code: 'not_implemented', message: `规则 9：${remaining}` })
  if (checked.errors.length > 0) {
    result.ok = false
    result.exitCode = EXIT_RULE
    return result
  }
  if (result.direction === 'task-to-plan' && (input.headSnapshotExists ?? false)) {
    return applyTaskRules(result, input, key)
  }
  return result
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

function git(root, args, { buffer = false } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error !== undefined) throw new Error(`git ${args.join(' ')}: ${result.error.message}`)
  if (result.status !== 0) {
    const raw = buffer ? Buffer.from(result.stderr ?? '').toString('utf8') : result.stderr
    throw new Error(`git ${args.join(' ')}: ${String(raw).trim()}`)
  }
  return result.stdout
}

function changedPaths(root, baseSha, headSha) {
  const raw = String(git(root, [
    'diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', baseSha, headSha,
  ]))
  return [...new Set(raw.split('\0').filter((path) => path !== ''))]
}

function treeHas(root, commit, path) {
  return String(git(root, ['ls-tree', '-z', commit, '--', path])) !== ''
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

function attachOneSnapshot(root, key, commit, prefix, input) {
  const snapshotPath = `.plan/${key}.lock.json`
  const bytes = git(root, ['show', `${commit}:${snapshotPath}`], { buffer: true })
  const decoded = decodeSnapshotBytes(bytes)
  if (decoded.ok) input[`${prefix}Snapshot`] = decoded.value
  else input[`${prefix}DecodeIssues`] = [decoded.issue]
  if (prefix === 'base') input.basePathExists = treePathExists(root, commit)
  else input.pathExists = treePathExists(root, commit)
}

function attachSnapshots(root, key, baseSha, headSha, input) {
  const snapshotPath = `.plan/${key}.lock.json`
  input.baseSnapshotExists = treeHas(root, baseSha, snapshotPath)
  input.headSnapshotExists = treeHas(root, headSha, snapshotPath)
  if (input.baseSnapshotExists) attachOneSnapshot(root, key, baseSha, 'base', input)
  if (input.headSnapshotExists) attachOneSnapshot(root, key, headSha, 'head', input)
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

/**
 * Read git facts and evaluate the check for one repository and branch pair.
 *
 * @param {{root: string, base: string, head?: string, env?: object, allowMissingSnapshot?: boolean}} options Check inputs.
 * @returns {{baseSha: string, headSha: string, changed: string[], result: object}} Git facts and verdict.
 */
export function checkRepository({
  root,
  base,
  head = 'HEAD',
  env = process.env,
  allowMissingSnapshot = ALLOW_MISSING_SNAPSHOT,
}) {
  const rootPath = resolve(root)
  const baseSha = String(git(rootPath, ['rev-parse', '--verify', `${base}^{commit}`])).trim()
  const headSha = String(git(rootPath, ['rev-parse', '--verify', `${head}^{commit}`])).trim()
  const changed = baseSha === headSha ? [] : changedPaths(rootPath, baseSha, headSha)
  const { prContext, eventName } = detectPrContext(env)
  const input = { prContext, eventName, headBranch: env[HEAD_REF_ENV], baseBranch: env[BASE_REF_ENV], changed, allowMissingSnapshot }
  const result = evaluateBranchRules(input)
  if (!result.ok || result.managed !== true || result.key === null) return { baseSha, headSha, changed, result }
  attachSnapshots(rootPath, result.key, baseSha, headSha, input)
  if (result.direction === 'task-to-plan' && changed.includes('package.json')) {
    input.packageJsonVersionChanged = packageJsonChangeFromTrees(rootPath, baseSha, headSha)
  }
  return { baseSha, headSha, changed, result: applySnapshotRules(result, input, result.key) }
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
