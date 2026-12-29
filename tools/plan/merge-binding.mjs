import { createHash } from 'node:crypto'
import { canonicalJson } from './snapshot.mjs'
import { isLowerHexSha, isUtcTimestamp } from './format.mjs'

export function digest(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function bindingFor(row, data) {
  const { binding, ...fields } = row
  return canonicalJson({ ...data, checksum: digest([fields, data]) })
}

function validTarget(target) {
  return target?.host === 'github.com' && Number.isSafeInteger(target.repoId) && target.repoId > 0
    && /^[\w.-]+\/[\w.-]+$/u.test(target.repo) && typeof target.base === 'string' && typeof target.branch === 'string'
}

function validIdentity(request, row) {
  return request && ['merge', 'merge.register'].includes(request.command) && typeof request.key === 'string'
    && request.taskId === row.task_id && request.pr === row.pr && Number.isSafeInteger(request.planGeneration)
    && request.planGeneration > 0 && typeof request.planSession === 'string' && request.planSession !== ''
}

function validSource(data) {
  const { key, intentId, seq, request } = data
  if (!Number.isSafeInteger(seq) || seq < 1) return false
  if (key !== null && (typeof key !== 'string' || !key)) return false
  return intentId === null || (typeof intentId === 'string' && intentId !== '' && request.command === 'merge')
}

function matchesRow(row, data) {
  if (row.intent_id !== undefined) {
    return data.intentId === row.intent_id && data.key === row.idempotency_key
      && data.request.planSession === row.plan_session && data.submittedAt === row.review_submitted_at
      && canonicalJson(data.review) === row.review_marker
  }
  return data.seq === row.submission_seq && isUtcTimestamp(data.mergedAt)
    && Date.parse(data.submittedAt) <= Date.parse(data.mergedAt)
}

function validReview(row, data) {
  return isLowerHexSha(row.head) && isUtcTimestamp(data.submittedAt)
    && data.review?.verdict === 'pass' && data.review.headSha === row.head
}

function validBinding(row, data) {
  return validTarget(data.target) && validIdentity(data.request, row) && validSource(data)
    && validReview(row, data) && matchesRow(row, data)
}

export function readBinding(row) {
  if (!row || typeof row.binding !== 'string' || row.binding === 'legacy') return null
  try {
    const data = JSON.parse(row.binding)
    if (!validBinding(row, data)) return null
    const { checksum, ...fields } = data
    if (data.requestHash !== digest(data.request) || bindingFor(row, fields) !== row.binding) return null
    return data
  } catch { return null }
}
