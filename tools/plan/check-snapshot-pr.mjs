/**
 * Pure rules for snapshot PRs (`snapshot/<KEY>-<YYYYMMDD>[-<n>]` →
 * `plan/<KEY>-<slug>`): rules 30-33 and their review warnings. Git diff
 * entries and decoded snapshots are read by `check.mjs` and passed in as
 * facts so every decision stays deterministic and testable.
 */
import { boundedQuote, describeValue } from './format.mjs'
import { canonicalJson, compareCodePoints, validateSnapshot } from './snapshot.mjs'

export const FIRST_SNAPSHOT_WARNING = '第一次引入快照，没有 base 可比对，内容和批准记录由评审核对'
const MAX_LISTED = 10
const SNAPSHOT_PATH_PREFIX = '.plan/'
const TASK_APPROVAL_FIELD = 'approval'
const HIGH_SENSITIVITY = 'high'
const LOW_SENSITIVITY = 'low'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function taskMap(snapshot) {
  const map = new Map()
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.tasks)) return map
  for (const task of snapshot.tasks) {
    if (isPlainObject(task) && typeof task.key === 'string') map.set(task.key, task)
  }
  return map
}

function listSummary(items) {
  const shown = items.slice(0, MAX_LISTED)
  const rest = items.length - shown.length
  const more = rest > 0 ? `；另有 ${String(rest)} 条未列出` : ''
  return `${shown.join('、')}${more}（共 ${String(items.length)} 条）`
}

function entryDisplay(entry) {
  if (entry.oldPath === entry.newPath) return entry.oldPath
  return `${entry.oldPath} → ${entry.newPath}`
}

function snapshotEntryPathProblem(entry, allowed) {
  if (entry.oldPath !== allowed || entry.newPath !== allowed) {
    return `快照改名或复制为 ${boundedQuote(entryDisplay(entry))}`
  }
  return null
}

function snapshotEntryRejectedProblem(entry, status) {
  if (status === 'D' || entry.newMode === '000000') return '删除快照'
  if (status.startsWith('R') || status.startsWith('C')) return '改名或复制快照'
  if (entry.oldMode === '120000' || entry.newMode === '120000') return '把快照改成符号链接'
  if (entry.oldMode === '100755' || entry.newMode === '100755') return '改动快照的可执行位'
  return null
}

function snapshotEntryModeProblem(entry, status) {
  if (status !== 'A' && status !== 'M') return `快照改动状态为 ${boundedQuote(status)}`
  const oldRegular = entry.oldMode === '000000' || entry.oldMode === '100644'
  if (!oldRegular || entry.newMode !== '100644') {
    return `快照不是普通文件（${describeValue(entry.oldMode)} → ${describeValue(entry.newMode)}）`
  }
  return null
}

function snapshotEntryStatus(entry) {
  return typeof entry.status === 'string' ? entry.status : ''
}

function snapshotEntryProblem(entry, allowed) {
  const status = snapshotEntryStatus(entry)
  return snapshotEntryPathProblem(entry, allowed) ??
    snapshotEntryRejectedProblem(entry, status) ??
    snapshotEntryModeProblem(entry, status)
}

function rule30Errors(facts, key) {
  const allowed = `${SNAPSHOT_PATH_PREFIX}${key}.lock.json`
  const entries = Array.isArray(facts.diffEntries) ? facts.diffEntries : []
  if (entries.length === 0) {
    return [{
      rule: 30,
      code: 'empty_snapshot_pr',
      message: `规则 30：快照 PR 没有任何改动；下一步：关闭这个 PR，或先在本地运行 snapshot 后再提交`,
    }]
  }
  const errors = []
  const extra = []
  const problems = []
  for (const entry of entries) {
    if (entry.oldPath !== allowed && entry.newPath !== allowed) {
      extra.push(entryDisplay(entry))
      continue
    }
    const problem = snapshotEntryProblem(entry, allowed)
    if (problem !== null) problems.push(problem)
  }
  if (extra.length > 0) {
    errors.push({
      rule: 30,
      code: 'extra_paths',
      message: `规则 30：快照 PR 只允许改动 ${boundedQuote(allowed)}，但还包含：${listSummary(extra.map((path) => boundedQuote(path)))}；下一步：把这个 PR 限制为只改快照文件`,
    })
  }
  if (problems.length > 0) {
    errors.push({
      rule: 30,
      code: 'invalid_snapshot_change',
      message: `规则 30：快照 PR 只能新增或修改 ${boundedQuote(allowed)}：${listSummary(problems)}；下一步：只提交对快照文件的普通文件新增或修改`,
    })
  }
  return errors
}

function baseProblems(facts, key) {
  const issues = [...(facts.baseDecodeIssues ?? [])]
  if (issues.length > 0) return issues
  const validation = validateSnapshot(facts.baseSnapshot ?? null, {
    expectedKey: key,
    pathExists: facts.basePathExists ?? (() => false),
  })
  return validation.issues.filter((issue) => issue.severity === 'error')
}

function rule31BaseDamage(issues, key) {
  return issues.map((issue) => ({
    rule: 31,
    code: 'base_snapshot_damaged',
    message: `规则 31：base 上的快照 ${boundedQuote(`${SNAPSHOT_PATH_PREFIX}${key}.lock.json`)} 损坏（不是本 PR 的问题）[${issue.code}]（${issue.path}）：${issue.message}；下一步：先在 base 分支修复这个快照，再把修复后的 base 合入本分支；不要把损坏的快照当作首次引入`,
  }))
}

function sourceValue(snapshot, field) {
  return isPlainObject(snapshot?.source) ? snapshot.source[field] : undefined
}

const IMMUTABLE_FIELDS = [
  { label: 'key', read: (snapshot) => snapshot?.key },
  { label: 'source.kind', read: (snapshot) => sourceValue(snapshot, 'kind') },
  { label: 'source.project', read: (snapshot) => sourceValue(snapshot, 'project') },
  { label: 'source.initiativeId', read: (snapshot) => sourceValue(snapshot, 'initiativeId') },
  { label: 'source.documentId', read: (snapshot) => sourceValue(snapshot, 'documentId') },
]

function rule31ImmutableErrors(base, head) {
  const errors = []
  for (const field of IMMUTABLE_FIELDS) {
    const before = field.read(base)
    const after = field.read(head)
    if (canonicalJson(before) === canonicalJson(after)) continue
    errors.push({
      rule: 31,
      code: 'immutable_field',
      message: `规则 31：快照字段 ${boundedQuote(field.label)} 不许变化（base ${describeValue(before)}，head ${describeValue(after)}）；下一步：恢复这个字段，只更新 exportedAt 和 checksum`,
    })
  }
  return errors
}

function documentVersionError(base, head) {
  const before = base?.source?.documentVersion
  const after = head?.source?.documentVersion
  if (!Number.isFinite(before) || !Number.isFinite(after) || after >= before) return []
  return [{
    rule: 31,
    code: 'document_version_regressed',
    message: `规则 31：source.documentVersion 不许变小（base ${String(before)}，head ${String(after)}）；下一步：用当前文档版本重新导出快照`,
  }]
}

function exportedAtError(base, head) {
  const baseTime = Date.parse(base?.source?.exportedAt)
  const headTime = Date.parse(head?.source?.exportedAt)
  if (Number.isFinite(headTime) && Number.isFinite(baseTime) && headTime > baseTime) return []
  return [{
    rule: 31,
    code: 'exported_at_not_greater',
    message: `规则 31：source.exportedAt 必须大于 base（base ${boundedQuote(base?.source?.exportedAt)}，head ${boundedQuote(head?.source?.exportedAt)}）；下一步：重新导出快照`,
  }]
}

function rule31VersionErrors(base, head) {
  return [...documentVersionError(base, head), ...exportedAtError(base, head)]
}

function comparableContent(snapshot) {
  const { checksum: _checksum, ...rest } = snapshot
  const source = isPlainObject(rest.source)
    ? Object.fromEntries(Object.entries(rest.source).filter(([key]) => key !== 'exportedAt'))
    : rest.source
  return canonicalJson({ ...rest, source })
}

function rule31ContentErrors(base, head) {
  if (comparableContent(base) !== comparableContent(head)) return []
  return [{
    rule: 31,
    code: 'no_content_change',
    message: '规则 31：快照除 exportedAt 和 checksum 外没有任何内容变化；不需要这个 PR，下一步：关闭这个 PR，不要提交只有时间戳变化的快照',
  }]
}

function approvalText(approval) {
  if (approval === null || approval === undefined) return 'null'
  if (!isPlainObject(approval)) return describeValue(approval)
  return `decision=${boundedQuote(approval.decision)}，by=${boundedQuote(approval.by)}，at=${boundedQuote(approval.at)}，note=${boundedQuote(approval.note)}`
}

function changedNonApprovalFields(baseTask, headTask) {
  const fields = new Set([...Object.keys(baseTask), ...Object.keys(headTask)])
  const changed = []
  for (const field of [...fields].sort(compareCodePoints)) {
    if (field === TASK_APPROVAL_FIELD) continue
    if (canonicalJson(baseTask[field]) !== canonicalJson(headTask[field])) changed.push(field)
  }
  return changed
}

function rule32FinishedErrors(baseSnapshot, headSnapshot) {
  const errors = []
  const headTasks = taskMap(headSnapshot)
  for (const task of baseSnapshot.tasks) {
    if (!isPlainObject(task) || typeof task.key !== 'string') continue
    if (task.finish === null || task.finish === undefined) continue
    const next = headTasks.get(task.key)
    if (next === undefined) {
      errors.push({
        rule: 32,
        code: 'finished_task_deleted',
        message: `规则 32：已有 Finish 的 Task ${boundedQuote(task.key)} 被删除；下一步：恢复这个 Task，已完成 Task 不许删除`,
      })
      continue
    }
    const changed = changedNonApprovalFields(task, next)
    if (changed.length === 0) continue
    errors.push({
      rule: 32,
      code: 'finished_task_changed',
      message: `规则 32：已有 Finish 的 Task ${boundedQuote(task.key)} 除 approval 外字段被改动：${listSummary(changed.map((field) => boundedQuote(field)))}；下一步：恢复这些字段，已完成 Task 除 approval 外都不许变`,
    })
  }
  return errors
}

function planApprovalChanges(base, head) {
  if (canonicalJson(base?.approval) === canonicalJson(head?.approval)) return []
  return [`Plan 顶层批准：之前 ${approvalText(base?.approval)}；之后 ${approvalText(head?.approval)}`]
}

function approvalChanges(baseTasks, headSnapshot) {
  const items = []
  for (const task of headSnapshot.tasks) {
    if (!isPlainObject(task) || typeof task.key !== 'string') continue
    const before = baseTasks.get(task.key)
    if (before === undefined && (task.approval === null || task.approval === undefined)) continue
    const oldApproval = before === undefined ? null : before.approval
    if (canonicalJson(oldApproval) === canonicalJson(task.approval)) continue
    items.push(`Task ${boundedQuote(task.key)}：之前 ${approvalText(oldApproval)}；之后 ${approvalText(task.approval)}`)
  }
  return items
}

function emptyFieldChanges() {
  return { deps: [], scopes: [], sensitivities: [], downgrades: [] }
}

function addDependencyAndScopeChanges(found, task, next) {
  if (canonicalJson(task.dependsOn) !== canonicalJson(next.dependsOn)) found.deps.push(boundedQuote(task.key))
  const scopeChanged = canonicalJson(task.scope) !== canonicalJson(next.scope) ||
    canonicalJson(task.outOfScope) !== canonicalJson(next.outOfScope)
  if (scopeChanged) found.scopes.push(boundedQuote(task.key))
}

function addSensitivityChange(found, task, next) {
  if (task.sensitivity === next.sensitivity) return
  const change = `${boundedQuote(task.key)}（${boundedQuote(task.sensitivity)} → ${boundedQuote(next.sensitivity)}）`
  const downgrade = task.sensitivity === HIGH_SENSITIVITY && next.sensitivity === LOW_SENSITIVITY
  if (downgrade) found.downgrades.push(change)
  else found.sensitivities.push(change)
}

function collectFieldChanges(baseSnapshot, headSnapshot) {
  const found = emptyFieldChanges()
  const headTasks = taskMap(headSnapshot)
  for (const task of baseSnapshot.tasks) {
    if (!isPlainObject(task) || typeof task.key !== 'string') continue
    const next = headTasks.get(task.key)
    if (next === undefined) continue
    addDependencyAndScopeChanges(found, task, next)
    addSensitivityChange(found, task, next)
  }
  return found
}

function fieldWarning(code, label, items) {
  return {
    rule: 31,
    code,
    message: `规则 31 提示：${label}有变化的 Task：${listSummary(items)}`,
  }
}

function fieldChangeWarnings(baseSnapshot, headSnapshot) {
  const found = collectFieldChanges(baseSnapshot, headSnapshot)
  const entries = [
    fieldWarning('dependencies_changed', '依赖', found.deps),
    fieldWarning('scope_changed', 'scope/outOfScope', found.scopes),
    fieldWarning('sensitivity_changed', 'sensitivity', found.sensitivities),
    {
      rule: 31,
      code: 'sensitivity_downgraded',
      message: `规则 31 提示：sensitivity 从 high 降为 low 的 Task（需评审确认）：${listSummary(found.downgrades)}`,
    },
  ]
  const itemsByCode = new Map([
    ['dependencies_changed', found.deps],
    ['scope_changed', found.scopes],
    ['sensitivity_changed', found.sensitivities],
    ['sensitivity_downgraded', found.downgrades],
  ])
  return entries.filter((entry) => itemsByCode.get(entry.code).length > 0)
}

function deletedUnfinishedWarning(baseSnapshot, headSnapshot) {
  const headTasks = taskMap(headSnapshot)
  const removed = []
  for (const task of baseSnapshot.tasks) {
    if (!isPlainObject(task) || typeof task.key !== 'string') continue
    if (headTasks.has(task.key)) continue
    if (task.finish !== null && task.finish !== undefined) continue
    removed.push(boundedQuote(task.key))
  }
  if (removed.length === 0) return null
  return {
    rule: 32,
    code: 'unfinished_task_deleted',
    message: `规则 32 提示：被删除的未完成 Task：${listSummary(removed)}`,
  }
}

function hasFinish(task) {
  return task.finish !== null && task.finish !== undefined
}

function validSnapshotTask(task) {
  return isPlainObject(task) && typeof task.key === 'string'
}

function finishAddedErrors(baseSnapshot, headSnapshot) {
  const headTasks = taskMap(headSnapshot)
  return baseSnapshot.tasks
    .filter((task) => validSnapshotTask(task) && !hasFinish(task))
    .flatMap((task) => {
      const next = headTasks.get(task.key)
      if (next === undefined || !hasFinish(next)) return []
      return [{
        rule: 33,
        code: 'finish_added_to_unfinished',
        message: `规则 33：未完成的 Task ${boundedQuote(task.key)} 在本 PR 新增了 Finish；下一步：Finish 只能由 Task PR 引入，本 PR 不要改这个 Task 的 finish`,
      }]
    })
}

function newTaskFinishErrors(baseSnapshot, headSnapshot) {
  const baseTasks = taskMap(baseSnapshot)
  return headSnapshot.tasks
    .filter((task) => validSnapshotTask(task) && !baseTasks.has(task.key) && hasFinish(task))
    .map((task) => ({
      rule: 33,
      code: 'new_task_has_finish',
      message: `规则 33：新增的 Task ${boundedQuote(task.key)} 不能带 Finish；下一步：先移除这个 Finish，Task 完成后再由 Task PR 写入`,
    }))
}

function rule33FinishErrors(baseSnapshot, headSnapshot) {
  return [...finishAddedErrors(baseSnapshot, headSnapshot), ...newTaskFinishErrors(baseSnapshot, headSnapshot)]
}

function isSnapshotShape(value) {
  return isPlainObject(value) && Array.isArray(value.tasks)
}

/**
 * Evaluate snapshot PR rules 30-33 over git diff and snapshot facts.
 *
 * @param {object} facts Facts gathered by `check.mjs`.
 * @param {string} key Plan KEY.
 * @returns {{errors: Array<object>, warnings: Array<object>}}
 */
export function evaluateSnapshotPrRules(facts, key) {
  const snapshotFacts = isPlainObject(facts) ? facts : {}
  const errors = rule30Errors(snapshotFacts, key)
  const warnings = []
  const baseExists = snapshotFacts.baseSnapshotExists === true
  const base = snapshotFacts.baseSnapshot
  if (baseExists) {
    const problems = baseProblems(snapshotFacts, key)
    if (problems.length > 0) {
      return { errors: [...errors, ...rule31BaseDamage(problems, key)], warnings }
    }
  }
  const head = snapshotFacts.headSnapshot
  if (!isSnapshotShape(head)) return { errors, warnings }
  if (!baseExists) {
    warnings.push({ rule: 33, code: 'first_snapshot', message: FIRST_SNAPSHOT_WARNING })
    return { errors, warnings }
  }
  if (!isSnapshotShape(base)) return { errors, warnings }
  errors.push(
    ...rule31ImmutableErrors(base, head),
    ...rule31VersionErrors(base, head),
    ...rule31ContentErrors(base, head),
    ...rule32FinishedErrors(base, head),
    ...rule33FinishErrors(base, head),
  )
  const baseTasks = taskMap(base)
  const approvals = [...planApprovalChanges(base, head), ...approvalChanges(baseTasks, head)]
  if (approvals.length > 0) warnings.push({
    rule: 32, code: 'approval_changed',
    message: `规则 32 提示：批准变化：${listSummary(approvals)}`,
  })
  warnings.push(...fieldChangeWarnings(base, head))
  const deleted = deletedUnfinishedWarning(base, head)
  if (deleted !== null) warnings.push(deleted)
  return { errors, warnings }
}
