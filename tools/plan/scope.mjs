/**
 * Scope syntax and repository-relative path rules for snapshots.
 *
 * Only exact relative paths, directories (`dir/`) and `dir/**` are accepted.
 * The `dir/**` form is normalized to `dir/` before the product validator runs.
 * Absolute paths, drive letters, backslashes, dot/empty segments, surrounding
 * whitespace, control characters and any other glob character are rejected.
 */
import { boundedQuote } from './format.mjs'

const GLOB_CHARACTER = /[*?[\]{}!]/
const CONTROL_CHARACTER = /\p{Cc}/u
const DRIVE_LETTER = /^[A-Za-z]:/

function entryBasicsProblem(entry) {
  if (typeof entry !== 'string') return 'expected a string'
  if (entry === '') return 'path must not be empty'
  if (entry.trim() !== entry) return 'path must not have surrounding whitespace'
  return null
}

function invalidPathCharacter(entry) {
  if (entry.includes('\\')) return 'backslash is not allowed'
  if (entry.startsWith('/')) return 'absolute path is not allowed'
  if (DRIVE_LETTER.test(entry)) return 'drive letter is not allowed'
  return null
}

function hasGlobCharacters(entry) {
  return GLOB_CHARACTER.test(entry)
}

function pathBody(entry) {
  if (!entry.endsWith('/**')) return hasGlobCharacters(entry) ? null : entry
  const base = entry.slice(0, -2)
  if (hasGlobCharacters(base)) return null
  return base
}

function isDotSegment(segment) {
  return segment === '.' || segment === '..'
}

function segmentProblem(path) {
  if (path === '') return 'path must not be empty'
  if (path.split('/').some(isDotSegment)) return 'dot path segment is not allowed'
  return null
}

function pathSyntaxProblem(entry) {
  const body = pathBody(entry)
  if (body === null) return `unsupported glob syntax: ${boundedQuote(entry)}`
  if (body.includes('//')) return 'empty path segment is not allowed'
  const directory = body.endsWith('/')
  const path = directory ? body.slice(0, -1) : body
  return segmentProblem(path)
}

/** Describe why one scope entry is invalid, or null when it is valid. */
export function scopePathProblem(entry) {
  const basic = entryBasicsProblem(entry)
  if (basic !== null) return basic
  if (CONTROL_CHARACTER.test(entry)) return 'control characters are not allowed'
  const character = invalidPathCharacter(entry)
  if (character !== null) return character
  return pathSyntaxProblem(entry)
}

/**
 * Validate and normalize one scope entry: exact paths and directories pass
 * through, `directory/**` becomes `directory/`, every other form is rejected.
 */
export function convertScopePath(entry) {
  const problem = scopePathProblem(entry)
  if (problem !== null) throw new Error(problem)
  return entry.endsWith('/**') ? entry.slice(0, -2) : entry
}

/**
 * Whether one repository path matches one scope entry after `convertScopePath`.
 *
 * Entries ending with `/` match every path under that directory; other entries
 * match only the exact path. Git paths are compared verbatim: no whitespace
 * trimming, no backslash-to-separator conversion, and case stays significant.
 */
export function scopeEntryMatchesPath(convertedEntry, path) {
  return convertedEntry.endsWith('/') ? path.startsWith(convertedEntry) : path === convertedEntry
}

/** Whether one repository path matches any converted scope entry. */
export function scopeMatchesPath(convertedEntries, path) {
  return convertedEntries.some((entry) => scopeEntryMatchesPath(entry, path))
}
