/**
 * Shared task readiness helpers: emit `deps_met` transitions for pending tasks
 * whose snapshot dependencies are all done, and build the shared status event.
 */
import { appendEventsInTransaction } from './store.mjs'
export const ACTOR = 'plugin'
export function statusEvent(now, projectId, taskId, from, to, cause, note = null) {
  return {
    at: now, projectId, type: 'task.status_changed', actor: ACTOR,
    payload: { taskId, from, to, cause, note },
  }
}
export function unfinishedDependencies(db, snapshotTask) {
  const unfinished = []
  for (const taskId of snapshotTask.dependsOn ?? []) {
    const row = db.prepare('SELECT status FROM task_state WHERE task_id = ?').get(taskId)
    if (row?.status === 'done') continue
    unfinished.push({ taskId, status: row?.status ?? 'missing' })
  }
  return unfinished
}
function statusOf(db, taskId) {
  return db.prepare('SELECT status FROM task_state WHERE task_id = ?').get(taskId)?.status
}
/** Pending tasks in the snapshot whose dependencies are all done. */
function readyPendingEvents(db, snapshot, projectId, now) {
  const events = []
  for (const task of snapshot?.tasks ?? []) {
    if (statusOf(db, task.key) !== 'pending') continue
    if ((task.dependsOn ?? []).some((dependency) => statusOf(db, dependency) !== 'done')) continue
    events.push(statusEvent(now, projectId, task.key, 'pending', 'ready', 'deps_met'))
  }
  return events
}
export function appendReadyEventsInTransaction(db, snapshot, projectId, now) {
  const events = readyPendingEvents(db, snapshot, projectId, now)
  if (events.length === 0) return []
  return appendEventsInTransaction(db, events).events
}
