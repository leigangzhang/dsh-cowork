// Export one Plan snapshot from ItsaPlan; reads are marker-checked and retried
// once on board changes; existing task Finish values are copied verbatim.
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, statSync, unlinkSync, writeSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'
import { boundedQuote } from '../plan/format.mjs'
import { decodeSnapshotBytes } from '../plan/decode.mjs'
import { canonicalJson, compareCodePoints, snapshotChecksum, validateSnapshot } from '../plan/snapshot.mjs'
import { EXIT_INVALID, EXIT_OK, EXIT_USAGE, formatIssue, issueView } from '../plan/cli-write.mjs'
import { approvalFingerprint, APPROVE_LINE, evaluateApproval, WITHDRAW_LINE } from './approval.mjs'
import { createItsaPlanClient } from './client.mjs'
import { loadMapping } from './mapping.mjs'
import { parsePlanTaskBlock } from './plan-task.mjs'
import { issueToSnapshotTask, planTaskConflicts } from './task.mjs'

const FINGERPRINT_APPROVE_LINE = /^批准 [0-9a-f]{12}$/u

export class SnapshotPathError extends Error {
  constructor(message, code = 'snapshot_path') {
    super(message)
    this.name = 'SnapshotPathError'
    this.code = code
  }
}
export class SnapshotChangedError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SnapshotChangedError'
    this.code = 'snapshot_changed'
  }
}
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function lstatOrNull(path) {
  try {
    return lstatSync(path)
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  }
}
function snapshotPath(root, key) {
  return resolve(root, '.plan', `${key}.lock.json`)
}
function checkSnapshotPath(root, key) {
  const planDir = resolve(root, '.plan')
  const dirStats = lstatOrNull(planDir)
  if (dirStats !== null && (dirStats.isSymbolicLink() || !dirStats.isDirectory())) {
    throw new SnapshotPathError(`.plan 不是普通目录，拒绝写入：${planDir}`, 'snapshot_symlink')
  }
  const target = snapshotPath(root, key)
  const targetStats = lstatOrNull(target)
  if (targetStats !== null && targetStats.isSymbolicLink()) {
    throw new SnapshotPathError(`快照路径是符号链接，拒绝写入：${target}`, 'snapshot_symlink')
  }
  if (targetStats !== null && !targetStats.isFile()) {
    throw new SnapshotPathError(`快照路径不是普通文件，拒绝写入：${target}`, 'snapshot_not_file')
  }
  return target
}
export function loadExistingSnapshot(root, key) {
  const target = checkSnapshotPath(root, key)
  const stats = lstatOrNull(target)
  if (stats === null) return { exists: false, snapshot: null, issues: [], originalBytes: null }
  const originalBytes = readFileSync(target)
  const decoded = decodeSnapshotBytes(originalBytes)
  if (!decoded.ok) {
    return { exists: true, snapshot: null, issues: [{ severity: 'error', ...decoded.issue }], originalBytes }
  }
  const result = validateSnapshot(decoded.value, { pathExists: () => true, expectedKey: key })
  if (!result.ok) return { exists: true, snapshot: null, issues: result.issues, originalBytes }
  return { exists: true, snapshot: decoded.value, issues: [], originalBytes }
}
function compareTaskKeys(left, right) {
  const leftMatch = /^(.*?)(\d+)$/u.exec(left)
  const rightMatch = /^(.*?)(\d+)$/u.exec(right)
  if (leftMatch === null || rightMatch === null) return compareCodePoints(left, right)
  const prefix = compareCodePoints(leftMatch[1], rightMatch[1])
  if (prefix !== 0) return prefix
  const leftNumber = Number(leftMatch[2])
  const rightNumber = Number(rightMatch[2])
  if (leftNumber !== rightNumber) return leftNumber - rightNumber
  return compareCodePoints(left, right)
}
function compareIssueIds(left, right) {
  const leftNumber = Number(left.id)
  const rightNumber = Number(right.id)
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return leftNumber - rightNumber
  }
  return compareCodePoints(String(left.id), String(right.id))
}
function withoutFinishAndApproval(task) {
  if (!isPlainObject(task)) return task
  const { finish: _finish, approval: _approval, ...rest } = task
  return rest
}
function cloneApproval(approval) {
  return approval === null || approval === undefined ? null : structuredClone(approval)
}
function finishedTaskMap(existing) {
  const finished = new Map()
  if (!existing.exists || existing.snapshot === null) return finished
  for (const task of existing.snapshot.tasks) {
    if (task.finish !== null && task.finish !== undefined) finished.set(task.key, task)
  }
  return finished
}
function cloneFinish(finish) {
  return finish === null || finish === undefined ? null : structuredClone(finish)
}
function issueLabel(summary) {
  if (typeof summary.identifier === 'string' && summary.identifier !== '') return summary.identifier
  return `#${String(summary.id)}`
}
function contextualIssue(found, label) {
  return { ...found, message: `issue ${label}：${found.message}` }
}
function dedupeIssues(issues) {
  const seen = new Set()
  const result = []
  for (const found of issues) {
    const key = `${String(found.severity)}|${String(found.code)}|${String(found.path)}|${String(found.message)}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(found)
  }
  return result
}
function documentActionLine(comment) {
  if (typeof comment.body !== 'string') return null
  const trimmed = comment.body.trim()
  if (trimmed === '') return null
  const firstLine = trimmed.split(/\r?\n|\r/u)[0]
  if (firstLine === APPROVE_LINE) return 'approve'
  if (firstLine === WITHDRAW_LINE) return 'withdraw'
  return null
}
function documentFingerprintComment(comments, approverId) {
  const list = Array.isArray(comments) ? comments : []
  return list
    .filter((comment) => isPlainObject(comment) && isTopLevelComment(comment) &&
      comment.authorId === approverId && typeof comment.body === 'string' &&
      FINGERPRINT_APPROVE_LINE.test(comment.body.trim().split(/\r?\n|\r/u)[0]))
    .map((comment) => ({ item: comment, ms: commentTime(comment) ?? 0 }))
    .sort(compareComments)
    .at(-1) ?? null
}
function isTopLevelComment(comment) {
  return comment.parentId === null || comment.parentId === undefined
}
function commentTime(comment) {
  const value = Date.parse(comment.createdAt)
  return Number.isFinite(value) ? value : null
}
function compareComments(left, right) {
  if (left.ms !== right.ms) return left.ms - right.ms
  return compareCodePoints(String(left.item.id ?? ''), String(right.item.id ?? ''))
}
function documentApprovalCandidates(comments, approverId) {
  const list = Array.isArray(comments) ? comments : []
  const candidates = []
  for (const [index, comment] of list.entries()) {
    if (!isPlainObject(comment) || !isTopLevelComment(comment)) continue
    if (comment.authorId !== approverId) continue
    const action = documentActionLine(comment)
    if (action === null) continue
    const ms = commentTime(comment)
    candidates.push({ item: comment, action, ms: ms ?? 0, index })
  }
  candidates.sort(compareComments)
  return candidates
}
function documentCommentProblem(comment, documentVersion) {
  if (typeof comment.createdAt !== 'string' || !Number.isFinite(Date.parse(comment.createdAt))) {
    return '评论缺少有效的 createdAt'
  }
  if (comment.updatedAt !== comment.createdAt) {
    return '评论被编辑过（updatedAt 不等于 createdAt），视为没有批准'
  }
  const commentVersion = Number(comment.documentVersion)
  const currentVersion = Number(documentVersion)
  if (!Number.isFinite(commentVersion) || !Number.isFinite(currentVersion) ||
    commentVersion !== currentVersion) {
    return `评论的 documentVersion ${String(comment.documentVersion)} 不等于当前文档版本 ${String(documentVersion)}，视为没有批准`
  }
  return null
}

// Only top-level comments by the mapped approver whose first line is exactly
// 批准 or 撤回批准 count; edited/version-mismatched comments are not approval.
export function evaluateDocumentApproval(comments, { mapping, documentVersion }) {
  const approverId = mapping.approverUserId
  const candidates = documentApprovalCandidates(comments, approverId)
  if (candidates.length === 0) {
    const reason = documentFingerprintComment(comments, approverId) !== null
      ? '文档评论不支持「批准 <指纹>」，只认第一行正好是「批准」或「撤回批准」'
      : '没有批准人发出的顶层批准或撤回批准评论'
    return { status: reason.startsWith('文档') ? 'invalid' : 'none', approval: null, reason }
  }
  const latest = candidates[candidates.length - 1]
  const problem = documentCommentProblem(latest.item, documentVersion)
  if (problem !== null) {
    return { status: 'invalid', approval: null, reason: problem }
  }
  const decision = latest.action === 'approve' ? 'approved' : 'rejected'
  const actionText = latest.action === 'approve' ? APPROVE_LINE : WITHDRAW_LINE
  return {
    status: decision,
    approval: {
      decision,
      by: approverId,
      at: latest.item.createdAt,
      note: `ItsaPlan 文档评论 #${String(latest.item.id ?? '?')}：${actionText}`,
    },
    reason: latest.action === 'approve' ? null : 'PLAN 顶层批准已撤回',
  }
}
function isArchivedIssue(summary, detail) {
  return summary.archived === true || detail?.archived === true ||
    (typeof summary.archivedAt === 'string' && summary.archivedAt !== '') ||
    (typeof detail?.archivedAt === 'string' && detail?.archivedAt !== '')
}
function collectSummaryBuckets(summaries, mapping, plan) {
  const sorted = [...summaries].sort(compareIssueIds)
  const taskSummaries = []
  const otherSummaries = []
  for (const summary of sorted) {
    if (summary.typeId === mapping.issueTypeId) taskSummaries.push(summary)
    else if (summary.initiativeId === undefined || summary.initiativeId === plan.initiativeId) {
      otherSummaries.push(summary)
    }
  }
  return { taskSummaries, otherSummaries }
}
function parseTaskEntries(taskSummaries, details, issues, planInitiativeId) {
  const prepared = []
  for (const summary of taskSummaries) {
    const detail = details.get(String(summary.id))
    const label = issueLabel(summary)
    if (detail === undefined) {
      issues.push({
        severity: 'error', code: 'missing_issue', path: '$',
        message: `issue ${label} 的详情不存在`,
      })
      continue
    }
    const actualInitiativeId = isPlainObject(detail.initiative) ? detail.initiative.id : null
    if (actualInitiativeId !== planInitiativeId) {
      issues.push({
        severity: 'error', code: 'task_initiative_mismatch', path: '$',
        message: `issue ${label} 的 initiative.id（${String(actualInitiativeId)}）不是 Plan 的 initiativeId ${String(planInitiativeId)}`,
      })
    }
    const parsed = parsePlanTaskBlock(detail.description)
    if (!parsed.ok) {
      for (const found of parsed.issues) issues.push(contextualIssue(found, label))
      prepared.push({ summary, detail, label, parsedOk: false })
      continue
    }
    prepared.push({ summary, detail, label, parsedOk: true, key: parsed.block.key })
  }
  return prepared
}
function planEntriesFromPrepared(prepared) {
  return prepared
    .filter((entry) => entry.parsedOk)
    .map((entry) => ({ key: entry.key, issueId: entry.detail.id }))
}
function reportDuplicateKeys(prepared, issues) {
  const seen = new Map()
  for (const entry of prepared) {
    if (!entry.parsedOk) continue
    const previous = seen.get(entry.key)
    if (previous === undefined) {
      seen.set(entry.key, entry.label)
      continue
    }
    issues.push({
      severity: 'error', code: 'duplicate_task_key', path: '$',
      message: `Task KEY ${boundedQuote(entry.key)} 在 issue ${previous} 和 ${entry.label} 中重复`,
    })
  }
}
function taskApprovalFor(entry, mapping, feedRecords, issues, approvalProblems) {
  const result = evaluateApproval(feedRecords, {
    mapping,
    issue: entry.detail,
    complete: true,
  })
  if (result.status === 'invalidated' || result.status === 'unconfirmed') {
    const fingerprint = approvalFingerprint(entry.detail, mapping)
    const hint = fingerprint === null ? null : `${APPROVE_LINE} ${fingerprint}`
    const reason = result.reason ?? '无法确认，需要重新批准'
    issues.push({
      severity: 'warning',
      code: `task_approval_${result.status}`,
      path: '$',
      message: `Task ${entry.key}：${reason}`,
    })
    approvalProblems.push({ key: entry.key, status: result.status, reason, hint })
    return null
  }
  return result.approval ?? null
}
function convertPreparedTasks(prepared, mapping, feedMap, issues, existing) {
  const planEntries = planEntriesFromPrepared(prepared)
  issues.push(...planTaskConflicts(planEntries))
  const finished = finishedTaskMap(existing)
  const tasks = []
  const approvalProblems = []
  for (const entry of prepared) {
    if (!entry.parsedOk) continue
    const approval = finished.has(entry.key)
      ? null
      : taskApprovalFor(entry, mapping, feedMap.get(String(entry.detail.id)) ?? [], issues, approvalProblems)
    const converted = issueToSnapshotTask(entry.detail, {
      mapping,
      planTasks: planEntries,
      approval,
    })
    for (const found of converted.issues) issues.push(contextualIssue(found, entry.label))
    if (converted.ok) tasks.push(converted.task)
  }
  return { tasks, approvalProblems }
}
function applyExistingSnapshot(tasks, existing, issues) {
  if (!existing.exists || existing.snapshot === null) return
  const existingMap = new Map(existing.snapshot.tasks.map((task) => [task.key, task]))
  const newMap = new Map(tasks.map((task) => [task.key, task]))
  for (const oldTask of existing.snapshot.tasks) {
    if (oldTask.finish === null || oldTask.finish === undefined) continue
    const nextTask = newMap.get(oldTask.key)
    if (nextTask === undefined) {
      issues.push({ severity: 'error', code: 'finished_task_missing', path: '$', message: `已有 Finish 的 Task ${oldTask.key} 不在看板的 Task 列表中` })
      continue
    }
    if (canonicalJson(withoutFinishAndApproval(oldTask)) !== canonicalJson(withoutFinishAndApproval(nextTask))) {
      issues.push({ severity: 'error', code: 'finished_task_changed', path: '$', message: `已有 Finish 的 Task ${oldTask.key} 在看板上的内容已变化，拒绝导出` })
      continue
    }
    nextTask.approval = cloneApproval(oldTask.approval)
    nextTask.finish = cloneFinish(oldTask.finish)
  }
}
function finishedTaskKeys(existing) {
  const finished = new Set()
  if (!existing.exists || existing.snapshot === null) return finished
  for (const task of existing.snapshot.tasks) {
    if (task.finish !== null && task.finish !== undefined) finished.add(task.key)
  }
  return finished
}
function reportArchivedTasks(prepared, existing, issues) {
  const finished = finishedTaskKeys(existing)
  for (const entry of prepared) {
    if (!isArchivedIssue(entry.summary, entry.detail)) continue
    if (entry.parsedOk && finished.has(entry.key)) continue
    issues.push({ severity: 'error', code: 'archived_task', path: '$', message: `已归档的 Task ${issueLabel(entry.summary)} 没有现有 Finish，拒绝导出` })
  }
}
function buildSource(mapping, plan, document, exportedAt) {
  return {
    kind: 'itsaplan',
    project: mapping.project.key,
    initiativeId: plan.initiativeId,
    documentId: plan.documentId,
    documentVersion: document?.version,
    exportedAt,
  }
}
function planTitleOf(initiative) {
  return typeof initiative?.title === 'string' ? initiative.title : ''
}
function planGoalOf(initiative, issues) {
  const goal = typeof initiative?.description === 'string' ? initiative.description.trim() : ''
  if (goal === '') {
    issues.push({ severity: 'error', code: 'empty_goal', path: '$.goal', message: 'Initiative 描述为空，无法生成 goal' })
  }
  return goal
}
function reportPlanApproval(approvalResult, issues) {
  if (approvalResult.status === 'approved') return
  const code = approvalResult.status === 'rejected' ? 'plan_approval_withdrawn' : 'plan_approval'
  issues.push({
    severity: 'warning', code,
    path: '$.approval', message: `Plan 顶层批准：${approvalResult.reason ?? '未批准'}`,
  })
}
function buildPlanLevelIssues(mapping, plan, initiative, document, comments, issues) {
  const title = planTitleOf(initiative)
  const goal = planGoalOf(initiative, issues)
  const approvalResult = evaluateDocumentApproval(comments, {
    mapping,
    documentVersion: document?.version,
  })
  reportPlanApproval(approvalResult, issues)
  return {
    title,
    goal,
    approval: approvalResult.approval,
    source: buildSource(mapping, plan, document, undefined),
    approvalReason: approvalResult.reason,
    approvalStatus: approvalResult.status,
  }
}
function validateBuiltSnapshot(snapshot, root, key, issues) {
  const checked = validateSnapshot(snapshot, {
    expectedKey: key,
    pathExists: (repoPath) => existsSync(resolve(root, repoPath)),
  })
  issues.push(...checked.issues)
}
function buildSnapshotForBoard({
  key, mapping, plan, initiative, document, comments, summaries, details, feeds,
  existing, exportedAt, root,
}) {
  const issues = []
  const { title, goal, approval, source } = buildPlanLevelIssues(
    mapping, plan, initiative, document, comments, issues,
  )
  const buckets = collectSummaryBuckets(summaries, mapping, plan)
  if (buckets.otherSummaries.length > 0) {
    issues.push({
      severity: 'warning',
      code: 'non_task_skipped',
      path: '$',
      message: `已跳过 ${String(buckets.otherSummaries.length)} 个非 Task 类型 issue`,
    })
  }
  const prepared = parseTaskEntries(buckets.taskSummaries, details, issues, plan.initiativeId)
  reportDuplicateKeys(prepared, issues)
  const { tasks, approvalProblems } = convertPreparedTasks(prepared, mapping, feeds, issues, existing)
  reportArchivedTasks(prepared, existing, issues)
  applyExistingSnapshot(tasks, existing, issues)
  tasks.sort((left, right) => compareTaskKeys(left.key, right.key))
  const body = {
    schemaVersion: 1,
    key,
    title,
    goal,
    source: { ...source, exportedAt },
    approval,
    tasks,
  }
  const snapshot = { ...body, checksum: snapshotChecksum(body) }
  validateBuiltSnapshot(snapshot, root, key, issues)
  return { snapshot, issues: dedupeIssues(issues), approvalProblems }
}
async function readBoardComplete(client, mapping, plan) {
  const initiative = await client.getInitiative(plan.initiativeId)
  const document = await client.getDocument(plan.documentId)
  const comments = await client.listDocumentComments(plan.documentId)
  const summaries = await client.listIssues(mapping.project.key, {
    initiativeId: plan.initiativeId,
    includeArchived: true,
    sort: 'created',
    dir: 'asc',
  })
  const { taskSummaries } = collectSummaryBuckets(summaries, mapping, plan)
  const details = new Map()
  const feeds = new Map()
  for (const summary of taskSummaries) {
    const id = String(summary.id)
    details.set(id, await client.getIssue(summary.id))
    feeds.set(id, await client.getIssueFeed(summary.id))
  }
  return { initiative, document, comments, summaries, details, feeds }
}
function sortedById(items) {
  if (!Array.isArray(items)) return items
  return [...items].sort(compareIssueIds)
}
function normalizedBoardData(board, mapping, plan) {
  const { taskSummaries } = collectSummaryBuckets(board.summaries, mapping, plan)
  const rows = taskSummaries.map((summary) => String(summary.id)).sort(compareCodePoints)
  return canonicalJson({
    initiative: board.initiative,
    document: board.document,
    comments: sortedById(board.comments),
    summaries: [...board.summaries].sort(compareIssueIds),
    details: rows.map((id) => [id, board.details.get(id) ?? null]),
    feeds: rows.map((id) => [id, sortedById(board.feeds.get(id) ?? [])]),
  })
}
async function readBoardStable(client, mapping, plan, existing, exportedAt, root) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const first = await readBoardComplete(client, mapping, plan)
    const second = await readBoardComplete(client, mapping, plan)
    if (normalizedBoardData(first, mapping, plan) !== normalizedBoardData(second, mapping, plan)) continue
    return buildSnapshotForBoard({
      key: plan.key,
      mapping,
      plan,
      initiative: second.initiative,
      document: second.document,
      comments: second.comments,
      summaries: second.summaries,
      details: second.details,
      feeds: second.feeds,
      existing,
      exportedAt,
      root,
    })
  }
  return { staleError: true }
}
function sourceWithoutExportedAt(source) {
  if (!isPlainObject(source)) return source
  const { exportedAt: _exportedAt, ...rest } = source
  return rest
}
function comparableSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) return canonicalJson(snapshot)
  const { checksum: _checksum, ...rest } = snapshot
  return canonicalJson({ ...rest, source: sourceWithoutExportedAt(rest.source) })
}
function taskMap(snapshot) {
  const map = new Map()
  if (isPlainObject(snapshot) && Array.isArray(snapshot.tasks)) {
    for (const task of snapshot.tasks) if (isPlainObject(task) && typeof task.key === 'string') map.set(task.key, task)
  }
  return map
}
function changedTaskFields(left, right) {
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})])
  const fields = []
  for (const key of keys) {
    if (canonicalJson(left?.[key]) !== canonicalJson(right?.[key])) fields.push(key)
  }
  return fields.sort(compareCodePoints)
}
function snapshotDiff(existing, next) {
  if (!existing.exists || existing.snapshot === null) {
    return { exists: false, changed: true, added: next.tasks.map((task) => task.key), removed: [], changedTasks: [], planFields: ['snapshot'] }
  }
  const before = taskMap(existing.snapshot)
  const after = taskMap(next)
  const added = [...after.keys()].filter((key) => !before.has(key)).sort(compareTaskKeys)
  const removed = [...before.keys()].filter((key) => !after.has(key)).sort(compareTaskKeys)
  const changedTasks = []
  for (const key of [...after.keys()].filter((item) => before.has(item)).sort(compareTaskKeys)) {
    const fields = changedTaskFields(before.get(key), after.get(key))
    if (fields.length > 0) changedTasks.push({ key, fields })
  }
  const planFields = []
  for (const field of ['title', 'goal', 'approval']) {
    if (canonicalJson(existing.snapshot[field]) !== canonicalJson(next[field])) planFields.push(field)
  }
  if (canonicalJson(sourceWithoutExportedAt(existing.snapshot.source)) !==
    canonicalJson(sourceWithoutExportedAt(next.source))) {
    planFields.push('source')
  }
  const changed = comparableSnapshot(existing.snapshot) !== comparableSnapshot(next)
  return { exists: true, changed, added, removed, changedTasks, planFields }
}

const DEFAULT_ATOMIC_OPS = {
  mkdir: mkdirSync,
  open: openSync,
  write: writeSync,
  stat: statSync,
  readFile: readFileSync,
  fsync: fsyncSync,
  close: closeSync,
  rename: renameSync,
  unlink: unlinkSync,
  fsyncDirectory,
}
// Only platform/filesystem "directory fsync unsupported" codes are ignored:
// EINVAL/ENOTSUP/EISDIR/EBADF are returned where directory fsync is not
// implemented, and ENOSYS means the fsync syscall is absent. Permission errors
// (EACCES, EPERM, ...) mean durability is unconfirmed and must be reported.
const DIR_FSYNC_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EISDIR', 'EBADF', 'ENOSYS'])
function writeAllBytes(fs, fd, bytes) {
  let offset = 0
  while (offset < bytes.length) {
    const remaining = bytes.length - offset
    const written = fs.write(fd, bytes.subarray(offset))
    if (!Number.isInteger(written) || written <= 0 || written > remaining) {
      throw new Error('写入快照临时文件失败：没有写出全部字节')
    }
    offset += written
  }
}
function verifyTempBytes(fs, temp, bytes) {
  const stats = fs.stat(temp)
  const content = fs.readFile(temp)
  if (stats.size !== bytes.length || !Buffer.from(content).equals(bytes)) {
    throw new Error('快照临时文件大小或内容与预期不一致，拒绝覆盖')
  }
}
function fsyncDirectory(fs, directory) {
  let fd
  try {
    fd = fs.open(directory, 'r')
    fs.fsync(fd)
  } catch (error) {
    if (!DIR_FSYNC_UNSUPPORTED.has(error?.code)) throw error
  } finally {
    if (fd !== undefined) try { fs.close(fd) } catch {}
  }
}

// Atomic same-directory temp file + rename; ops are injectable for kill tests.
export function writeSnapshotAtomicWith(path, text, ops = {}) {
  const fs = { ...DEFAULT_ATOMIC_OPS, ...ops }
  const bytes = Buffer.from(String(text), 'utf8')
  const directory = dirname(path)
  fs.mkdir(directory, { recursive: true })
  const temp = join(directory, `.${basename(path)}.${String(process.pid)}.${randomUUID()}.tmp`)
  let fd
  try {
    fd = fs.open(temp, 'wx', 0o600)
    writeAllBytes(fs, fd, bytes)
    fs.fsync(fd)
    fs.close(fd)
    fd = undefined
    verifyTempBytes(fs, temp, bytes)
    fs.rename(temp, path)
  } catch (error) {
    if (fd !== undefined) try { fs.close(fd) } catch {}
    try { fs.unlink(temp) } catch {}
    throw error
  }
  try {
    fs.fsyncDirectory(fs, directory)
  } catch (error) {
    if (DIR_FSYNC_UNSUPPORTED.has(error?.code)) return null
    const detail = error instanceof Error ? error.message : String(error)
    return `已写入，但未确认落盘：${basename(path)} 已替换，目录 fsync 失败（${detail}）`
  }
  return null
}
function diffLines(diff, key) {
  const lines = []
  if (!diff.exists) lines.push(`新建 .plan/${key}.lock.json`)
  if (diff.added.length > 0) lines.push(`新增 Task: ${diff.added.join(', ')}`)
  if (diff.removed.length > 0) lines.push(`删除 Task: ${diff.removed.join(', ')}`)
  for (const item of diff.changedTasks) lines.push(`变化 Task ${item.key}: ${item.fields.join(', ')}`)
  if (diff.planFields.length > 0) lines.push(`变化 Plan 字段: ${diff.planFields.join(', ')}`)
  return lines
}
function printIssues(issues, stdout) {
  for (const found of issues) stdout.write(`${formatIssue(found)}\n`)
}
function printApprovalProblems(problems, stdout) {
  for (const problem of problems) {
    stdout.write(`Task ${problem.key} 批准 (${problem.status}): ${problem.reason}\n`)
    if (problem.hint !== null && !problem.reason.includes(problem.hint)) {
      stdout.write(`可照抄：${problem.hint}\n`)
    }
  }
}
function outputSuccess({ key, diff, written, snapshot, issues, approvalProblems }, parsed, io) {
  if (parsed.json) {
    io.stdout.write(`${JSON.stringify({ ok: true, key, changed: diff.changed, written, unchanged: !diff.changed, path: `.plan/${key}.lock.json`, diff, issues, approvalProblems, snapshot }, null, 2)}\n`)
    return
  }
  printIssues(issues.filter((found) => found.severity === 'warning'), io.stdout)
  printApprovalProblems(approvalProblems, io.stdout)
  if (!diff.changed) {
    io.stdout.write('无变化\n')
    return
  }
  io.stdout.write(written ? `已写入 .plan/${key}.lock.json\n` : `预览 .plan/${key}.lock.json（未写入）\n`)
  for (const line of diffLines(diff, key)) io.stdout.write(`${line}\n`)
}
function outputFailure({ key, issues, approvalProblems }, parsed, io) {
  if (parsed.json) {
    io.stdout.write(`${JSON.stringify({ ok: false, key, issues, approvalProblems }, null, 2)}\n`)
    return
  }
  const { errors, warnings } = issueView(issues)
  printIssues(errors, io.stdout)
  printIssues(warnings, io.stdout)
  printApprovalProblems(approvalProblems, io.stdout)
}
function resolvePlanMapping(mapping, key) {
  if (!isPlainObject(mapping.plans) || !isPlainObject(mapping.plans[key])) return null
  const plan = mapping.plans[key]
  return { key, initiativeId: plan.initiativeId, documentId: plan.documentId }
}
function mappingFailureText(issues, io) {
  for (const found of issues) io.stderr.write(`dev:plan: ${formatIssue(found)}\n`)
}

// Run the `snapshot <KEY>` CLI command; returns exit code 0, 1, or 2.
function prepareSnapshotContext(root, parsed, io) {
  const loaded = loadMapping()
  if (!loaded.ok) {
    mappingFailureText(loaded.issues, io)
    return { exitCode: EXIT_USAGE }
  }
  const mapping = loaded.value
  const plan = resolvePlanMapping(mapping, parsed.key)
  if (plan === null) {
    io.stderr.write(`dev:plan: Plan KEY ${boundedQuote(parsed.key)} 不在 mapping.json 的 plans 中\n`)
    return { exitCode: EXIT_USAGE }
  }
  const existing = loadExistingSnapshot(root, parsed.key)
  if (existing.issues.length > 0) {
    outputFailure({ key: parsed.key, issues: existing.issues, approvalProblems: [] }, parsed, io)
    return { exitCode: EXIT_INVALID }
  }
  return { mapping, plan, existing }
}
export function assertSnapshotUnchanged(root, key, existing) {
  let target
  try {
    target = checkSnapshotPath(root, key)
  } catch (error) {
    if (error instanceof SnapshotPathError) {
      throw new SnapshotChangedError(`写入前快照路径不再安全：${error.message}`)
    }
    throw error
  }
  const stats = lstatOrNull(target)
  if (!existing.exists) {
    if (stats !== null) throw new SnapshotChangedError('本地快照在读取期间出现，请重跑 snapshot 后再写入')
    return target
  }
  if (stats === null || !stats.isFile()) {
    throw new SnapshotChangedError('本地快照在读取期间被删除或替换，请重跑 snapshot 后再写入')
  }
  const current = readFileSync(target)
  if (!current.equals(existing.originalBytes ?? Buffer.alloc(0))) {
    throw new SnapshotChangedError('本地快照在读取期间已变化，请重跑 snapshot 后再写入')
  }
  // 这里与 rename 之间仍有极短窗口；不加锁，变化时重跑即可恢复一致。
  return target
}
function writeRequestedSnapshot(root, key, parsed, diff, snapshot, existing, atomicOps) {
  if (!parsed.write || !diff.changed) return { written: false, warning: null }
  const target = assertSnapshotUnchanged(root, key, existing)
  const warning = writeSnapshotAtomicWith(target, `${JSON.stringify(snapshot, null, 2)}\n`, atomicOps)
  return { written: true, warning }
}
function withWriteWarning(issues, warning, key) {
  if (warning === null) return issues
  return [...issues, {
    severity: 'warning',
    code: 'write_unconfirmed',
    path: `.plan/${key}.lock.json`,
    message: warning,
  }]
}
function emitSnapshotResult({ root, parsed, io, context, result }) {
  if (result.staleError === true) {
    io.stderr.write('dev:plan: 读取期间看板发生变化，重试后仍不一致，拒绝导出\n')
    return EXIT_INVALID
  }
  if (result.issues.some((found) => found.severity === 'error')) {
    outputFailure({
      key: parsed.key,
      issues: result.issues,
      approvalProblems: result.approvalProblems,
    }, parsed, io)
    return EXIT_INVALID
  }
  const diff = snapshotDiff(context.existing, result.snapshot)
  const write = writeRequestedSnapshot(
    root, parsed.key, parsed, diff, result.snapshot, context.existing, io.atomicOps,
  )
  outputSuccess({
    key: parsed.key,
    diff,
    written: write.written,
    snapshot: result.snapshot,
    issues: withWriteWarning(result.issues, write.warning, parsed.key),
    approvalProblems: result.approvalProblems,
  }, parsed, io)
  return EXIT_OK
}
function reportSnapshotError(error, io) {
  if (error instanceof SnapshotChangedError) {
    io.stderr.write(`dev:plan: ${error.message}\n`)
    return EXIT_INVALID
  }
  const expected = error instanceof SnapshotPathError || error?.name === 'ItsaPlanError'
  if (!expected) throw error
  io.stderr.write(`dev:plan: ${error.message}\n`)
  return EXIT_USAGE
}
export async function runSnapshot(root, parsed, io) {
  try {
    const context = prepareSnapshotContext(root, parsed, io)
    if (context.exitCode !== undefined) return context.exitCode
    const client = createItsaPlanClient({ env: io.env })
    const result = await readBoardStable(
      client, context.mapping, context.plan, context.existing, io.clock().toISOString(), root,
    )
    return emitSnapshotResult({ root, parsed, io, context, result })
  } catch (error) {
    return reportSnapshotError(error, io)
  }
}

export { snapshotPath, readBoardStable, snapshotDiff }
