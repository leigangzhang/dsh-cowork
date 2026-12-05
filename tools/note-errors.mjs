/**
 * Decision-record lifecycle rules for `.agents/notes/`.
 *
 * `noteErrors` validates one record or template against the lifecycle its path
 * names: required sections, proposal-era headings, the metadata lines, and the
 * criterion bullets. `tools/check-invariants.mjs` imports it so the executable
 * check and its self-test cases share one home.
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
