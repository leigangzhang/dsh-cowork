import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { cleanedGitEnv } from '../plan/check.mjs'
import { mainCheckoutRoot } from '../plan/cli-write.mjs'
import { nowIso } from '../plan/lease.mjs'
import { openCurrentReadOnlyStore, openStore, runWriteTransaction } from '../plan/store.mjs'
import { assertPlanSnapshotCurrent, PlanWriteError, requireExistingStore, requireHeldLease } from '../plan/write.mjs'
import { SyncError } from './sync-rules.mjs'
import { queryLocalState } from './sync-targets.mjs'

const TTL = 60_000
const REQUEST_MS = 15_000

// The ordinary read resolver falls back to cwd on a Git error. A writer needs positive proof.
export function checkoutRoot(root, io) {
  if (io.resolveCheckoutRoot && io.resolveCheckoutRoot !== mainCheckoutRoot) return realpathSync(io.resolveCheckoutRoot(root))
  const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
    cwd: root, env: cleanedGitEnv(process.env), encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
  const dir = resolve(root, common)
  const main = dirname(dir)
  if (dir !== join(main, '.git')) throw new SyncError('checkout', '无法确认主检出目录')
  return realpathSync(main)
}

function checkPlan(db, ctx) {
  const now = nowIso(ctx.io.clock)
  const { planSession: session, planGeneration: generation, key } = ctx.options
  try {
    assertPlanSnapshotCurrent(db, key, ctx.snapshot)
    return requireHeldLease(db, { leaseKey: 'plan', session, generation, now })
  } catch (error) {
    if (!(error instanceof PlanWriteError)) throw error
    throw new SyncError(error.code, error.message)
  }
}

function openWriter(ctx) {
  const { dbPath } = ctx
  try {
    requireExistingStore(dbPath)
  } catch (error) {
    if (!(error instanceof PlanWriteError)) throw error
    throw new SyncError(error.code, error.message)
  }
  if (realpathSync(dbPath) !== resolve(dbPath)) throw new SyncError('checkout', '拒绝通过符号链接写入运行库')
  const reader = openCurrentReadOnlyStore(dbPath)
  try {
    checkPlan(reader, ctx)
  } finally {
    reader.close()
  }
  return openStore(dbPath)
}

function claim(ctx) {
  const { db, token, options, now } = ctx
  runWriteTransaction(db, () => {
    checkPlan(db, ctx)
    const at = now()
    const active = db.prepare('SELECT expires_at FROM sync_run WHERE id = 1').get()
    if (active && active.expires_at > at) throw new SyncError('busy', '该 Plan 正在同步')
    db.prepare('INSERT OR REPLACE INTO sync_run VALUES (1, ?, ?, ?, ?, ?, ?)').run(
      options.planSession, options.planGeneration, token, at, at + TTL, at,
    )
  })
}

function guard(ctx, sending = false) {
  const { db, token, now } = ctx
  const lease = checkPlan(db, ctx)
  const run = db.prepare('SELECT * FROM sync_run WHERE id = 1 AND token = ?').get(token)
  const at = now()
  if (!run || run.expires_at <= at || run.updated_at > at ||
      run.plan_generation !== lease.generation || run.plan_session !== lease.holder_session) {
    throw new SyncError('lost_run', '同步租约已失效或时钟回拨')
  }
  if (sending && Math.min(run.expires_at, Date.parse(lease.expires_at)) - at < REQUEST_MS) {
    throw new SyncError('short_lease', '剩余租期不足一次请求')
  }
  return { at, expiresAt: run.expires_at }
}

export function locked(ctx, work, sending = false) {
  return runWriteTransaction(ctx.db, () => work(guard(ctx, sending).at))
}

export function currentTargets(ctx) {
  return queryLocalState(ctx.db, ctx.snapshot, ctx.mapping, ctx.root).targetsByTask
}

export function save(ctx, row, state, at) {
  const { task, field, issueId } = row
  const { confirmed, pending, sentAt, superseded, supersededAt, lastError } = state
  ctx.db.prepare('INSERT OR REPLACE INTO sync_state VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    task, field, String(issueId), confirmed, pending, sentAt, superseded, supersededAt, lastError, at,
  )
}

export function renew(ctx, at) {
  ctx.point('renew')
  ctx.db.prepare('UPDATE sync_run SET expires_at = ?, updated_at = ? WHERE token = ?').run(at + TTL, at, ctx.token)
}

export function beforeRead(ctx) {
  runWriteTransaction(ctx.db, () => {
    const { at, expiresAt } = guard(ctx)
    if (expiresAt - at <= TTL / 2) renew(ctx, at)
  })
}

export function beforeSend(ctx) {
  ctx.point('before_guard')
  locked(ctx, () => {}, true)
  ctx.point('after_guard')
}

function release(ctx) {
  ctx.point('release')
  locked(ctx, () => ctx.db.prepare('DELETE FROM sync_run WHERE token = ?').run(ctx.token))
}

export async function withRun(ctx, execute) {
  ctx.now = () => Date.parse(nowIso(ctx.io.clock))
  ctx.point = ctx.io.checkpoint ?? (() => {})
  ctx.token = randomUUID()
  ctx.db = openWriter(ctx)
  try {
    claim(ctx)
    let failure
    try {
      await execute()
    } catch (error) {
      failure = error
    }
    try {
      release(ctx)
    } catch (error) {
      if (!failure) throw error
      failure.secondary ??= error
    }
    if (failure) throw failure
  } finally {
    ctx.db.close()
  }
}
