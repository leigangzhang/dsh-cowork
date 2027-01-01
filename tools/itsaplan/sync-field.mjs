import { SyncError } from './sync-rules.mjs'
import { beforeSend, currentTargets, locked, renew, save } from './sync-store.mjs'

const WAIT_MS = 20_000

export function remaining(row, now) {
  if (row.pending === null || row.sentAt === null) return 0
  return row.sentAt + WAIT_MS - now
}

export function failField(row, message) {
  row.action = 'failed'
  row.message = message
}

// Preserve only a displaced request whose effect is still unknown.
function displacedRequest(row) {
  return row.sentAt !== null && row.pending !== null && row.pending !== row.target && row.board !== row.pending
}

function nextState(row, at, confirmed) {
  const displaced = displacedRequest(row)
  return {
    confirmed: confirmed ? row.target : row.board === row.pending && row.sentAt !== null ? row.pending : row.confirmed,
    pending: confirmed ? null : row.target,
    sentAt: confirmed ? null : at,
    superseded: displaced ? row.pending : row.superseded,
    supersededAt: displaced ? row.sentAt : row.supersededAt,
    lastError: null,
  }
}

function targetChanged(ctx, row) {
  const targets = currentTargets(ctx).get(row.task)
  const changed = targets.get(row.field) !== row.target
  const archive = row.field === 'column' && row.target === String(ctx.mapping.columns.archived.id)
  if (!changed && (!archive || [...targets].every(([field, target]) => target === ctx.targetsByTask.get(row.task).get(field)))) return false
  row.action = 'skip'
  row.reason = 'target_changed'
  return true
}

export function prepare(ctx, row) {
  const confirm = row.action === 'confirm'
  const stage = confirm ? 'confirm' : 'pending'
  ctx.point('before_' + stage)
  const state = locked(ctx, (at) => {
    if (targetChanged(ctx, row)) return null
    const next = nextState(row, at, confirm)
    // Preview history omits the original issue, error and timestamp needed to undo an unsent write.
    const previous = confirm ? undefined : ctx.db.prepare(
      'SELECT * FROM sync_state WHERE task_id = ? AND field = ?',
    ).get(row.task, row.field)
    if (!confirm) renew(ctx, at)
    save(ctx, row, next, at)
    ctx.point('inside_' + stage)
    return { ...next, previous }
  })
  ctx.point('after_' + stage)
  return state
}

function recordError(ctx, row, state, error) {
  failField(row, error.message)
  ctx.point(error.notSent ? 'restore' : 'last_error')
  try {
    locked(ctx, (at) => {
      const previous = error.notSent ? { ...row, confirmed: state.confirmed } : state
      save(ctx, row, { ...previous, lastError: error.code }, at)
    })
  } catch (failure) {
    error.secondary = failure
    throw error
  }
}

function confirmReadback(ctx, row, state) {
  ctx.point('before_confirm')
  locked(ctx, (at) => {
    save(ctx, row, { ...state, confirmed: row.target, pending: null, sentAt: null }, at)
    ctx.point('inside_confirm')
  })
  ctx.point('after_confirm')
  row.action = 'written'
}

function restoreUnsent(ctx, row, previous) {
  if (previous === undefined) {
    ctx.db.prepare('DELETE FROM sync_state WHERE task_id = ? AND field = ?').run(row.task, row.field)
    return
  }
  ctx.db.prepare(`
    INSERT OR REPLACE INTO sync_state (
      task_id, field, issue_id, confirmed_value, pending_value, sent_at,
      superseded_value, superseded_sent_at, last_error, updated_at
    ) VALUES (
      @task_id, @field, @issue_id, @confirmed_value, @pending_value, @sent_at,
      @superseded_value, @superseded_sent_at, @last_error, @updated_at
    )
  `).run(previous)
}

function canSend(ctx, row, previous) {
  return locked(ctx, () => {
    if (!targetChanged(ctx, row)) return true
    restoreUnsent(ctx, row, previous)
    return false
  }, true)
}

export async function sendField(ctx, row, state, readBack) {
  beforeSend(ctx)
  ctx.point('before_send')
  // Keep the final target and lease check together, then release the lock before network I/O.
  if (!canSend(ctx, row, state.previous)) return
  let board
  try {
    await ctx.client.writeSyncField(row.issueId, row.field, row.target)
    ctx.point('after_send')
    ctx.point('before_readback')
    board = await readBack()
    ctx.point('after_readback')
  } catch (error) {
    recordError(ctx, row, state, error)
    throw error
  }
  if (board !== row.target) {
    recordError(ctx, row, state, new SyncError('readback_mismatch', '读回不一致'))
    return
  }
  confirmReadback(ctx, row, state)
}
