/**
 * Runtime event validation for the plan tooling layer.
 *
 * Events reuse the protocol DomainEvent envelope and EVENT_TYPES; this module
 * only validates a decoded event log (strictly increasing seq, known event
 * type, complete envelope fields). Projection stays in `projectEvents`.
 */
import './loader.mjs'
import { boundedQuote, isUtcTimestamp } from './format.mjs'

const { EVENT_TYPES } = await import(new URL('../../src/protocol/index.ts', import.meta.url).href)

const EVENT_TYPE_SET = new Set(EVENT_TYPES)
const EVENT_ACTORS = new Set(['plugin', 'master', 'planner', 'topic', 'user', 'watchdog'])
const ENVELOPE_FIELDS = ['seq', 'at', 'projectId', 'type', 'actor', 'payload']

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pushIssue(issues, code, path, message) {
  issues.push({ severity: 'error', code, path, message })
}

function checkEnvelopeShape(event, path, issues) {
  if (!isPlainObject(event)) {
    pushIssue(issues, 'invalid_type', path, 'expected an object')
    return false
  }
  for (const field of ENVELOPE_FIELDS) {
    if (!Object.hasOwn(event, field)) {
      pushIssue(issues, 'missing_field', `${path}.${field}`, 'missing required envelope field')
    }
  }
  return true
}

function checkSeq(event, path, issues, previousSeq) {
  if (!Object.hasOwn(event, 'seq')) return previousSeq
  const seq = event.seq
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    pushIssue(issues, 'invalid_type', `${path}.seq`, 'expected a positive safe integer')
    return previousSeq
  }
  if (previousSeq !== null && seq <= previousSeq) {
    pushIssue(issues, 'seq_order', `${path}.seq`, `expected seq > ${previousSeq}, got ${seq}`)
  }
  return seq
}

function checkAt(event, path, issues) {
  if (!Object.hasOwn(event, 'at')) return
  if (typeof event.at !== 'string') {
    pushIssue(issues, 'invalid_type', `${path}.at`, 'expected a UTC timestamp string')
    return
  }
  if (!isUtcTimestamp(event.at)) {
    pushIssue(
      issues,
      'invalid_value',
      `${path}.at`,
      `expected UTC timestamp YYYY-MM-DDTHH:mm:ss(.sss)?Z, got ${boundedQuote(event.at)}`,
    )
  }
}

function checkProjectId(event, path, issues) {
  if (!Object.hasOwn(event, 'projectId')) return
  if (typeof event.projectId !== 'string') {
    pushIssue(issues, 'invalid_type', `${path}.projectId`, 'expected a string')
    return
  }
  if (event.projectId === '') {
    pushIssue(issues, 'invalid_value', `${path}.projectId`, 'expected a non-empty string')
  }
}

function checkType(event, path, issues) {
  if (!Object.hasOwn(event, 'type')) return
  if (typeof event.type !== 'string') {
    pushIssue(issues, 'invalid_type', `${path}.type`, 'expected a string')
    return
  }
  if (!EVENT_TYPE_SET.has(event.type)) {
    pushIssue(issues, 'unknown_event_type', `${path}.type`, `unknown event type: ${boundedQuote(event.type)}`)
  }
}

function checkActor(event, path, issues) {
  if (!Object.hasOwn(event, 'actor')) return
  if (typeof event.actor !== 'string') {
    pushIssue(issues, 'invalid_type', `${path}.actor`, 'expected a string')
    return
  }
  if (!EVENT_ACTORS.has(event.actor)) {
    pushIssue(issues, 'invalid_value', `${path}.actor`, `unknown event actor: ${boundedQuote(event.actor)}`)
  }
}

function checkPayload(event, path, issues) {
  if (!Object.hasOwn(event, 'payload')) return
  if (!isPlainObject(event.payload)) {
    pushIssue(issues, 'invalid_type', `${path}.payload`, 'expected an object')
  }
}

/**
 * Validate a decoded runtime event log.
 *
 * @param {unknown} events Parsed event array.
 * @returns {{ ok: boolean, issues: Array<{ severity: string, code: string, path: string, message: string }> }}
 */
export function validateEvents(events) {
  const issues = []
  if (!Array.isArray(events)) {
    pushIssue(issues, 'invalid_type', '$', 'expected an array of events')
    return { ok: false, issues }
  }
  let previousSeq = null
  for (let index = 0; index < events.length; index += 1) {
    const path = `$[${index}]`
    const event = events[index]
    if (!checkEnvelopeShape(event, path, issues)) continue
    previousSeq = checkSeq(event, path, issues, previousSeq)
    checkAt(event, path, issues)
    checkProjectId(event, path, issues)
    checkType(event, path, issues)
    checkActor(event, path, issues)
    checkPayload(event, path, issues)
  }
  return { ok: issues.length === 0, issues }
}
