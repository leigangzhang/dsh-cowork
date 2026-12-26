/**
 * Decision-record lifecycle and tree rules for `.agents/notes/`.
 *
 * `noteErrors` validates one record or template against the lifecycle its path
 * names: required sections, proposal-era headings, the metadata lines, and the
 * criterion bullets. `noteTreeErrors` validates the closed directory layout,
 * forbids `INDEX.md`, and checks archived note headers. `tools/check-invariants.mjs`
 * imports both so the executable check and its self-test cases share one home.
 */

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
    if (!entry.path.startsWith(NOTE_ROOT)) continue
    const rel = entry.path.slice(NOTE_ROOT.length)
    const segments = rel.split('/')
    if (segments.includes('INDEX.md')) {
      errors.push(`structure: ${entry.path} — centralized Agent Note indexes are forbidden; browse the lifecycle/class tree or search the repository`)
      continue
    }
    const [first, second, third, ...rest] = segments
    if (segments.length === 1) {
      if (!NOTE_ROOT_FILES.has(first)) errors.push(`structure: ${entry.path} — unexpected file at notes root`)
      continue
    }
    if (first === NOTE_ARCHIVE) {
      errors.push(...archivedTreeErrors(entry, segments))
      continue
    }
    if (!NOTE_LIFECYCLES.includes(first)) {
      errors.push(`structure: ${entry.path} — unknown lifecycle folder (allowed: ${NOTE_LIFECYCLES.join(', ')}, plus ${NOTE_ARCHIVE}/)`)
      continue
    }
    if (segments.length === 2) {
      if (!NOTE_LIFECYCLE_FILES.has(second)) {
        errors.push(`structure: ${entry.path} — unexpected file at lifecycle root`)
      }
      continue
    }
    if (segments.length !== 3 || rest.length > 0 || second === undefined || third === undefined) {
      errors.push(`structure: ${entry.path} — expected {lifecycle}/{class}/yyyy-mm-dd-topic.md (got depth ${segments.length})`)
      continue
    }
    if (!NOTE_CLASSES.includes(second)) {
      errors.push(`structure: ${entry.path} — unknown class folder "${second}" (allowed: ${NOTE_CLASSES.join(', ')})`)
      continue
    }
    if (!/^\d{4}-\d{2}-\d{2}-.+\.md$/.test(third)) {
      errors.push(`structure: ${entry.path} — filename must be yyyy-mm-dd-topic.md`)
    }
  }
  return errors
}

/** Layout and header rules for one file below `.agents/notes/archived/`. */
function archivedTreeErrors(entry, segments) {
  const errors = []
  const [, cls, base, ...rest] = segments
  if (segments.length === 2) {
    if (!NOTE_ARCHIVE_ROOT_FILES.has(cls)) errors.push(`structure: ${entry.path} — unexpected root file in archived/`)
    return errors
  }
  if (segments.length !== 3 || rest.length > 0 || cls === undefined || base === undefined) {
    errors.push(`structure: ${entry.path} — expected archived/{class}/yyyy-mm-dd-topic.md`)
    return errors
  }
  if (!NOTE_CLASSES.includes(cls)) {
    errors.push(`structure: ${entry.path} — unknown class folder "${cls}" (allowed: ${NOTE_CLASSES.join(', ')})`)
    return errors
  }
  if (!/^\d{4}-\d{2}-\d{2}-.+\.md$/.test(base)) {
    errors.push(`structure: ${entry.path} — filename must be yyyy-mm-dd-topic.md`)
    return errors
  }
  if (typeof entry.text === 'string') errors.push(...archivedHeaderErrors(entry.path, entry.text, base.slice(0, 10), cls))
  return errors
}

/** The frozen header of an archived note: implemented status, Archived line, Date, Class. */
function archivedHeaderErrors(rel, doc, filenameDate, cls) {
  const errors = []
  const lines = doc.split('\n')
  if (!lines[0]?.startsWith('# Decision: ')) errors.push(`${rel}: title must start with "# Decision:"`)
  if (lines[1] !== '') errors.push(`${rel}: line 2 must be blank`)
  if (lines[2] !== 'Status: implemented') errors.push(`${rel}: line 3 must be "Status: implemented"`)
  const archived = /^Archived: (\d{4}-\d{2}-\d{2})$/.exec(lines[3] ?? '')?.[1]
  if (archived === undefined || !validDate(archived)) {
    errors.push(`${rel}: line 4 must be "Archived: YYYY-MM-DD" with a valid date`)
  } else if (archived < filenameDate) {
    errors.push(`${rel}: archive date ${archived} predates the note filename`)
  }
  const date = /^Date: (\d{4}-\d{2}-\d{2})$/.exec(lines[4] ?? '')?.[1]
  if (date === undefined || date !== filenameDate) {
    errors.push(`${rel}: line 5 must be "Date: ${filenameDate}" matching the filename`)
  }
  const declaredClass = /^Class: (.+)$/.exec(lines[5] ?? '')?.[1]
  if (declaredClass !== cls) errors.push(`${rel}: line 6 must be "Class: ${cls}" matching the folder`)
  return errors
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
