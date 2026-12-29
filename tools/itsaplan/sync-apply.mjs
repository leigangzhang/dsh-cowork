import { setTimeout as wait } from 'node:timers/promises'
import { ItsaPlanError } from './client.mjs'
import { failField, prepare, remaining, sendField } from './sync-field.mjs'
import { parsePlanTaskBlock } from './plan-task.mjs'
import { canArchive, SyncError } from './sync-rules.mjs'
import { beforeRead } from './sync-store.mjs'
import { isArchivedIssue, validateIssueIdentity, validateProjectSetup } from './sync-validation.mjs'

function sameIssue(ctx, row, issue, readback) {
  const { mapping, issues } = ctx
  const original = issues.get(row.task)
  const { ok, block } = parsePlanTaskBlock(issue.description)
  const archiving = readback && row.field === 'column' && row.target === String(mapping.columns.archived.id)
  return ok && block.key === row.task && issue.id === original.id && issue.identifier === original.identifier &&
    (archiving || isArchivedIssue(issue, mapping) === isArchivedIssue(original, mapping))
}

async function reread(ctx, row, readback = false) {
  const { client, mapping, plan } = ctx
  try {
    validateProjectSetup(await client.getProject(mapping.project.key), mapping)
  } catch (error) {
    if (error instanceof ItsaPlanError) error.projectFailure = true
    throw error
  }
  ctx.point('before_get')
  const issue = await client.getIssue(row.issueId).catch((error) => {
    if (error.status === 404) throw new SyncError('issue_changed', 'issue 已消失，停止该任务')
    throw error
  })
  ctx.point('after_get')
  try {
    validateIssueIdentity(issue, mapping, plan)
    if (sameIssue(ctx, row, issue, readback)) return ctx.compare(row.task, issue)
  } catch (error) {
    if (!(error instanceof SyncError) || error.code !== 'identity_mismatch') throw error
  }
  throw new SyncError('issue_changed', 'issue 身份或归档状态变化，停止该任务')
}

function authorize(row, fresh) {
  const forced = row.forced
  const previous = row.board
  Object.assign(row, fresh)
  row.forced = forced && fresh.forced
  if (!forced || previous === fresh.board) return
  row.action = 'drift'
  row.reason = 'force_changed'
  row.previous = previous
  row.forced = false
}

async function decide(ctx, row) {
  const original = { ...row }
  for (;;) {
    const fields = await reread(ctx, row)
    const fresh = fields.find((item) => item.field === row.field)
    authorize(row, fresh)
    if (row.action === 'drift' && row.forced) row.action = 'write'
    if (row.action !== 'write') return fields
    const now = ctx.now()
    if (row.sentAt > now) throw new SyncError('clock_regressed', '旧请求发送时间在未来，时钟异常')
    const delay = remaining(row, now)
    if (delay <= 0) return fields
    beforeRead(ctx)
    await (ctx.io.sleep ?? wait)(delay)
    Object.assign(row, original)
  }
}

function blockedArchive(ctx, row, fresh, rows) {
  if (row.field !== 'column' || row.target !== String(ctx.mapping.columns.archived.id)) return false
  if (canArchive(fresh) && rows.every((item) => item.field === 'column' || item.target === null ||
      ['written', 'confirm'].includes(item.action))) return false
  reportArchiveChanges(rows, fresh)
  failField(row, '非列字段尚未全部确认，停止归档')
  return true
}

function reportArchiveChanges(rows, fresh) {
  for (const item of fresh) {
    if (item.field === 'column' || item.target === null || item.board === item.target) continue
    const previous = rows.find((entry) => entry.field === item.field)
    if (['confirm', 'written'].includes(previous.action)) {
      previous.board = item.board
      previous.reason = item.reason
      failField(previous, '归档前重读发现非列字段变化')
    }
  }
}

async function applyField(ctx, row, rows) {
  if (row.action === 'skip') return
  const fresh = await decide(ctx, row)
  if (row.action === 'drift' || blockedArchive(ctx, row, fresh, rows)) return
  const state = prepare(ctx, row)
  if (state === null || row.action === 'confirm') return
  await sendField(ctx, row, state, async () => {
    const fields = await reread(ctx, row, true)
    return fields.find((item) => item.field === row.field).board
  })
}

function errorScope(error) {
  if (error.projectFailure) return 'stop'
  if (error.code === 'issue_changed' || error.status === 409) return 'task'
  if (error instanceof ItsaPlanError && [400, 404, 422].includes(error.status)) return 'field'
  return 'stop'
}

async function applyTask(ctx, rows) {
  const column = rows.find((row) => row.field === 'column')
  const order = [...rows.filter((row) => row !== column), column]
  for (const row of order) {
    try {
      await applyField(ctx, row, rows)
    } catch (error) {
      const scope = errorScope(error)
      if (scope === 'stop') throw error
      failField(row, error.message)
      if (scope === 'task') return
    }
  }
}

export async function applyChanges(ctx) {
  for (const task of ctx.issues.keys()) {
    await applyTask(ctx, ctx.fields.filter((row) => row.task === task))
  }
}
