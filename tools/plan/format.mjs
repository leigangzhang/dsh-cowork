/**
 * Shared safe diagnostics and value-format rules for the plan tooling layer.
 *
 * Input values quoted into messages are length-limited and never stringified
 * recursively, so malformed or oversized input cannot throw or flood a
 * diagnostic. Timestamps are strict UTC ISO-8601 seconds/milliseconds.
 */
const MAX_DIAGNOSTIC_TEXT = 80
const MAX_DIAGNOSTIC_PATH = 120
const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
const UTC_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/
const LOWER_HEX_SHA = /^[0-9a-f]{40}$/

export function boundedText(text, limit = MAX_DIAGNOSTIC_TEXT) {
  if (typeof text !== 'string') return describeValue(text)
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…(${text.length} chars)`
}

export function boundedPath(path, limit = MAX_DIAGNOSTIC_PATH) {
  if (path.length <= limit) return path
  return `${path.slice(0, limit)}…(${path.length} chars)`
}

/** Append one dynamic JSON member key to a path with escaping and bounded length. */
export function memberPath(parent, key) {
  if (IDENTIFIER_KEY.test(key)) return `${parent}.${key}`
  return `${parent}[${boundedQuote(key)}]`
}

function isPrimitive(value) {
  return typeof value === 'number' || typeof value === 'boolean' || value === null
}

function containerSummary(value) {
  if (Array.isArray(value)) return `array(${value.length})`
  if (typeof value === 'object') return 'object'
  return typeof value
}

export function describeValue(value) {
  if (typeof value === 'string') return boundedQuote(value)
  if (isPrimitive(value)) return String(value)
  return containerSummary(value)
}

export function boundedQuote(value) {
  if (typeof value !== 'string') return describeValue(value)
  return boundedText(JSON.stringify(value))
}

const DEFAULT_MAX_LISTED = 10

/** Join quoted list items with `、`, truncating after `limit` items with a remainder count. */
export function cappedList(items, { limit = DEFAULT_MAX_LISTED, quote = true } = {}) {
  const shown = items.slice(0, limit).map((item) => (quote ? boundedQuote(item) : item))
  const rest = items.length - shown.length
  return `${shown.join('、')}${rest > 0 ? `；另有 ${String(rest)} 个未列出` : ''}`
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28
  return [4, 6, 9, 11].includes(month) ? 30 : 31
}

function inRange(value, minimum, maximum) {
  return value >= minimum && value <= maximum
}

function datePartsValid(year, month, day) {
  if (!inRange(year, 1, 9999)) return false
  if (!inRange(month, 1, 12)) return false
  return inRange(day, 1, daysInMonth(year, month))
}

function timePartsValid(hour, minute, second) {
  return inRange(hour, 0, 23) && inRange(minute, 0, 59) && inRange(second, 0, 59)
}

/** Only UTC `YYYY-MM-DDTHH:mm:ss(.sss)?Z` with real calendar dates. */
export function isUtcTimestamp(value) {
  const match = typeof value === 'string' ? UTC_TIMESTAMP.exec(value) : null
  if (match === null) return false
  const fields = match.slice(1, 7).map(Number)
  if (!datePartsValid(fields[0], fields[1], fields[2])) return false
  return timePartsValid(fields[3], fields[4], fields[5])
}

/** A 40-character lowercase hexadecimal git commit sha. */
export function isLowerHexSha(value) {
  return typeof value === 'string' && LOWER_HEX_SHA.test(value)
}

/** Plan KEY format shared by snapshots, CLI keys, and branch names. */
export const PLAN_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_]*$/u

/**
 * Describe why a value is not a Plan KEY, or null when it is valid.
 * Task KEYs (for example `PT-1` and `task:<KEY>` leases) are separate and may
 * contain hyphens.
 *
 * @param {unknown} value Candidate Plan KEY.
 * @returns {string | null} Diagnostic with the format and the hyphen rule.
 */
export function planKeyProblem(value) {
  if (typeof value === 'string' && PLAN_KEY_PATTERN.test(value)) return null
  return `Plan KEY 必须匹配 ${PLAN_KEY_PATTERN.source}，不允许连字符（hyphens are not allowed）`
}
