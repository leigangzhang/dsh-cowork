/**
 * Pure sync preview rules, value normalization and PT date formatting.
 *
 * `decideSyncField` mirrors the design decision table in order. It performs no
 * IO and is reused by the later apply implementation. `boardValueOf` reads the
 * normalized board value for one syncable field and fails on unknown shapes.
 */
export const SYNC_FIELDS = Object.freeze([
  'column', 'base_sha', 'head_sha', 'pr', 'exec_session', 'branch', 'review', 'startDate', 'dueDate',
])
export const FIELD_TYPES = Object.freeze({
  branch: 'text',
  worktree: 'text',
  base_sha: 'text',
  head_sha: 'text',
  pr: 'url',
  exec_session: 'text',
  review: 'text',
  sensitivity: 'select',
  paths: 'text',
  resources: 'multi_select',
})
export const COLUMN_STATE_TYPES = Object.freeze({
  draft: 'backlog',
  ready: 'unstarted',
  inflight: 'started',
  finish: 'completed',
  archived: 'completed',
})
const PT_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
})
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u

export class SyncError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'SyncError'
    this.code = code
  }
}

function nullable(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'string') throw new SyncError('invalid_value', `期望字符串或空值，得到 ${typeof value}`)
  return value
}

function pendingValue({ pending, sentAt }) {
  if (sentAt === null || sentAt === undefined) return null
  return nullable(pending)
}

function result(action, reason) {
  return { action, reason }
}

function isFinishRegression(field, board, target, finishColumn) {
  return field === 'column' && finishColumn !== null && finishColumn !== undefined &&
    board === finishColumn && target !== board
}

/**
 * Decide one field action by matching the decision table top to bottom.
 * Archived issues and missing targets skip before any drift checks.
 */
export function decideSyncField(input) {
  const { field, board, target, finishColumn = null, archived = false } = input
  if (archived) return result('skip', 'archived')
  if (target === null || target === undefined) return result('skip', 'no_target')
  if (isFinishRegression(field, board, target, finishColumn)) {
    return result('drift', 'finish_regression')
  }
  return decideValue(board, target, nullable(input.confirmed), pendingValue(input))
}

function decideValue(board, target, c, w) {
  if (board === target) {
    return result('confirm', w !== null && w !== target ? 'confirm_supersede' : 'already_equal')
  }
  if (board === c) return result('write', c === null ? 'first_write' : 'confirmed_baseline')
  if (w !== null && board === w) return result('write', 'pending_confirmed')
  return result('drift', 'unexpected_board')
}

/**
 * Reference value for an archived issue's read-only comparison. Returns null
 * when the row has neither a confirmed value nor a pending/superseded value
 * with a current local target.
 */
function archivedReference(input) {
  const c = nullable(input.confirmed)
  if (c !== null) return { value: c, basis: 'confirmed' }
  const t = nullable(input.target)
  if (t === null) return null
  const superseded = nullable(input.superseded)
  if (pendingValue(input) !== null || superseded !== null) return { value: t, basis: 'target' }
  return null
}

export function archivedMismatch(input) {
  const reference = archivedReference(input)
  if (reference === null || input.board === reference.value) return null
  return { board: input.board, reference: reference.value, basis: reference.basis }
}

export function canArchive(fields) {
  return fields.every(({ field, board, target }) => field === 'column' || target === null || board === target)
}

function validTimestampComponents(raw) {
  const match = ISO_INSTANT.exec(raw)
  if (match === null) return false
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number)
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false
  if (day < 1) return false
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return day <= maxDay && Number.isFinite(Date.parse(raw))
}

export function ptDate(raw) {
  if (typeof raw !== 'string' || !validTimestampComponents(raw)) {
    throw new SyncError('invalid_date', `时间戳无效：${String(raw)}`)
  }
  const ms = Date.parse(raw)
  const parts = Object.fromEntries(PT_FORMAT.formatToParts(new Date(ms)).map((part) => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

function isIsoDate(raw) {
  if (typeof raw !== 'string') return false
  const match = ISO_DATE.exec(raw)
  if (match === null) return false
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const probe = new Date(Date.UTC(year, month - 1, day))
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
}

function optionalDate(raw, field) {
  const value = nullable(raw)
  if (value === null) return null
  if (!isIsoDate(value)) throw new SyncError('invalid_date', `${field} 日期无效：${value}`)
  return value
}

function boardColumnValue(issue, mapping) {
  const id = issue.columnId
  if (!Number.isSafeInteger(id)) throw new SyncError('invalid_board_column', '看板列 id 无效')
  const known = Object.values(mapping.columns).some((column) => column.id === id)
  if (!known) throw new SyncError('unknown_column', `看板列 ${String(id)} 不在 mapping.json 中`)
  return String(id)
}

function boardFieldValue(field, issue, mapping) {
  const fieldId = mapping.fields[field]
  const rows = issue.fields
  if (!Array.isArray(rows)) throw new SyncError('invalid_board_value', 'issue 缺少字段列表')
  const matches = rows.filter((item) => String(item?.fieldId) === String(fieldId))
  if (matches.length === 0) {
    throw new SyncError('field_definition_mismatch', `issue ${issue.id} 缺少字段 ${field}`)
  }
  const [row] = matches
  if (matches.length !== 1 || row.fieldId !== fieldId) {
    throw new SyncError('invalid_board_value', `${field} 字段重复或 id 无效`)
  }
  if (row.name !== field || row.fieldType !== FIELD_TYPES[field]) {
    throw new SyncError('field_definition_mismatch', `issue ${String(issue.id)} 字段 ${field} 的定义与 mapping 不符`)
  }
  return nullable(row.value)
}

/** Read one normalized board value; unknown columns, dates or shapes fail. */
export function boardValueOf(field, issue, mapping) {
  if (field === 'column') return boardColumnValue(issue, mapping)
  if (field === 'startDate' || field === 'dueDate') return optionalDate(issue[field], field)
  if (!SYNC_FIELDS.includes(field)) throw new SyncError('unknown_field', '字段不在同步范围内')
  return boardFieldValue(field, issue, mapping)
}

/** Normalize a review row into the single-line board representation. */
export function formatReview(row) {
  const model = String(row.model).replace(/\r\n|\r|\n/gu, ' ')
  const parts = [String(row.verdict), model, ptDate(row.reviewed_at)]
  if (row.review_url !== null && row.review_url !== undefined && row.review_url !== '') {
    parts.push(String(row.review_url).replace(/\r\n|\r|\n/gu, ' '))
  }
  return parts.join(' · ')
}
