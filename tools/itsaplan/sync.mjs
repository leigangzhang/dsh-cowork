// Read the complete local and remote task sets before emitting a preview.
import { runtimeDbPath } from '../plan/cli-write.mjs'
import { createItsaPlanClient, ItsaPlanError } from './client.mjs'
import { loadExistingSnapshot } from './export.mjs'
import { loadMapping } from './mapping.mjs'
import { parsePlanTaskBlock } from './plan-task.mjs'
import { archivedMismatch, boardValueOf, canArchive, decideSyncField, SyncError } from './sync-rules.mjs'
import { readLocalTargets } from './sync-targets.mjs'
import { isArchivedIssue, validateIssueIdentity, validateProjectSetup } from './sync-validation.mjs'

function localState(root, key, io) {
  const { ok, value: mapping } = loadMapping()
  if (!ok || !Object.hasOwn(mapping.plans, key)) throw new SyncError('invalid_mapping', '无法匹配 Plan 与 mapping.json')
  const plan = mapping.plans[key]
  const { snapshot } = loadExistingSnapshot(root, key)
  if (snapshot === null) throw new SyncError('invalid_snapshot', '快照缺失或无效')
  const { source } = snapshot
  if (source.project !== mapping.project.key || source.initiativeId !== plan.initiativeId || source.documentId !== plan.documentId) {
    throw new SyncError('identity_mismatch', '快照来源与 mapping.json 不一致')
  }
  const dbPath = runtimeDbPath(root, key, null, io.resolveCheckoutRoot)
  return { mapping, plan, ...readLocalTargets({ root, dbPath, snapshot, mapping }) }
}

function recordIssue(issues, issue, summary) {
  if (issue.id !== summary.id) throw new SyncError('identity_mismatch', 'issue 详情与列表 id 不一致')
  const { ok, block } = parsePlanTaskBlock(issue.description)
  if (!ok) throw new SyncError('invalid_block', `issue ${issue.id} 的 plan-task 块无效`)
  const key = block.key
  if (issues.has(key)) throw new SyncError('duplicate_task', `多个 issue 对应 ${key}`)
  issues.set(key, { ...issue, archived: summary.archived === true || issue.archived === true })
}

async function readIssues(client, { mapping, plan, targetsByTask }) {
  const project = mapping.project.key
  validateProjectSetup(await client.getProject(project), mapping)
  const list = await client.listIssues(project, {
    initiativeId: plan.initiativeId, typeId: mapping.issueTypeId, includeArchived: true, sort: 'created', dir: 'asc',
  })
  const issues = new Map()
  const ids = new Set()
  for (const summary of list) {
    if (!Number.isSafeInteger(summary?.id) || summary.id < 1) throw new SyncError('invalid_issue', 'issue id 无效')
    if (ids.has(summary.id)) throw new SyncError('duplicate_issue', '同一 issue 出现多次')
    ids.add(summary.id)
    const issue = validateIssueIdentity(await client.getIssue(summary.id), mapping, plan)
    recordIssue(issues, issue, summary)
  }
  if (issues.size !== targetsByTask.size || [...targetsByTask.keys()].some((key) => !issues.has(key))) {
    throw new SyncError('task_set_mismatch', '看板与快照 Task 集合不一致')
  }
  return issues
}

function previewField(task, issue, field, target, { mapping, syncRowsByTask }) {
  const row = syncRowsByTask.get(`${task}\u0000${field}`)
  const state = row?.issue_id === String(issue.id) ? row : {}
  const input = {
    field, target, board: boardValueOf(field, issue, mapping), archived: isArchivedIssue(issue, mapping),
    confirmed: state.confirmed_value ?? null, pending: state.pending_value ?? null, sentAt: state.sent_at ?? null,
    superseded: state.superseded_value ?? null, finishColumn: String(mapping.columns.finish.id),
  }
  const decision = decideSyncField(input)
  const mismatch = input.archived ? archivedMismatch(input) : null
  const warning = mismatch === null ? null : { ...mismatch, message: '归档后与上次同步不一致，先取消归档再重跑' }
  return { task, issueId: issue.id, ...input, ...decision, warning }
}

function previewTask(task, issue, local) {
  const rows = [...local.targetsByTask.get(task)].map(([field, target]) => previewField(task, issue, field, target, local))
  const column = rows.find((row) => row.field === 'column')
  if (column.action === 'write' && column.target === String(local.mapping.columns.archived.id) && !canArchive(rows)) {
    column.action = 'skip'
    column.reason = 'archive_unconfirmed'
  }
  return rows
}

const REASONS = {
  archived: '已归档', no_target: '本地无来源', finish_regression: 'Finish 倒退',
  confirm_supersede: '目标已生效，旧请求被取代', already_equal: '已一致',
  confirmed_baseline: '看板与上次确认值一致', first_write: '首次同步且看板为空',
  pending_confirmed: '上次请求已生效', unexpected_board: '看板值与同步记录不符',
  archive_unconfirmed: '非列字段尚未全部确认',
}
const ACTIONS = { write: '将写入', confirm: '确认', skip: '跳过', drift: '漂移' }

function describe(row) {
  const board = JSON.stringify(row.board)
  const values = `${board} → ${JSON.stringify(row.target)}`
  const detail = `${row.task} ${row.field} ${values} ${ACTIONS[row.action]} ${REASONS[row.reason]}`
  if (row.warning === null) return detail
  return `${detail} ${row.warning.message} ${board} ≠ ${JSON.stringify(row.warning.reference)}`
}

function redact(text, key) {
  const safe = text.replace(/(https?:\/\/[^\s"?#]+)\?[^\s"]*/gu, '$1?[已隐藏]')
  if (!key) return safe
  return safe.replaceAll(key, '[已隐藏]').replaceAll(JSON.stringify(key).slice(1, -1), '[已隐藏]')
}

function failure(error) {
  if (error instanceof SyncError) return { exitCode: 1, error: { code: error.code, message: error.message } }
  if (error instanceof ItsaPlanError) {
    const exitCode = error.status >= 400 && error.status < 500 && error.status !== 429 ? 1 : 2
    return { exitCode, error: { code: error.code, message: error.message } }
  }
  return { exitCode: 2, error: { code: 'local_io', message: '无法读取本地快照或运行数据库' } }
}

/** Preview only. Return 1 on drift or inconsistent input, 2 on usage or IO failure. */
export async function runSync(root, { key, json }, io) {
  let result
  try {
    const local = localState(root, key, io)
    const issues = await readIssues(createItsaPlanClient({ env: io.env }), local)
    const fields = [...issues].flatMap(([task, issue]) => previewTask(task, issue, local))
    const exitCode = fields.some((field) => field.action === 'drift') ? 1 : 0
    result = { key, exitCode, fields }
  } catch (error) {
    result = failure(error)
  }
  const text = json ? JSON.stringify(result) : result.error?.message ?? result.fields.map(describe).join('\n')
  const output = result.error && !json ? io.stderr : io.stdout
  output.write(`${redact(text, io.env.ITSAPLAN_API_KEY)}\n`)
  return result.exitCode
}
