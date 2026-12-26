/**
 * Hot-file rules 28-29 for Task and Plan integration PRs, plus the git reader
 * for other Plan branches. Rules 28-29 do not apply to sync PRs.
 */
import { spawnSync } from 'node:child_process'
import { decodeSnapshotBytes } from './decode.mjs'
import { boundedQuote, PLAN_KEY_PATTERN } from './format.mjs'
import { convertScopePath, scopeMatchesPath } from './scope.mjs'
import { validateSnapshot } from './snapshot.mjs'

/** Exact repository paths whose changes need explicit scope entries and cross-Plan warnings. */
export const HOT_FILES = Object.freeze([
  'package.json',
  'package-lock.json',
  'tools/workflow.json',
  'tools/README.md',
  'tests/guards/README.md',
  'docs/KNOWN_ISSUES.md',
  'tests/acceptance/evidence/release.json',
  'tools/gates/graph.mjs',
  'tools/gates/modes.mjs',
  'tests/guards/gates-graph.test.mjs',
])

const HOT_FILE_SET = new Set(HOT_FILES)
const MAX_LISTED = 10
const MAX_BUFFER = 64 * 1024 * 1024
const KEY_BODY = PLAN_KEY_PATTERN.source.slice(1, -1)
const OTHER_PLAN_REF = new RegExp(`^refs/remotes/origin/plan/(${KEY_BODY})-([A-Za-z0-9][A-Za-z0-9._-]*)$`, 'u')

function cappedList(items) {
  const shown = items.slice(0, MAX_LISTED).map((item) => boundedQuote(item))
  const rest = items.length - shown.length
  return `${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 个未列出` : ''}`
}

function runGit(root, args, { allowStatus = [0] } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'buffer', maxBuffer: MAX_BUFFER })
  if (result.error !== undefined) throw new Error(`git ${args.join(' ')}: ${result.error.message}`)
  if (!allowStatus.includes(result.status)) {
    const detail = Buffer.from(result.stderr ?? []).toString('utf8').trim()
    throw new Error(`git ${args.join(' ')}: ${detail}`)
  }
  return result
}

function listOtherPlanRefs(root, currentKey) {
  const raw = runGit(root, ['for-each-ref', '--format=%(refname)', 'refs/remotes/origin/plan']).stdout.toString('utf8')
  const refs = []
  for (const line of raw.split('\n')) {
    const ref = line.trim()
    const match = OTHER_PLAN_REF.exec(ref)
    if (match === null || match[1] === currentKey) continue
    refs.push({ ref, key: match[1] })
  }
  return refs
}

function readBranchSnapshotBytes(root, ref, key) {
  const path = `.plan/${key}.lock.json`
  const result = runGit(root, ['show', `${ref}:${path}`], { allowStatus: [0, 128] })
  if (result.status !== 0) return { problem: `读取 ${boundedQuote(path)} 失败` }
  return { bytes: Buffer.from(result.stdout ?? []) }
}

function readMainSnapshotBytes(root, key) {
  const path = `.plan/${key}.lock.json`
  const result = runGit(root, ['show', `refs/remotes/origin/main:${path}`], { allowStatus: [0, 128] })
  return result.status === 0 ? Buffer.from(result.stdout ?? []) : null
}

function branchPathExists(root, ref) {
  const cache = new Map()
  return (path) => {
    if (!cache.has(path)) {
      const result = spawnSync('git', ['-C', root, 'cat-file', '-e', `${ref}:${path}`], { stdio: 'ignore' })
      cache.set(path, result.status === 0)
    }
    return cache.get(path)
  }
}

function decodeAndValidate(root, ref, key, bytes) {
  const decoded = decodeSnapshotBytes(bytes)
  if (!decoded.ok) {
    return { problem: `解码失败 [${decoded.issue.code}]（${decoded.issue.path}）：${decoded.issue.message}` }
  }
  const validation = validateSnapshot(decoded.value, { expectedKey: key, pathExists: branchPathExists(root, ref) })
  const error = validation.issues.find((issue) => issue.severity === 'error')
  if (error !== undefined) return { problem: `校验失败 [${error.code}]（${error.path}）：${error.message}` }
  return { snapshot: decoded.value }
}

function readOtherPlanFact(root, { ref, key }) {
  const read = readBranchSnapshotBytes(root, ref, key)
  if (read.problem !== undefined) return { key, ref, problem: read.problem }
  const mainBytes = readMainSnapshotBytes(root, key)
  if (mainBytes !== null && mainBytes.equals(read.bytes)) return { key, ref, mergedIntoMain: true }
  const checked = decodeAndValidate(root, ref, key, read.bytes)
  if (checked.problem !== undefined) return { key, ref, problem: checked.problem }
  return { key, ref, snapshot: checked.snapshot }
}

/**
 * Read the other Plan branches visible in the local clone for rule 29.
 *
 * @param {{root: string, key: string}} input Repository root and current Plan KEY.
 * @returns {{otherPlans: Array<object>}} Facts consumed by rule 29.
 */
export function readHotFileFacts({ root, key }) {
  const otherPlans = []
  for (const plan of listOtherPlanRefs(root, key)) {
    otherPlans.push(readOtherPlanFact(root, plan))
  }
  return { otherPlans }
}

function convertTask(task) {
  return {
    task,
    scope: task.scope.map(convertScopePath),
    outOfScope: task.outOfScope.map(convertScopePath),
  }
}

function convertedTasks(snapshot) {
  const tasks = Array.isArray(snapshot?.tasks) ? snapshot.tasks : []
  return tasks.map(convertTask)
}

function taskCovers(converted, path) {
  return scopeMatchesPath(converted.scope, path) && !scopeMatchesPath(converted.outOfScope, path)
}

function hasExactScopeEntry(converted, path) {
  return converted.scope.includes(path)
}

function hotEntries(entries, snapshotPath) {
  return entries.filter((entry) => entry.matchPath !== snapshotPath && HOT_FILE_SET.has(entry.matchPath))
}

function taskHotPaths(entries, snapshotPath, targetTask) {
  const converted = convertTask(targetTask)
  return hotEntries(entries, snapshotPath)
    .filter((entry) => taskCovers(converted, entry.matchPath))
    .filter((entry) => !hasExactScopeEntry(converted, entry.matchPath))
    .map((entry) => entry.display)
}

function integrationHotPaths(entries, snapshotPath, snapshot) {
  const tasks = convertedTasks(snapshot)
  const violations = []
  for (const entry of hotEntries(entries, snapshotPath)) {
    const covering = tasks.filter((converted) => taskCovers(converted, entry.matchPath))
    if (covering.length === 0) continue
    if (!covering.some((converted) => hasExactScopeEntry(converted, entry.matchPath))) violations.push(entry.display)
  }
  return violations
}

function rule28Message(direction, paths, targetKey) {
  const listed = cappedList(paths)
  if (direction === 'task-to-plan') {
    return `规则 28：热点文件 ${listed} 必须在目标 Task ${boundedQuote(targetKey)} 的 scope 里单独写明完整路径（目录覆盖不算）；下一步：在 Task scope 里增加该精确路径`
  }
  return `规则 28：热点文件 ${listed} 没有覆盖它的 Task 在 scope 里单独写明完整路径（目录覆盖不算）；下一步：在覆盖它的某个 Task scope 里增加该精确路径`
}

function rule29PlanWarnings(plan, hotspots) {
  if (plan.mergedIntoMain === true) return []
  if (plan.problem !== undefined) {
    return [{
      rule: 29,
      code: 'other_plan_unreadable',
      message: `规则 29：Plan ${boundedQuote(plan.key)} 的快照无法读取或校验不过：${plan.problem}；未比对它的热点文件`,
    }]
  }
  const tasks = convertedTasks(plan.snapshot)
  const warnings = []
  for (const entry of hotspots) {
    const covering = tasks
      .filter((converted) => taskCovers(converted, entry.matchPath))
      .map((converted) => converted.task.key)
    if (covering.length > 0) {
      warnings.push({
        rule: 29,
        code: 'hot_file_shared',
        message: `规则 29：热点文件 ${boundedQuote(entry.display)} 也被 Plan ${boundedQuote(plan.key)} 的 Task ${cappedList(covering)} 覆盖；下一步：合并回 main 时协调这个文件的冲突`,
      })
    }
  }
  return warnings
}

function rule29Warnings(entries, snapshotPath, facts) {
  const hotspots = hotEntries(entries, snapshotPath)
  if (hotspots.length === 0) return []
  const otherPlans = facts?.otherPlans ?? []
  if (otherPlans.length === 0) {
    return [{ rule: 29, code: 'no_other_plans', message: '规则 29：看不到其他 Plan 分支，没有比对热点文件' }]
  }
  const warnings = []
  for (const plan of otherPlans) warnings.push(...rule29PlanWarnings(plan, hotspots))
  return warnings
}

/**
 * Evaluate rules 28-29 for a Task PR.
 *
 * @param {{snapshot: object, targetTask: object, entries: Array<object>, key: string, hotFileFacts?: object}} facts
 * @returns {{errors: Array<object>, warnings: Array<object>}} Rule verdicts.
 */
export function evaluateTaskHotFiles({ snapshot, targetTask, entries, key, hotFileFacts }) {
  const snapshotPath = `.plan/${key}.lock.json`
  const violations = taskHotPaths(entries, snapshotPath, targetTask)
  const errors = violations.length === 0
    ? []
    : [{ rule: 28, message: rule28Message('task-to-plan', violations, targetTask.key) }]
  return { errors, warnings: rule29Warnings(entries, snapshotPath, hotFileFacts) }
}

/**
 * Evaluate rules 28-29 for a Plan integration PR.
 *
 * @param {{snapshot: object, entries: Array<object>, key: string, hotFileFacts?: object}} facts
 * @returns {{errors: Array<object>, warnings: Array<object>}} Rule verdicts.
 */
export function evaluateIntegrationHotFiles({ snapshot, entries, key, hotFileFacts }) {
  const snapshotPath = `.plan/${key}.lock.json`
  const violations = integrationHotPaths(entries, snapshotPath, snapshot)
  const errors = violations.length === 0
    ? []
    : [{ rule: 28, message: rule28Message('plan-to-main', violations, null) }]
  return { errors, warnings: rule29Warnings(entries, snapshotPath, hotFileFacts) }
}
