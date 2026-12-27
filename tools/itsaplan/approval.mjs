/**
 * Evaluate Task approval from an ItsaPlan issue activity feed.
 *
 * Only a configured approver account's comments count. The comment body's trimmed
 * first line is exactly 批准, 批准 <12 位指纹>, or 撤回批准; an edited comment takes
 * its editedAt as the effective time. A fingerprinted approval verifies the
 * current content instead of requiring the activity history to match.
 *
 * A plain 批准 requires the activity history to replay to the current state. A
 * title or dependency change after it invalidates it, as does a later created
 * record with different content. ItsaPlan's description and sensitivity records
 * carry no previous value, so any such record after a plain approval returns
 * "无法确认，需要重新批准" even when the block or value looks unchanged; a
 * description edit outside the block therefore costs a fresh approval. Title
 * records must carry a `from` value matching the replayed title; a missing or
 * mismatched `from` is ignored before a later approval, which supersedes it.
 *
 * Not every issue edit is logged by ItsaPlan (attachment embed removal, git issue
 * sync description rewrites, cascading link deletes, comment deletion). The
 * activity feed is therefore replayed into recorded final values and compared
 * with the issue's current state; a mismatch, missing history, or deletion after
 * approval returns "无法确认，需要重新批准" instead of treating the issue as
 * unchanged.
 */
import { createHash } from 'node:crypto'
import { canonicalJson, compareCodePoints } from '../plan/snapshot.mjs'
import { parsePlanTaskBlock } from './plan-task.mjs'

export const APPROVE_LINE = '批准'
export const WITHDRAW_LINE = '撤回批准'
export const UNCONFIRMED_REASON = '无法确认，需要重新批准'
const FINGERPRINT_LENGTH = 12
const FINGERPRINT_APPROVE = /^批准 ([0-9a-f]{12})$/u
const UNKNOWN_BLOCK = Symbol('unknown block')
const BLOCK_LABEL = 'plan-task 块'

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function issue(code, message, path = '$') {
  return { severity: 'warning', code, path, message }
}

function effectiveStamp(item) {
  if (item.kind === 'comment' && typeof item.editedAt === 'string' && item.editedAt !== '') {
    return item.editedAt
  }
  return item.createdAt
}

function parseTimestamp(value) {
  if (typeof value !== 'string') return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function comparableId(id) {
  const numeric = Number(id)
  return Number.isFinite(numeric) ? numeric : null
}

function compareRecords(left, right) {
  if (left.ms !== right.ms) return left.ms - right.ms
  if (left.numericId !== null && right.numericId !== null && left.numericId !== right.numericId) {
    return left.numericId - right.numericId
  }
  const leftId = String(left.item.id ?? '')
  const rightId = String(right.item.id ?? '')
  if (leftId !== rightId) return leftId < rightId ? -1 : 1
  return left.index - right.index
}

function orderedRecords(records) {
  const list = Array.isArray(records) ? records : []
  const result = []
  for (const [index, item] of list.entries()) {
    if (!isPlainObject(item)) continue
    const stamps = effectiveStamp(item)
    const ms = parseTimestamp(stamps)
    if (ms === null) return { ok: false, records: [] }
    result.push({
      item,
      index,
      ms,
      at: new Date(ms).toISOString(),
      numericId: comparableId(item.id),
    })
  }
  result.sort(compareRecords)
  return { ok: true, records: result }
}

function actionOfComment(item, approverId) {
  if (item.kind !== 'comment' || item.actorUserId !== approverId) return null
  if (typeof item.body !== 'string') return null
  const trimmed = item.body.trim()
  if (trimmed === '') return null
  const firstLine = trimmed.split(/\r?\n|\r/u)[0]
  if (firstLine === APPROVE_LINE) return { action: 'approve', kind: 'plain', fingerprint: null }
  if (firstLine === WITHDRAW_LINE) return { action: 'withdraw', kind: null, fingerprint: null }
  const matched = FINGERPRINT_APPROVE.exec(firstLine)
  if (matched === null) return null
  return { action: 'approve', kind: 'fingerprint', fingerprint: matched[1] }
}

function textSideValue(side) {
  if (typeof side === 'string') return side
  if (isPlainObject(side) && typeof side.value === 'string') return side.value
  return null
}

function payloadOf(item) {
  return isPlainObject(item.payload) ? item.payload : null
}

function blockFingerprint(description) {
  const parsed = parsePlanTaskBlock(description)
  if (parsed.ok) return canonicalJson(parsed.block)
  const codes = parsed.issues.map((found) => found.code).sort().join(',')
  return `invalid:${codes}`
}

function idKey(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value !== '') return value
  return null
}

function createState() {
  return {
    createdSeen: false,
    title: null,
    block: UNKNOWN_BLOCK,
    dependencies: new Set(),
    sensitivity: null,
    afterApproval: false,
    enforceTitleFrom: false,
    changes: new Set(),
  }
}

function applyCreated(state, item) {
  const payload = payloadOf(item)
  const title = payload === null ? null : textSideValue(payload.title)
  const description = payload === null ? null : textSideValue(payload.description)
  if (title === null || description === null) return '无法读取 created 记录'
  const block = blockFingerprint(description)
  if (state.afterApproval && state.createdSeen) {
    if (state.title !== title) state.changes.add('标题')
    if (state.block !== block) state.changes.add(BLOCK_LABEL)
  }
  state.createdSeen = true
  state.title = title
  state.block = block
  state.dependencies = new Set()
  state.sensitivity = null
  return null
}

function applyTitle(state, item) {
  if (!state.createdSeen) return '活动记录缺少 created 记录'
  const payload = payloadOf(item)
  const next = payload === null ? null : textSideValue(payload.to)
  if (next === null) return '无法读取标题改动记录'
  if (state.enforceTitleFrom) {
    const previous = payload === null ? null : textSideValue(payload.from)
    if (previous !== state.title) return '标题记录的 from 与重放标题不一致'
  }
  if (state.afterApproval && state.title !== next) state.changes.add('标题')
  state.title = next
  return null
}

function applyDescription(state, item) {
  if (!state.createdSeen) return '活动记录缺少 created 记录'
  if (state.afterApproval) return '批准后存在描述改动记录，无法确认审批历史'
  const payload = payloadOf(item)
  const description = payload === null ? null : textSideValue(payload.to)
  if (description === null) return '无法读取描述改动的新文本'
  state.block = blockFingerprint(description)
  return null
}

function dependencyTarget(item) {
  const payload = payloadOf(item)
  if (payload === null) return { problem: '无法识别依赖链接改动记录' }
  const subject = payload.subject
  if (!isPlainObject(subject) || typeof subject.value !== 'string') {
    return { problem: '无法识别依赖链接改动记录' }
  }
  if (subject.value !== 'blocked_by') return { ignored: true }
  const target = isPlainObject(payload.to) ? idKey(payload.to.id) : null
  if (target === null) return { problem: '无法读取依赖链接改动记录' }
  return { target }
}

function applyLink(state, item) {
  if (!state.createdSeen) return '活动记录缺少 created 记录'
  const parsed = dependencyTarget(item)
  if (parsed.problem !== undefined) return parsed.problem
  if (parsed.ignored) return null
  if (item.action === 'link_add') state.dependencies.add(parsed.target)
  else state.dependencies.delete(parsed.target)
  if (state.afterApproval) state.changes.add('依赖')
  return null
}

function sensitivityValue(to) {
  if (!isPlainObject(to) || !Object.hasOwn(to, 'id')) return { problem: '无法读取 sensitivity 改动记录' }
  const value = idKey(to.id)
  if (value === null) return { problem: '无法读取 sensitivity 改动记录' }
  return { value }
}

function sensitivityEvent(item) {
  const payload = payloadOf(item)
  const subject = payload?.subject
  if (!isPlainObject(subject) || !Object.hasOwn(subject, 'id')) return { problem: '无法识别字段改动记录' }
  if (subject.id !== item.sensitivityFieldId) return { ignored: true }
  if (!Object.hasOwn(payload, 'to') || payload.to === undefined) return { value: null }
  return sensitivityValue(payload.to)
}

function applyField(state, item, mapping) {
  if (!state.createdSeen) return '活动记录缺少 created 记录'
  const event = sensitivityEvent({ ...item, sensitivityFieldId: mapping.fields.sensitivity })
  if (event.problem !== undefined) return event.problem
  if (event.ignored) return null
  if (state.afterApproval) return '批准后存在 sensitivity 改动记录，无法确认审批历史'
  state.sensitivity = event.value
  return null
}

const ACTIVITY_HANDLERS = {
  created: applyCreated,
  title: applyTitle,
  description: applyDescription,
  link_add: applyLink,
  link_remove: applyLink,
  field: (state, item, mapping) => applyField(state, item, mapping),
}

function applyActivity(state, item, mapping) {
  const action = item.action
  if (typeof action !== 'string' || action === '') return null
  if (action === 'comment_deleted') {
    return state.afterApproval ? '批准后存在评论删除记录，无法确认审批历史' : null
  }
  const handler = Object.hasOwn(ACTIVITY_HANDLERS, action) ? ACTIVITY_HANDLERS[action] : null
  return handler === null ? null : handler(state, item, mapping)
}

function latestApproval(sorted, approverId) {
  let latest = { approvalIndex: -1, approvalAction: null, approvalKind: null, approvalFingerprint: null }
  for (let index = 0; index < sorted.length; index += 1) {
    const parsed = actionOfComment(sorted[index].item, approverId)
    if (parsed === null) continue
    latest = {
      approvalIndex: index,
      approvalAction: parsed.action,
      approvalKind: parsed.kind,
      approvalFingerprint: parsed.fingerprint,
    }
  }
  return latest
}

function replayRecords(sorted, approvalIndex, mapping) {
  const state = createState()
  for (const [index, entry] of sorted.entries()) {
    state.afterApproval = approvalIndex !== -1 && index > approvalIndex
    state.enforceTitleFrom = approvalIndex === -1 || index > approvalIndex
    const problem = applyActivity(state, entry.item, mapping)
    if (problem !== null) return { problem, state }
  }
  if (!state.createdSeen) return { problem: '活动记录缺少 created 记录', state }
  return { problem: null, state }
}

function currentSensitivity(issue, mapping) {
  const rows = Array.isArray(issue.fields) ? issue.fields : issue.fieldValues
  if (!Array.isArray(rows)) return { problem: '当前 issue 缺少 sensitivity 字段' }
  const row = rows.find((entry) => isPlainObject(entry) && entry.fieldId === mapping.fields.sensitivity)
  if (row === undefined || !Array.isArray(row.optionIds)) {
    return { problem: '当前 issue 缺少 sensitivity 字段' }
  }
  if (row.optionIds.length > 1) return { problem: '当前 issue sensitivity 字段不是单选项' }
  return { value: row.optionIds.length === 0 ? null : idKey(row.optionIds[0]) }
}

function currentDependencies(issue) {
  if (!Array.isArray(issue.links)) return { problem: '当前 issue 缺少链接' }
  const dependencies = new Set()
  for (const link of issue.links) {
    if (!isPlainObject(link) || link.kind !== 'blocks' || link.direction !== 'inward') continue
    const target = idKey(link.issue?.id)
    if (target === null) return { problem: '当前 issue 的依赖链接不完整' }
    dependencies.add(target)
  }
  return { dependencies }
}

function currentState(issue, mapping) {
  if (!isPlainObject(issue)) return { problem: '缺少当前 issue 状态' }
  if (typeof issue.description !== 'string') return { problem: '当前 issue 缺少描述' }
  if (typeof issue.title !== 'string') return { problem: '当前 issue 缺少标题' }
  const links = currentDependencies(issue)
  if (links.problem !== undefined) return { problem: links.problem }
  const sensitivity = currentSensitivity(issue, mapping)
  if (sensitivity.problem !== undefined) return { problem: sensitivity.problem }
  return {
    block: blockFingerprint(issue.description),
    title: issue.title,
    dependencies: links.dependencies,
    sensitivity: sensitivity.value,
  }
}

function stateFingerprint(state) {
  const payload = {
    block: state.block,
    title: state.title,
    dependencies: [...state.dependencies].sort(compareCodePoints),
    sensitivity: state.sensitivity,
  }
  return createHash('sha256').update(canonicalJson(payload)).digest('hex').slice(0, FINGERPRINT_LENGTH)
}

/**
 * Compute the 12-character approval fingerprint of an issue's current content.
 *
 * @param {object} issue Current issue detail.
 * @param {object} mapping Validated ItsaPlan mapping.
 * @returns {string | null} Fingerprint, or null when the current state is unreadable.
 */
export function approvalFingerprint(issue, mapping) {
  const current = currentState(issue, mapping)
  if (current.problem !== undefined) return null
  return stateFingerprint(current)
}

function sameIds(left, right) {
  if (left.size !== right.size) return false
  for (const value of left) if (!right.has(value)) return false
  return true
}

function stateDifferences(state, current) {
  const differences = []
  if (state.block !== current.block) differences.push(BLOCK_LABEL)
  if (state.title !== current.title) differences.push('标题')
  if (!sameIds(state.dependencies, current.dependencies)) differences.push('依赖')
  if (state.sensitivity !== current.sensitivity) differences.push('sensitivity')
  return differences
}

function approvalRecord(action, entry, approverId) {
  const base = `ItsaPlan 评论 #${String(entry.item.id ?? '?')}`
  if (action.action === 'withdraw') {
    return { decision: 'rejected', by: approverId, at: entry.at, note: `${base}：${WITHDRAW_LINE}` }
  }
  if (action.kind === 'fingerprint') {
    return { decision: 'approved', by: approverId, at: entry.at, note: `${base}：指纹批准 ${action.fingerprint}` }
  }
  return { decision: 'approved', by: approverId, at: entry.at, note: `${base}：普通批准` }
}

function unconfirmed(detail, issues = [], fingerprint = null) {
  const hint = fingerprint === null ? '' : `\n请用评论第一行重新批准：\n批准 ${fingerprint}`
  const message = `${UNCONFIRMED_REASON}：${detail}${hint}`
  return {
    ok: true,
    status: 'unconfirmed',
    approval: null,
    reason: message,
    issues: [issue('approval_unconfirmed', message), ...issues],
  }
}

function approvalInput(mapping, records, options) {
  if (!isPlainObject(mapping) || !isPlainObject(mapping.fields)) {
    return {
      result: {
        ok: false,
        status: 'unconfirmed',
        approval: null,
        reason: `${UNCONFIRMED_REASON}：mapping 无效`,
        issues: [issue('invalid_mapping', 'mapping 缺少 fields')],
      },
    }
  }
  const current = currentState(options.issue, mapping)
  const fingerprint = current.problem === undefined ? stateFingerprint(current) : null
  if (options.complete === false) {
    return { result: unconfirmed('活动记录不完整', [issue('incomplete_feed', '活动记录不完整')], fingerprint) }
  }
  const approverId = mapping.approverUserId
  if (typeof approverId !== 'string' || approverId.trim() === '') {
    return { result: unconfirmed('mapping 未配置 approverUserId', [], fingerprint) }
  }
  const ordered = orderedRecords(records)
  if (!ordered.ok) {
    return {
      result: unconfirmed(
        '活动记录缺少有效时间',
        [issue('invalid_record_time', '活动记录缺少有效时间')],
        fingerprint,
      ),
    }
  }
  if (current.problem !== undefined) return { result: unconfirmed(current.problem) }
  return { approverId, sorted: ordered.records, current, fingerprint }
}

function invalidatedApproval(state) {
  const detail = [...state.changes].sort().join('、')
  return {
    ok: true,
    status: 'invalidated',
    approval: null,
    reason: `批准后发生变化，需要重新批准：${detail}`,
    issues: [issue('approval_invalidated', `批准后发生变化：${detail}`)],
  }
}

function noneResult() {
  return {
    ok: true,
    status: 'none',
    approval: null,
    reason: '没有批准人发出的有效批准或撤回批准评论',
    issues: [],
  }
}

function withdrawnResult(winner, approverId) {
  return {
    ok: true,
    status: 'withdrawn',
    approval: approvalRecord({ action: 'withdraw', kind: null, fingerprint: null }, winner, approverId),
    reason: '批准已撤回',
    issues: [],
  }
}

function hasCommentDeletedAfter(sorted, approvalIndex) {
  if (approvalIndex === -1) return false
  for (let index = approvalIndex + 1; index < sorted.length; index += 1) {
    if (sorted[index].item.action === 'comment_deleted') return true
  }
  return false
}

function approvedResult(action, winner, approverId) {
  return {
    ok: true,
    status: 'approved',
    approval: approvalRecord(action, winner, approverId),
    reason: null,
    issues: [],
  }
}

function fingerprintInvalidated(action, currentFingerprint) {
  const reason = `批准指纹 ${action.fingerprint} 与当前内容指纹 ${currentFingerprint} 不一致，内容已变，需要重新批准`
  return {
    ok: true,
    status: 'invalidated',
    approval: null,
    reason,
    issues: [issue('approval_invalidated', reason)],
  }
}

/**
 * Evaluate approval from one issue's activity feed records.
 *
 * @param {object[]} records FeedItemRow-like records from GET /issues/:id/feed.
 * @param {{ mapping: object, issue: object, complete?: boolean }} options
 *   Mapping, the issue's current detail (description, title, links, fields), and
 *   whether the feed covers the whole history (false forces unconfirmed).
 * @returns {{ ok: boolean, status: string, approval: object | null, reason: string | null, issues: object[] }}
 *   `status` is `approved`, `withdrawn`, `invalidated`, `none`, or `unconfirmed`;
 *   a fingerprinted approval never matches history and instead compares the
 *   current content fingerprint. Unconfirmed reasons include a copyable
 *   `批准 <指纹>` line whenever the current state is readable.
 */
function evaluatePlainApproval({
  sorted,
  approvalIndex,
  current,
  mapping,
  fingerprint,
  approverId,
  action,
}) {
  const replay = replayRecords(sorted, approvalIndex, mapping)
  if (replay.problem !== null) {
    return unconfirmed(replay.problem, [issue('history_problem', replay.problem)], fingerprint)
  }
  const differences = stateDifferences(replay.state, current)
  if (differences.length > 0) {
    return unconfirmed(
      `活动记录与当前 issue 不一致：${differences.join('、')}`,
      [issue('state_mismatch', differences.join('、'))],
      fingerprint,
    )
  }
  if (approvalIndex === -1) return noneResult()
  if (replay.state.changes.size > 0) return invalidatedApproval(replay.state)
  return approvedResult(action, sorted[approvalIndex], approverId)
}

export function evaluateApproval(records, options = {}) {
  const input = approvalInput(options.mapping, records, options)
  if (input.result !== undefined) return input.result
  const { approverId, sorted, current, fingerprint } = input
  const latest = latestApproval(sorted, approverId)
  const { approvalIndex, approvalAction, approvalKind, approvalFingerprint: commentFingerprint } = latest
  if (hasCommentDeletedAfter(sorted, approvalIndex)) {
    return unconfirmed(
      '批准后存在评论删除记录，无法确认审批历史',
      [issue('comment_deleted_after_approval', '批准后存在评论删除记录')],
      fingerprint,
    )
  }
  if (approvalAction === 'withdraw') return withdrawnResult(sorted[approvalIndex], approverId)
  const action = { action: approvalAction, kind: approvalKind, fingerprint: commentFingerprint }
  if (approvalAction === 'approve' && approvalKind === 'fingerprint') {
    if (commentFingerprint !== fingerprint) return fingerprintInvalidated(action, fingerprint)
    return approvedResult(action, sorted[approvalIndex], approverId)
  }
  return evaluatePlainApproval({
    sorted,
    approvalIndex,
    current,
    mapping: options.mapping,
    fingerprint,
    approverId,
    action,
  })
}
