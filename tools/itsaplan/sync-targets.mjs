/**
 * Read local sync targets and sync_state rows from one read-only plan store.
 * Never creates, migrates or writes the database; every query runs inside a
 * deferred read transaction that is always rolled back.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isLowerHexSha } from '../plan/format.mjs'
import { boardColumn } from '../plan/board.mjs'
import { assignmentBranchColumn, openCurrentReadOnlyStore, readPersistedEvents } from '../plan/store.mjs'
import { SYNC_FIELDS, SyncError, formatReview, ptDate } from './sync-rules.mjs'

const REPO_URL = /^(?:git\+)?https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u

function plain(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse package.json repository into `<owner>/<repo>`, accepting GitHub HTTPS forms only. */
export function repositorySlugFromPackage(pkg) {
  const repository = plain(pkg) ? pkg.repository : null
  const raw = typeof repository === 'string'
    ? repository
    : plain(repository) && typeof repository.url === 'string' ? repository.url : null
  if (raw === null || raw === '') throw new SyncError('repository_invalid', 'package.json 缺少 repository')
  const match = REPO_URL.exec(raw)
  if (match === null) {
    throw new SyncError('repository_invalid', 'package.json repository 必须是 GitHub HTTPS 地址（不接受 SSH 或非 GitHub）')
  }
  const [owner, repo] = match.slice(1)
  if ([owner, repo].some((part) => part === '.' || part === '..' || part === '.git')) {
    throw new SyncError('repository_invalid', 'package.json repository 仓库名无效')
  }
  return `${owner}/${repo}`
}

export function pullRequestUrl(slug, pr) {
  if (!Number.isSafeInteger(pr) || pr < 1) throw new SyncError('invalid_pr', `PR 编号无效：${String(pr)}`)
  return `https://github.com/${slug}/pull/${String(pr)}`
}

function readRepositorySlug(root) {
  let text
  try {
    text = readFileSync(join(root, 'package.json'), 'utf8')
  } catch {
    throw new SyncError('repository_invalid', '无法读取仓库根 package.json')
  }
  let pkg
  try {
    pkg = JSON.parse(text)
  } catch {
    throw new SyncError('repository_invalid', 'package.json 不是有效 JSON')
  }
  return repositorySlugFromPackage(pkg)
}

function shaValue(raw, label) {
  if (raw === null || raw === undefined || raw === '') return null
  if (!isLowerHexSha(raw)) {
    throw new SyncError('invalid_sha', `${label} 不是 40 位小写 SHA`)
  }
  return raw
}

function groupByTask(rows) {
  const grouped = new Map()
  for (const row of rows) {
    const list = grouped.get(row.task_id) ?? []
    list.push(row)
    grouped.set(row.task_id, list)
  }
  return grouped
}

function latestBySeq(rows) {
  const latest = new Map()
  for (const row of rows) latest.set(row.task_id, row)
  return latest
}

function loadSyncRows(db) {
  if (db.pragma('user_version', { simple: true }) === 4) return new Map()
  const rows = db.prepare(`
    SELECT task_id, field, issue_id, confirmed_value, pending_value, sent_at,
           superseded_value, superseded_sent_at, last_error, updated_at
    FROM sync_state
  `).all()
  const map = new Map()
  for (const row of rows) map.set(`${row.task_id}\u0000${row.field}`, row)
  return map
}

function statusChange(event) {
  const { payload, at } = event
  if (!plain(payload) || typeof payload.taskId !== 'string' || typeof payload.to !== 'string') {
    throw new SyncError('invalid_event', 'task.status_changed 事件载荷无效')
  }
  ptDate(at)
  return payload
}

function updateTime(times, id, at, select) {
  const current = times.get(id)
  if (current === undefined || Date.parse(at) === select(Date.parse(at), Date.parse(current))) times.set(id, at)
}

function loadEvents(db) {
  const events = readPersistedEvents(db)
  const earliestInflight = new Map()
  const latestDone = new Map()
  for (const event of events) {
    if (event.type !== 'task.status_changed') continue
    const payload = statusChange(event)
    const { at } = event
    const id = payload.taskId
    if (boardColumn(payload.to) === 'Inflight') updateTime(earliestInflight, id, at, Math.min)
    if (payload.to === 'done') updateTime(latestDone, id, at, Math.max)
  }
  return { earliestInflight, latestDone }
}

function targetColumn(status, mapping) {
  let name
  try {
    name = boardColumn(status)
  } catch (error) {
    throw new SyncError('invalid_status', error.message)
  }
  const column = Object.values(mapping.columns).find((item) => item.name === name)
  if (column === undefined) throw new SyncError('mapping_column_missing', `mapping.json 缺少看板列 ${name}`)
  return String(column.id)
}

function earliestAssignmentDate(assignments) {
  const started = assignments.map((row) => row.started_at).filter((value) => typeof value === 'string' && value !== '')
  const candidates = started.length > 0 ? started : assignments.map((row) => row.reserved_at)
  let best = null
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw === '') continue
    ptDate(raw)
    if (best === null || Date.parse(raw) < Date.parse(best)) best = raw
  }
  return best
}

function submissionTargets(targets, submission, finish) {
  if (submission !== undefined) {
    targets.set('base_sha', shaValue(submission.base, 'submissions.base'))
    targets.set('head_sha', shaValue(submission.head, 'submissions.head'))
  } else if (finish) {
    targets.set('head_sha', shaValue(finish.headSha, 'snapshot.finish.headSha'))
  }
}

function dateTargets(targets, events, taskRow, finish, assignments) {
  const startAt = events.earliestInflight.get(taskRow.task_id) ?? earliestAssignmentDate(assignments)
  if (startAt !== null) targets.set('startDate', ptDate(startAt))
  if (taskRow.status !== 'done') return
  const dueAt = events.latestDone.get(taskRow.task_id) ?? finish?.at ?? null
  if (dueAt !== null) targets.set('dueDate', ptDate(dueAt))
}

function targetsForTask(context, taskRow, snapshotTask) {
  const { mapping, submissions, reviews, merges, intents, assignmentsByTask, events, repo } = context
  const targets = new Map(SYNC_FIELDS.map((field) => [field, null]))
  const taskId = taskRow.task_id
  targets.set('column', targetColumn(taskRow.status, mapping))
  submissionTargets(targets, submissions.get(taskId), snapshotTask.finish)
  const prRow = merges.get(taskId) ?? intents.get(taskId)
  if (prRow !== undefined) {
    const slug = repo()
    targets.set('pr', pullRequestUrl(slug, prRow.pr))
  }
  const assignments = assignmentsByTask.get(taskId) ?? []
  const latestAssignment = assignments[assignments.length - 1]
  targets.set('exec_session', latestAssignment?.session_id || null)
  targets.set('branch', latestAssignment?.branch || null)
  const review = reviews.get(taskId)
  if (review !== undefined) targets.set('review', formatReview(review))
  dateTargets(targets, events, taskRow, snapshotTask.finish, assignments)
  return targets
}

export function queryLocalState(db, snapshot, mapping, root) {
  const taskRows = db.prepare('SELECT task_id, status FROM task_state ORDER BY task_id').all()
  const snapshotTasks = new Map(snapshot.tasks.map((task) => [task.key, task]))
  const dbKeys = taskRows.map((row) => row.task_id)
  if (snapshotTasks.size !== dbKeys.length || dbKeys.some((key) => !snapshotTasks.has(key))) {
    throw new SyncError(
      'task_set_mismatch',
      `快照 Task 集合（${[...snapshotTasks.keys()].join(', ')}）与本地库（${dbKeys.join(', ')}）不一致`,
    )
  }
  const syncRows = loadSyncRows(db)
  const load = (sql) => db.prepare(sql).all()
  const submissions = latestBySeq(load('SELECT task_id, seq, base, head FROM submissions ORDER BY task_id, seq'))
  const reviews = latestBySeq(load('SELECT task_id, seq, verdict, model, review_url, reviewed_at FROM reviews ORDER BY task_id, seq'))
  const merges = new Map(load('SELECT task_id, pr FROM merges').map((row) => [row.task_id, row]))
  const intents = new Map(load('SELECT task_id, pr FROM merge_intents').map((row) => [row.task_id, row]))
  const assignmentsByTask = groupByTask(load(
    `SELECT task_id, session_id, reserved_at, started_at, ${assignmentBranchColumn(db)}
     FROM assignment_state ORDER BY task_id, reserved_at, CAST(substr(assignment_id, length(task_id) + 2) AS INTEGER), assignment_id`,
  ))
  const events = loadEvents(db)
  let slug
  const repo = () => {
    if (slug === undefined) slug = readRepositorySlug(root)
    return slug
  }
  const context = { mapping, submissions, reviews, merges, intents, assignmentsByTask, events, repo }
  const targetsByTask = new Map()
  for (const row of taskRows) {
    targetsByTask.set(row.task_id, targetsForTask(context, row, snapshotTasks.get(row.task_id)))
  }
  return { targetsByTask, syncRowsByTask: syncRows }
}

/**
 * Open the store read-only, check the Task set and compute every local target.
 * @returns {{ targetsByTask: Map<string, Map<string,string|null>>, syncRowsByTask: Map<string,object> }}
 */
export function readLocalTargets({ root, dbPath, snapshot, mapping }) {
  const db = openCurrentReadOnlyStore(dbPath)
  try {
    db.exec('BEGIN DEFERRED')
    try {
      return queryLocalState(db, snapshot, mapping, root)
    } finally {
      db.exec('ROLLBACK')
    }
  } finally {
    db.close()
  }
}
