/**
 * Evaluate Task approval from an ItsaPlan issue activity feed.
 *
 * Only a configured approver account's comments count. The comment body's trimmed
 * first line is exactly 批准 or 撤回批准; an edited comment takes its editedAt as
 * the effective time. A change to the plan-task block, title, dependencies, or
 * sensitivity after approval invalidates the approval.
 *
 * The change log records all four classes (see the report for source lines), so
 * malformed or unreadable change records return "无法确认，需要重新批准" instead
 * of being treated as unchanged.
 */
import { canonicalJson } from '../plan/snapshot.mjs'
import { parsePlanTaskBlock } from './plan-task.mjs'

export const APPROVE_LINE = '批准'
export const WITHDRAW_LINE = '撤回批准'
export const UNCONFIRMED_REASON = '无法确认，需要重新批准'
const UNKNOWN_BLOCK = Symbol('unknown block')
const SENSITIVITY_UNSET = Symbol('sensitivity unset')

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
    if (ms === null) {
      return { ok: false, records: [], badItem: item }
    }
    result.push({
      item,
      index,
      ms,
      at: new Date(ms).toISOString(),
      numericId: comparableId(item.id),
    })
  }
  result.sort(compareRecords)
  return { ok: true, records: result, badItem: null }
}

function actionOfComment(item, approverId) {
  if (item.kind !== 'comment' || item.actorUserId !== approverId) return null
  if (typeof item.body !== 'string') return null
  const trimmed = item.body.trim()
  if (trimmed === '') return null
  const firstLine = trimmed.split(/\r?\n|\r/u)[0]
  if (firstLine === APPROVE_LINE) return 'approve'
  if (firstLine === WITHDRAW_LINE) return 'withdraw'
  return null
}

function textSideValue(side) {
  if (typeof side === 'string') return side
  if (isPlainObject(side) && typeof side.value === 'string') return side.value
  return null
}

function descriptionSnapshot(item) {
  const payload = isPlainObject(item.payload) ? item.payload : null
  if (payload === null) return null
  if (item.action === 'created') return textSideValue(payload.description)
  if (item.action === 'description') return textSideValue(payload.to)
  return null
}

function blockFingerprint(description) {
  const parsed = parsePlanTaskBlock(description)
  if (parsed.ok) return canonicalJson(parsed.block)
  const codes = parsed.issues.map((found) => found.code).sort().join(',')
  return `invalid:${codes}`
}

function updateBlockState(state, item) {
  if (item.action !== 'created' && item.action !== 'description') return null
  const description = descriptionSnapshot(item)
  if (description === null) {
    if (state.afterApproval) return '无法读取描述改动的新文本'
    return null
  }
  const fingerprint = blockFingerprint(description)
  const previous = state.block
  state.block = fingerprint
  state.blockKnown = true
  if (!state.afterApproval) return null
  if (previous === UNKNOWN_BLOCK) return '批准时没有可还原的 plan-task 块快照'
  if (previous !== fingerprint) state.changes.add('plan-task 块')
  return null
}

function fieldSubject(item) {
  const payload = isPlainObject(item.payload) ? item.payload : null
  return isPlainObject(payload?.subject) ? payload.subject : null
}

function fieldValue(item) {
  const payload = isPlainObject(item.payload) ? item.payload : null
  if (!isPlainObject(payload?.to)) return { known: false, value: null }
  if (Object.hasOwn(payload.to, 'id')) return { known: true, value: payload.to.id ?? null }
  if (Object.hasOwn(payload.to, 'value')) return { known: true, value: payload.to.value ?? null }
  return { known: false, value: null }
}

function updateSensitivityState(state, item, sensitivityFieldId) {
  const subject = fieldSubject(item)
  if (subject === null || !Object.hasOwn(subject, 'id')) {
    return '无法识别字段改动记录'
  }
  if (subject.id !== sensitivityFieldId) return null
  const next = fieldValue(item)
  if (!next.known) return '无法读取 sensitivity 改动记录'
  const changed = state.sensitivity !== next.value
  state.sensitivity = next.value
  if (state.afterApproval && changed) state.changes.add('sensitivity')
  return null
}

function updateLinkState(state, item) {
  const subject = fieldSubject(item)
  if (subject === null || typeof subject.value !== 'string') {
    return '无法识别依赖链接改动记录'
  }
  if (subject.value !== 'blocked_by') return null
  if (state.afterApproval) state.changes.add('依赖')
  return null
}

function handleActivity(state, item, mapping) {
  if (item.action === 'title') {
    if (state.afterApproval) state.changes.add('标题')
    return null
  }
  if (item.action === 'created' || item.action === 'description') {
    return updateBlockState(state, item)
  }
  if (item.action === 'link_add' || item.action === 'link_remove') return updateLinkState(state, item)
  if (item.action === 'field') {
    return updateSensitivityState(state, item, mapping.fields.sensitivity)
  }
  return null
}

function replayToApproval(records, approvalIndex, mapping) {
  const state = {
    block: UNKNOWN_BLOCK,
    blockKnown: false,
    sensitivity: SENSITIVITY_UNSET,
    afterApproval: false,
    changes: new Set(),
  }
  for (let index = 0; index <= approvalIndex; index += 1) {
    const problem = handleActivity(state, records[index].item, mapping)
    if (problem !== null) {
      // Pre-approval records only need enough history to establish state.
      state.blockKnown = state.blockKnown || state.block !== UNKNOWN_BLOCK
    }
  }
  state.afterApproval = true
  return state
}

function scanAfterApproval(records, approvalIndex, state, mapping) {
  for (let index = approvalIndex + 1; index < records.length; index += 1) {
    const item = records[index].item
    if (item.kind !== 'activity' && (typeof item.action !== 'string' || item.action === '')) continue
    const problem = handleActivity(state, item, mapping)
    if (problem !== null) return problem
  }
  return null
}

function approvalRecord(kind, entry, approverId) {
  const note = `ItsaPlan 评论 #${String(entry.item.id ?? '?')}`
  if (kind === 'approve') {
    return { decision: 'approved', by: approverId, at: entry.at, note }
  }
  return { decision: 'rejected', by: approverId, at: entry.at, note: `${note}：${WITHDRAW_LINE}` }
}

function unconfirmed(detail, issues = []) {
  return {
    ok: true,
    status: 'unconfirmed',
    approval: null,
    reason: `${UNCONFIRMED_REASON}：${detail}`,
    issues: [
      issue('approval_unconfirmed', `${UNCONFIRMED_REASON}：${detail}`),
      ...issues,
    ],
  }
}

function approvalInput(mapping, records) {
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
  const approverId = mapping.approverUserId
  if (typeof approverId !== 'string' || approverId.trim() === '') {
    return { result: unconfirmed('mapping 未配置 approverUserId') }
  }
  const ordered = orderedRecords(records)
  if (!ordered.ok) {
    return { result: unconfirmed('活动记录缺少有效时间', [issue('invalid_record_time', '活动记录缺少有效时间')]) }
  }
  return { approverId, sorted: ordered.records }
}

function latestApproval(sorted, approverId) {
  let approvalIndex = -1
  let approvalAction = null
  for (let index = 0; index < sorted.length; index += 1) {
    const action = actionOfComment(sorted[index].item, approverId)
    if (action === null) continue
    approvalIndex = index
    approvalAction = action
  }
  return { approvalIndex, approvalAction }
}

function invalidatedApproval(state) {
  const changed = [...state.changes].sort()
  const detail = changed.join('、')
  return {
    ok: true,
    status: 'invalidated',
    approval: null,
    reason: `批准后发生变化，需要重新批准：${detail}`,
    issues: [issue('approval_invalidated', `批准后发生变化：${detail}`)],
  }
}

/**
 * Evaluate approval from one issue's activity feed records.
 *
 * @param {object[]} records FeedItemRow-like records from GET /issues/:id/feed.
 * @param {{ mapping: object }} options Mapping with `approverUserId` and `fields.sensitivity`.
 * @returns {{ ok: boolean, status: string, approval: object | null, reason: string | null, issues: object[] }}
 */
export function evaluateApproval(records, options = {}) {
  const input = approvalInput(options.mapping, records)
  if (input.result !== undefined) return input.result
  const { approverId, sorted } = input
  const { approvalIndex, approvalAction } = latestApproval(sorted, approverId)
  if (approvalIndex === -1) {
    return {
      ok: true,
      status: 'none',
      approval: null,
      reason: '没有批准人发出的有效批准或撤回批准评论',
      issues: [],
    }
  }
  const winner = sorted[approvalIndex]
  if (approvalAction === 'withdraw') {
    return {
      ok: true,
      status: 'withdrawn',
      approval: approvalRecord('withdraw', winner, approverId),
      reason: '批准已撤回',
      issues: [],
    }
  }
  const state = replayToApproval(sorted, approvalIndex, options.mapping)
  const problem = scanAfterApproval(sorted, approvalIndex, state, options.mapping)
  if (problem !== null) return unconfirmed(problem)
  if (state.changes.size > 0) return invalidatedApproval(state)
  return {
    ok: true,
    status: 'approved',
    approval: approvalRecord('approve', winner, approverId),
    reason: null,
    issues: [],
  }
}
