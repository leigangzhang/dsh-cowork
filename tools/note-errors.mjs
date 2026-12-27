/**
 * Decision-record lifecycle and tree rules for `.agents/notes/`.
 *
 * `noteErrors` validates one record or template against the lifecycle its path
 * names: required sections, proposal-era headings, the metadata lines, and the
 * criterion bullets. `noteTreeErrors` validates the closed directory layout,
 * forbids `INDEX.md`, and checks archived note headers. `noteTreeRootErrors`
 * lists every path before reading content, so a binary or non-UTF-8 file cannot
 * hide from the layout rules or from the hygiene scans. `tools/check-invariants.mjs`
 * imports these checks so the executable check and its self-test cases share one home.
 */

import { readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { MAX_FILE_BYTES, iterPaths } from './doc-gate-engine.mjs'

function sectionBodyLines(doc, heading) {
  const lines = doc.split('\n')
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) return null
  const body = []
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s/.test(lines[i])) break
    body.push(lines[i])
  }
  return body
}

function sectionHasBody(doc, heading) {
  const body = sectionBodyLines(doc, heading)
  return body !== null && body.some((line) => line.trim() !== '')
}

const NOTE_CLASSES = ['feature', 'bug-fix', 'simplification', 'architecture', 'process', 'testing']
const NOTE_SECTIONS = {
  proposed: ['## Problem', '## Proposal', '## Alternatives considered', '## Acceptance criteria'],
  implemented: ['## Problem', '## Decision', '## Alternatives considered', '## Consequences', '## Testing'],
  rejected: ['## Problem', '## Proposal', '## Alternatives considered', '## Why rejected'],
}
const NOTE_CRITERIA = { proposed: '## Acceptance criteria', implemented: '## Testing' }
const NOTE_TITLE_PREFIX = { proposed: '# Proposal: ', implemented: '# Decision: ', rejected: '# Rejected: ' }
const PROPOSAL_ERA_HEADING = /^## (?:Proposal|Plan|Migration plan|Acceptance criteria)\b/m
const CRITERION_ID = /\[([A-Za-z][A-Za-z0-9]*-?\d+)\]/
const CRITERION_SURFACE = /`([a-z][a-z0-9-]*)`/g

export function noteErrors(rel, doc, declaredSurfaces, { template = false } = {}) {
  const lifecycle = noteLifecycle(rel)
  if (lifecycle === null) return [`${rel}: note record is outside proposed/, implemented/ or rejected/`]
  const errors = []
  errors.push(...noteSectionErrors(rel, doc, lifecycle))
  errors.push(...noteProposalEraErrors(rel, doc, lifecycle))
  if (!template) errors.push(...noteMetadataErrors(rel, doc, lifecycle))
  errors.push(...noteCriteriaErrors(rel, doc, declaredSurfaces, lifecycle))
  return errors
}

/** The decision-record lifecycle a path names, or null when it names none. */
function noteLifecycle(rel) {
  return ['proposed', 'implemented', 'rejected'].find((name) => rel.includes(`/${name}/`)) ?? null
}

/** Missing or empty required sections of one lifecycle. */
function noteSectionErrors(rel, doc, lifecycle) {
  const errors = []
  for (const heading of NOTE_SECTIONS[lifecycle]) {
    if (!doc.includes(heading)) errors.push(`${rel}: decision-${lifecycle} missing ${heading}`)
    else if (!sectionHasBody(doc, heading)) errors.push(`${rel}: decision-${lifecycle} section is empty: ${heading}`)
  }
  return errors
}

/** An implemented record that still carries a proposal-era heading. */
function noteProposalEraErrors(rel, doc, lifecycle) {
  if (lifecycle !== 'implemented' || !PROPOSAL_ERA_HEADING.test(doc)) return []
  return [`${rel}: implemented record keeps a proposal-era heading (Proposal/Plan/Migration plan/Acceptance criteria)`]
}

/** Title, status, date, and class metadata problems of a non-template record. */
function noteMetadataErrors(rel, doc, lifecycle) {
  const errors = []
  errors.push(...noteTitleError(rel, doc, lifecycle))
  errors.push(...noteStatusError(rel, doc, lifecycle))
  errors.push(...noteDateError(rel, doc))
  errors.push(...noteClassError(rel, doc))
  return errors
}

/** The record title must carry the lifecycle's fixed prefix. */
function noteTitleError(rel, doc, lifecycle) {
  const title = doc.split('\n').find((line) => line.startsWith('# ')) ?? ''
  const prefix = NOTE_TITLE_PREFIX[lifecycle]
  if (!title.startsWith(prefix)) return [`${rel}: title must start with "${prefix.trim()}"`]
  return []
}

/** The `Status:` line must exist and agree with the record folder. */
function noteStatusError(rel, doc, lifecycle) {
  const status = doc.match(/^Status:\s*(.+)$/m)
  if (status === null) return [`${rel}: missing Status: line`]
  if (status[1].trim() !== lifecycle) return [`${rel}: Status: ${status[1].trim()} disagrees with ${lifecycle}/`]
  return []
}

/** The `Date:` line must exist and match the filename date when present. */
function noteDateError(rel, doc) {
  const date = doc.match(/^Date:\s*(\d{4}-\d{2}-\d{2})$/m)
  if (date === null) return [`${rel}: missing Date: line`]
  const fileDate = fileDateMatch(rel)
  if (fileDate === null) return []
  if (fileDate[1] !== date[1]) return [`${rel}: Date: ${date[1]} disagrees with filename ${fileDate[1]}`]
  return []
}

/** The date prefix of a record filename, or null when it has none. */
function fileDateMatch(rel) {
  const base = rel.split('/').pop()
  if (base === undefined) return null
  return base.match(/^(\d{4}-\d{2}-\d{2})-/)
}

/** The `Class:` line must exist, be known, and agree with the record folder. */
function noteClassError(rel, doc) {
  const cls = doc.match(/^Class:\s*(.+)$/m)
  if (cls === null) return [`${rel}: missing Class: line`]
  const fromPath = rel.split('/')[3]
  const value = cls[1].trim()
  if (!NOTE_CLASSES.includes(value)) return [`${rel}: unknown Class: ${value}`]
  if (value !== fromPath) return [`${rel}: Class: ${value} disagrees with folder ${fromPath}`]
  return []
}

/** Criterion bullet problems: a missing list or a malformed/ownerless bullet. */
function noteCriteriaErrors(rel, doc, declaredSurfaces, lifecycle) {
  const criteriaHeading = NOTE_CRITERIA[lifecycle]
  if (criteriaHeading === undefined) return []
  const bullets = criterionBullets(doc, criteriaHeading)
  if (bullets.length === 0) return [`${rel}: ${criteriaHeading} carries no criterion bullets`]
  const errors = []
  for (const bullet of bullets) errors.push(...noteCriterionErrors(rel, bullet, declaredSurfaces))
  return errors
}

/** The trimmed, list-marked bullets under a criteria heading. */
function criterionBullets(doc, heading) {
  return (sectionBodyLines(doc, heading) ?? [])
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s/.test(line) || /^\d+\.\s/.test(line))
}

/** One criterion bullet must carry an id and cite a declared surface. */
function noteCriterionErrors(rel, bullet, declaredSurfaces) {
  const errors = []
  if (!CRITERION_ID.test(bullet)) errors.push(`${rel}: criterion has no [id]: ${bullet.slice(0, 60)}`)
  const cited = [...bullet.matchAll(CRITERION_SURFACE)].map((match) => match[1])
  if (!cited.some((name) => declaredSurfaces.has(name))) {
    errors.push(`${rel}: criterion cites no declared surface: ${bullet.slice(0, 60)}`)
  }
  return errors
}

const NOTE_ROOT = '.agents/notes/'
const NOTE_LIFECYCLES = ['proposed', 'implemented', 'rejected']
const NOTE_ARCHIVE = 'archived'
const NOTE_ROOT_FILES = new Set(['README.md', 'AGENTS.md'])
const NOTE_LIFECYCLE_FILES = new Set(['TEMPLATE.md', 'AGENTS.md'])
const NOTE_ARCHIVE_ROOT_FILES = new Set(['AGENTS.md', 'manifest.json'])
const NOTE_FILENAME = /^\d{4}-\d{2}-\d{2}-.+\.md$/

/**
 * Decode one Markdown note as valid UTF-8 text without NUL bytes, within the
 * document scanner's size limit so hygiene checks cannot skip it.
 *
 * @param {string} rel Repo-relative path of the note.
 * @param {Uint8Array} bytes File bytes.
 * @returns {{ text: string } | { error: string }} Decoded text or one structural error.
 */
export function decodeNoteMarkdown(rel, bytes) {
  if (bytes.length > MAX_FILE_BYTES) {
    return { error: `structure: ${rel}: note Markdown exceeds the 2 MiB document scan limit (${MAX_FILE_BYTES} bytes)` }
  }
  if (bytes.includes(0)) return { error: `structure: ${rel}: note Markdown must not contain NUL bytes` }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  } catch {
    return { error: `structure: ${rel}: note Markdown must be valid UTF-8 text` }
  }
}

/**
 * Layout, archive-header, and Markdown-text errors over the live notes tree.
 *
 * The path list comes from Git or the filesystem walk, so a file whose content
 * is binary still reaches the layout rules. Only Markdown entries are read, and
 * they must be UTF-8 text without NUL bytes so hygiene checks can scan them.
 *
 * @param {string} rootDir Repository root.
 * @returns {string[]} One message per structural violation.
 */
export function noteTreeRootErrors(rootDir) {
  const entries = []
  const errors = []
  for (const rel of iterPaths(rootDir, ['.agents/notes/**'])) {
    if (!rel.endsWith('.md')) {
      entries.push({ path: rel })
      continue
    }
    const decoded = decodeNoteMarkdown(rel, readFileSync(resolve(rootDir, rel)))
    if ('error' in decoded) {
      errors.push(decoded.error)
      entries.push({ path: rel })
    } else {
      entries.push({ path: rel, text: decoded.text })
    }
  }
  return [...errors, ...noteTreeErrors(entries)]
}

/**
 * Structural problems in the `.agents/notes/` tree.
 *
 * `entries` is every file under the notes tree as `{ path, text }`, where `text`
 * may be absent for non-Markdown files. Directory rules are inferred from file
 * paths so empty class folders in the archive are allowed.
 *
 * @param {Array<{ path: string, text?: string }>} entries Files under `.agents/notes/`.
 * @returns {string[]} One message per layout or archive-header violation.
 */
export function noteTreeErrors(entries) {
  const errors = []
  for (const entry of entries) {
    if (entry.path.startsWith(NOTE_ROOT)) errors.push(...noteTreeEntryErrors(entry))
  }
  return errors
}

/** Layout errors for one file under the notes root. */
function noteTreeEntryErrors(entry) {
  const segments = entry.path.slice(NOTE_ROOT.length).split('/')
  if (segments.includes('INDEX.md')) return [indexError(entry.path)]
  if (segments[0] === NOTE_ARCHIVE) return archivedTreeErrors(entry, segments)
  return topLevelErrors(entry.path, segments)
}

function indexError(rel) {
  return `structure: ${rel} — centralized Agent Note indexes are forbidden; browse the lifecycle/class tree or search the repository`
}

function topLevelErrors(rel, segments) {
  if (segments.length === 1) return rootFileErrors(rel, segments[0])
  if (!NOTE_LIFECYCLES.includes(segments[0])) return [lifecycleError(rel)]
  if (segments.length === 2) return lifecycleFileErrors(rel, segments[1])
  return recordTreeErrors(rel, segments)
}

function rootFileErrors(rel, name) {
  return NOTE_ROOT_FILES.has(name) ? [] : [`structure: ${rel} — unexpected file at notes root`]
}

function lifecycleError(rel) {
  return `structure: ${rel} — unknown lifecycle folder (allowed: ${NOTE_LIFECYCLES.join(', ')}, plus ${NOTE_ARCHIVE}/)`
}

function lifecycleFileErrors(rel, name) {
  return NOTE_LIFECYCLE_FILES.has(name) ? [] : [`structure: ${rel} — unexpected file at lifecycle root`]
}

function recordTreeErrors(rel, segments) {
  if (segments.length !== 3) return [depthError(rel, segments.length)]
  return classFileErrors(rel, segments[1], segments[2])
}

function depthError(rel, depth) {
  return `structure: ${rel} — expected {lifecycle}/{class}/yyyy-mm-dd-topic.md (got depth ${depth})`
}

function classFileErrors(rel, cls, base) {
  if (!NOTE_CLASSES.includes(cls)) return [classError(rel, cls)]
  if (!NOTE_FILENAME.test(base)) return [filenameError(rel)]
  return []
}

function classError(rel, cls) {
  return `structure: ${rel} — unknown class folder "${cls}" (allowed: ${NOTE_CLASSES.join(', ')})`
}

function filenameError(rel) {
  return `structure: ${rel} — filename must be yyyy-mm-dd-topic.md`
}

/** Layout and header rules for one file below `.agents/notes/archived/`. */
function archivedTreeErrors(entry, segments) {
  if (segments.length === 2) return archivedRootFileErrors(entry.path, segments[1])
  if (segments.length !== 3) return [`structure: ${entry.path} — expected archived/{class}/yyyy-mm-dd-topic.md`]
  return archivedKindErrors(entry, segments[1], segments[2])
}

function archivedRootFileErrors(rel, name) {
  return NOTE_ARCHIVE_ROOT_FILES.has(name) ? [] : [`structure: ${rel} — unexpected root file in archived/`]
}

function archivedKindErrors(entry, cls, base) {
  if (!NOTE_CLASSES.includes(cls)) return [classError(entry.path, cls)]
  if (!NOTE_FILENAME.test(base)) return [filenameError(entry.path)]
  if (typeof entry.text !== 'string') return []
  return archivedHeaderErrors(entry.path, entry.text, base.slice(0, 10), cls)
}

/** The frozen header of an archived note: implemented status, Archived line, Date, Class. */
function archivedHeaderErrors(rel, doc, filenameDate, cls) {
  const lines = doc.split('\n')
  return [
    ...archivedTitleErrors(rel, lines),
    ...archivedStatusLineErrors(rel, lines[2]),
    ...archivedDateLineErrors(rel, lines[3], filenameDate),
    ...archivedDateFieldErrors(rel, lines[4], filenameDate),
    ...archivedClassFieldErrors(rel, lines[5], cls),
  ]
}

function archivedTitleErrors(rel, lines) {
  const errors = []
  if (!lines[0]?.startsWith('# Decision: ')) errors.push(`${rel}: title must start with "# Decision:"`)
  if (lines[1] !== '') errors.push(`${rel}: line 2 must be blank`)
  return errors
}

function archivedStatusLineErrors(rel, line) {
  return line === 'Status: implemented' ? [] : [`${rel}: line 3 must be "Status: implemented"`]
}

function archivedDateLineErrors(rel, line, filenameDate) {
  const archived = parseArchivedDate(line)
  if (archived === undefined) return [`${rel}: line 4 must be "Archived: YYYY-MM-DD" with a valid date`]
  return archived < filenameDate ? [`${rel}: archive date ${archived} predates the note filename`] : []
}

function parseArchivedDate(line) {
  const value = /^Archived: (\d{4}-\d{2}-\d{2})$/.exec(line ?? '')?.[1]
  return value !== undefined && validDate(value) ? value : undefined
}

function archivedDateFieldErrors(rel, line, filenameDate) {
  const date = /^Date: (\d{4}-\d{2}-\d{2})$/.exec(line ?? '')?.[1]
  return date === filenameDate ? [] : [`${rel}: line 5 must be "Date: ${filenameDate}" matching the filename`]
}

function archivedClassFieldErrors(rel, line, cls) {
  const declaredClass = /^Class: (.+)$/.exec(line ?? '')?.[1]
  return declaredClass === cls ? [] : [`${rel}: line 6 must be "Class: ${cls}" matching the folder`]
}

function validDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

const NOTE_PATH_PREFIXES = ['src/', 'tests/', 'tools/', 'docs/', 'scripts/', '.agents/skills/']
const NOTE_PATH_EXCEPTION_FIELDS = ['note', 'path', 'reason']
const NOTE_PATH_SUFFIX = /(?::\d+(?:-\d+)?|#[^\s`]*)$/
const ESCAPABLE_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/

/** Drop a trailing `:line`, `:start-end`, or `#anchor` from a path token. */
function stripPathLocation(token) {
  let path = token
  for (;;) {
    const next = path.replace(NOTE_PATH_SUFFIX, '')
    if (next === path) return path
    path = next
  }
}

/** The dot suffix of a path's last segment, or null when it has none. */
function pathExtension(path) {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1 ? base.slice(dot + 1) : null
}

/** Whether the last path segment looks like a filename with an extension. */
function hasExtensionShape(path) {
  const suffix = pathExtension(path)
  return suffix !== null && /^[A-Za-z0-9]+$/.test(suffix)
}

/** Whether the last path segment ends in an all-digit suffix such as `v0.2`. */
function hasNumericSuffix(path) {
  const suffix = pathExtension(path)
  return suffix !== null && /^\d+$/.test(suffix)
}

/** End index of the closing backtick run matching `length`, or -1 when none. */
function closingBacktickRun(line, from, length) {
  let index = from
  while (index < line.length) {
    if (line[index] !== '`') {
      index += 1
      continue
    }
    let run = 1
    while (line[index + run] === '`') run += 1
    if (run === length) return index
    index += run
  }
  return -1
}

/** Trimmed contents of the inline code spans on one line, ignoring escaped backticks. */
function inlineCodeContents(line) {
  const contents = []
  let index = 0
  while (index < line.length) {
    const char = line[index]
    if (char === '\\' && index + 1 < line.length && ESCAPABLE_PUNCTUATION.test(line[index + 1])) {
      index += 2
      continue
    }
    if (char !== '`') {
      index += 1
      continue
    }
    let run = 1
    while (line[index + run] === '`') run += 1
    const end = closingBacktickRun(line, index + run, run)
    if (end < 0) {
      index += run
      continue
    }
    contents.push(line.slice(index + run, end).trim())
    index = end + run
  }
  return contents
}

/**
 * Inline-code repository file paths written in one note body.
 *
 * Every complete inline-code span is a candidate, including spans inside fenced
 * code blocks; line endings may be CRLF, LF, or CR. A path must start with a
 * repo prefix, end its last segment in an extension, and contain no whitespace,
 * `*`, or `<`; a trailing `:line`, `:start-end`, or `#anchor` is dropped before
 * the existence check. Braces are not expanded, so a brace shorthand such as
 * `src/a-{x,y}.ts` is checked as a literal path.
 *
 * @param {string} text Note Markdown.
 * @returns {string[]} Deduplicated repo-relative file paths.
 */
export function noteFilePaths(text) {
  const paths = new Set()
  for (const line of text.split(/\r\n|\n|\r/)) {
    for (const token of inlineCodeContents(line)) {
      if (!NOTE_PATH_PREFIXES.some((prefix) => token.startsWith(prefix))) continue
      if (/[\s*<]/.test(token)) continue
      const path = stripPathLocation(token)
      if (!hasExtensionShape(path)) continue
      paths.add(path)
    }
  }
  return [...paths]
}

/** Whether a parsed JSON value is a plain object record. */
function isObjectRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Shape problems of the exception catalog envelope. */
function notePathCatalogProblems(catalog) {
  if (!isObjectRecord(catalog)) return ['note-path exceptions: catalog must be a JSON object']
  const fields = Object.keys(catalog).sort().join(',')
  if (fields !== 'exceptions,version,why') {
    return ['note-path exceptions: catalog must have exactly the fields version, why, exceptions']
  }
  if (catalog.version !== 1) return ['note-path exceptions: unsupported version (expected 1)']
  if (typeof catalog.why !== 'string' || catalog.why.trim() === '') {
    return ['note-path exceptions: why must be a non-empty string']
  }
  if (!Array.isArray(catalog.exceptions)) return ['note-path exceptions: exceptions must be a list']
  return []
}

/** Trimmed string field value, or an empty string for a non-string. */
function trimmedField(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Parsed exception entry fields or the shape problem that rejects it. */
function notePathExceptionFields(entry, label) {
  if (!isObjectRecord(entry)) return { problems: [`${label}: must be an object`] }
  const extra = Object.keys(entry).filter((field) => !NOTE_PATH_EXCEPTION_FIELDS.includes(field))
  if (extra.length > 0) return { problems: [`${label}: unexpected fields ${extra.join(', ')}`] }
  const note = trimmedField(entry.note)
  const path = trimmedField(entry.path)
  if (note === '' || path === '') return { problems: [`${label}: note and path must be non-empty strings`] }
  return { problems: [], note, path, reason: trimmedField(entry.reason), key: `${note}\0${path}` }
}

/** The probe result as a state, accepting boolean probes for callers and tests. */
function pathState(probe) {
  if (probe === true) return 'file'
  if (probe === false) return 'missing'
  return probe
}

/** Whether one resolved path stays inside a root directory. */
function isInsideRepo(rootDir, fullPath) {
  const rel = relative(rootDir, fullPath)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Whether a filesystem error means the candidate path does not exist. */
function isMissingError(error) {
  const code = /** @type {{ code?: string }} */ (error).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

/** The real path of a candidate, or null when it does not exist. */
function realPathOrNull(fullPath) {
  try {
    return realpathSync(fullPath)
  } catch (error) {
    if (isMissingError(error)) return null
    throw error
  }
}

/** Whether an existing real path is a regular file or a directory. */
function existingPathState(fullPath) {
  try {
    const stat = statSync(fullPath)
    if (stat.isFile()) return 'file'
    if (stat.isDirectory()) return 'directory'
    return 'not-file'
  } catch (error) {
    if (isMissingError(error)) return 'missing'
    throw error
  }
}

/** Repository path state: file or directory inside the repo, missing, not a file, or escaping. */
function notePathState(rootDir, rel) {
  const resolved = resolve(rootDir, rel)
  if (!isInsideRepo(rootDir, resolved)) return 'outside'
  const real = realPathOrNull(resolved)
  if (real === null) return 'missing'
  if (!isInsideRepo(realpathSync(rootDir), real)) return 'outside'
  return existingPathState(real)
}

/** State problems of a shape-valid exception entry. */
function notePathExceptionStateProblems(entry, label, records, exists) {
  const scope = `${label} (${entry.note} -> ${entry.path})`
  const problems = []
  if (entry.reason === '') problems.push(`${scope}: reason must be a non-empty string`)
  const state = pathState(exists(entry.path))
  if (state === 'outside') problems.push(`${scope}: exception path escapes the repository`)
  else if (state !== 'missing') problems.push(`${scope}: exception path already exists`)
  const text = records.get(entry.note)
  if (text === undefined) problems.push(`${scope}: exception note does not exist or is not an implemented record`)
  else if (!noteFilePaths(text).includes(entry.path)) problems.push(`${scope}: exception note does not mention path`)
  return problems
}

/** Field and state problems of one exception entry, plus its suppression key when valid. */
function notePathExceptionEntry(entry, label, records, exists) {
  const fields = notePathExceptionFields(entry, label)
  if (fields.problems?.length > 0 || fields.key === undefined) return { problems: fields.problems, key: null }
  const problems = notePathExceptionStateProblems(fields, label, records, exists)
  return { problems, key: problems.length === 0 ? fields.key : null }
}

/** Validate exception entries, returning the suppression keys and every problem. */
function notePathExceptionProblems(exceptions, records, exists) {
  const problems = []
  const allowed = new Set()
  const seen = new Set()
  exceptions.forEach((entry, index) => {
    const result = notePathExceptionEntry(entry, `note-path exceptions[${index}]`, records, exists)
    problems.push(...result.problems)
    if (result.key === null) return
    if (seen.has(result.key)) {
      problems.push(`note-path exceptions[${index}]: duplicate exception for ${result.key.replace('\0', ' -> ')}`)
      return
    }
    seen.add(result.key)
    allowed.add(result.key)
  })
  return { problems, allowed }
}

/** The diagnostic for one candidate path, or null when it is valid or exempt. */
function notePathProblem(entryPath, path, state, allowed) {
  if (state === 'file') return null
  if (state === 'directory' && hasNumericSuffix(path)) return null
  if (state === 'missing' && allowed.has(`${entryPath}\0${path}`)) return null
  if (state === 'missing') return `${entryPath}: backtick repository path does not exist: ${path}`
  if (state === 'outside') return `${entryPath}: backtick repository path escapes the repository: ${path}`
  return `${entryPath}: backtick repository path is not a file: ${path}`
}

/** Every candidate path problem in one note. */
function noteEntryPathProblems(entry, allowed, exists) {
  const problems = []
  for (const path of noteFilePaths(entry.text)) {
    const problem = notePathProblem(entry.path, path, pathState(exists(path)), allowed)
    if (problem !== null) problems.push(problem)
  }
  return problems
}

/**
 * Path problems over implemented notes: every inline-code repository path must
 * exist unless an exception pins this note-path pair with a reason.
 *
 * @param {object} input Validation input.
 * @param {Array<{path: string, text: string}>} input.entries Implemented notes.
 * @param {unknown} input.catalog Parsed exception catalog.
 * @param {(path: string) => boolean | string} input.exists Repo-relative path probe.
 * @returns {string[]} One message per missing path or invalid exception.
 */
export function notePathErrors({ entries, catalog, exists }) {
  const catalogProblems = notePathCatalogProblems(catalog)
  if (catalogProblems.length > 0) return catalogProblems
  const records = new Map(entries.map((entry) => [entry.path, entry.text]))
  const { problems, allowed } = notePathExceptionProblems(catalog.exceptions, records, exists)
  for (const entry of entries) problems.push(...noteEntryPathProblems(entry, allowed, exists))
  return problems
}

/**
 * Check every implemented record under `rootDir`, skipping archived, proposed,
 * and rejected notes and the lifecycle AGENTS/TEMPLATE files.
 *
 * @param {string} rootDir Repository root.
 * @param {unknown} catalog Parsed exception catalog.
 * @returns {string[]} One message per missing path or invalid exception.
 */
export function implementedNotePathErrors(rootDir, catalog) {
  const entries = []
  for (const rel of iterPaths(rootDir, ['.agents/notes/implemented/*'])) {
    if (!rel.endsWith('.md') || rel.endsWith('/TEMPLATE.md') || rel.endsWith('/AGENTS.md')) continue
    const decoded = decodeNoteMarkdown(rel, readFileSync(resolve(rootDir, rel)))
    if ('error' in decoded) continue
    entries.push({ path: rel, text: decoded.text })
  }
  return notePathErrors({ entries, catalog, exists: (rel) => notePathState(rootDir, rel) })
}
