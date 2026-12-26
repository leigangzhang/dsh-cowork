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
import { boundedQuote } from './format.mjs'
import { PLAN_KEY_PATTERN } from './format.mjs'
import { validateSnapshot } from './snapshot.mjs'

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

const KEY_BODY = PLAN_KEY_PATTERN.source.slice(1, -1)
const PLAN_BRANCH = new RegExp(`^plan\\/(${KEY_BODY})-([A-Za-z0-9][A-Za-z0-9._-]*)$`, 'u')
const TASK_BRANCH = new RegExp(`^task\\/(${KEY_BODY})-([1-9][0-9]*)-([A-Za-z0-9][A-Za-z0-9._-]*)$`, 'u')
const SYNC_BRANCH = new RegExp(`^sync\\/(${KEY_BODY})-([0-9]{8})$`, 'u')
const KEY_RULE_TEXT = `Plan KEY 必须匹配 ${PLAN_KEY_PATTERN.source}，不允许连字符（hyphens are not allowed）`
const DIRECTIONS_TEXT = `task/<KEY>-<n>-<slug> → plan/<同一个 KEY>-<slug>；plan/<KEY>-<slug> → main；sync/<KEY>-<YYYYMMDD> → plan/<同一个 KEY>-<slug>；${KEY_RULE_TEXT}`

/**
 * Parse one branch name with full-match patterns; KEY is case-sensitive.
 *
 * @param {string | null | undefined} branch Branch name.
 * @returns {{kind: string, key: string | null} | null} Parsed branch.
 */
export function parseBranch(branch) {
  if (typeof branch !== 'string') return null
  const task = TASK_BRANCH.exec(branch)
  if (task !== null) return { kind: 'task', key: task[1] }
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
  result.warnings.push({ rule: 9, code: 'not_implemented', message: `规则 9：${REMAINING_RULES_WARNING}` })
  if (checked.errors.length > 0) {
    result.ok = false
    result.exitCode = EXIT_RULE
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

function attachSnapshots(root, key, baseSha, headSha, input) {
  const snapshotPath = `.plan/${key}.lock.json`
  input.baseSnapshotExists = treeHas(root, baseSha, snapshotPath)
  input.headSnapshotExists = treeHas(root, headSha, snapshotPath)
  if (!input.headSnapshotExists) return
  const bytes = git(root, ['show', `${headSha}:${snapshotPath}`], { buffer: true })
  const decoded = decodeSnapshotBytes(bytes)
  if (decoded.ok) input.headSnapshot = decoded.value
  else input.headDecodeIssues = [decoded.issue]
  input.pathExists = treePathExists(root, headSha)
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
