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

export function readBinding(row) {
  if (!row || row.binding === 'legacy' || row.binding === undefined) return null
  let data
  try { data = JSON.parse(row.binding) } catch { return null }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const { checksum, ...fields } = data
  const { target, request, key, intentId, seq, review, submittedAt } = fields
  if (!target || target.host !== 'github.com' || !Number.isSafeInteger(target.repoId) || target.repoId < 1
    || !/^[\w.-]+\/[\w.-]+$/u.test(target.repo) || typeof target.base !== 'string' || typeof target.branch !== 'string'
    || !request || !['merge', 'merge.register'].includes(request.command) || typeof request.key !== 'string'
    || request.taskId !== row.task_id || request.pr !== row.pr || !Number.isSafeInteger(request.planGeneration)
    || request.planGeneration < 1 || !request.planSession || !Number.isSafeInteger(seq) || seq < 1
    || !isLowerHexSha(row.head) || !isUtcTimestamp(submittedAt) || !review || review.verdict !== 'pass'
    || review.headSha !== row.head || (key !== null && (typeof key !== 'string' || !key))
    || (intentId !== null && (typeof intentId !== 'string' || !intentId))
    || (intentId !== null && request.command !== 'merge')) return null
  if (row.intent_id !== undefined && (intentId !== row.intent_id || key !== row.idempotency_key
    || request.planSession !== row.plan_session || submittedAt !== row.review_submitted_at
    || canonicalJson(review) !== row.review_marker)) return null
  if (row.submission_seq !== undefined && (seq !== row.submission_seq || !isUtcTimestamp(data.mergedAt)
    || Date.parse(submittedAt) > Date.parse(data.mergedAt))) return null
  try {
    if (data.requestHash !== digest(request) || bindingFor(row, fields) !== row.binding) return null
  } catch { return null }
  return data
}
