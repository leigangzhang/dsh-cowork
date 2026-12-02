/**
 * The release-evidence contract.
 *
 * `tests/acceptance/evidence/release.json` is the only release evidence source:
 * it records the HEAD, the worktree digest, the packed artifact, every passing
 * check's execution and negative control, and every reproduction's result.
 * `npm run check` validates its structure against the catalog; `npm run
 * verify:evidence` additionally binds it to the current HEAD, artifact, catalog,
 * and worktree. Statuses are recomputed from these rows, never hand-written.
 *
 * This module is pure: the caller supplies the parsed files and the git/artifact
 * facts, so the CLI and the tests judge the same rules.
 */

import { rule, ruleProblems } from './invariant-rules.mjs'

const SHA = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
const STATUSES = ['holds', 'violated', 'unverified']
const SEVERITIES = ['critical', 'high', 'medium', 'low']

/** Paths that may change after the recorded HEAD without invalidating the evidence. */
const EVIDENCE_ONLY_PREFIXES = [
  'tests/acceptance/evidence/',
  'tests/e2e/evidence/',
  'docs/',
  '.agents/notes/',
]
/** Single evidence-neutral files. */
const EVIDENCE_ONLY_FILES = ['README.md']

/**
 * Whether a path is evidence-only: it cannot change the shipped runtime or the
 * evidence's meaning.
 *
 * @param {string} path Repository-relative path.
 * @returns {boolean} True when a later change to this path keeps the evidence current.
 */
export function isEvidenceOnlyPath(path) {
  return EVIDENCE_ONLY_FILES.includes(path) || EVIDENCE_ONLY_PREFIXES.some((prefix) => path.startsWith(prefix))
}

/**
 * The passing checks of the catalog.
 *
 * @param {object} catalog Parsed `tests/acceptance/invariants.json`.
 * @returns {Array<{ invariant: object, check: object }>} Passing checks with their invariants.
 */
function passingChecks(catalog) {
  return (catalog.invariants ?? []).flatMap((invariant) => (invariant.checks ?? [])
    .filter((check) => check.state === 'passing')
    .map((check) => ({ invariant, check })))
}

/**
 * The status a report's rows support for one invariant.
 *
 * @param {object} invariant The invariant record.
 * @param {object|null} report Parsed release evidence, or null.
 * @returns {'holds'|'violated'|'unverified'} The evidence-computed status.
 */
export function computedInvariantStatus(invariant, report) {
  const checkRows = new Map((report?.checks ?? []).map((row) => [row.id, row]))
  const reproductionRows = new Map((report?.reproductions ?? []).map((row) => [row.id, row]))
  const checks = Array.isArray(invariant.checks) ? invariant.checks : []
  const reproductions = Array.isArray(invariant.reproductions) ? invariant.reproductions : []
  const allPassing = checks.length > 0 && checks.every((check) => check.state === 'passing')
  const allProven = allPassing && checks.every((check) => {
    const row = checkRows.get(check.id)
    return row?.status === 'passing' && row.negativeControl?.passed === true
  })
  if (allProven && reproductions.length === 0) return 'holds'
  if (reproductions.length > 0 && reproductions.every((reproduction) => reproductionRows.get(reproduction.id)?.matched === true)) {
    return 'violated'
  }
  return 'unverified'
}

/**
 * The status counts the report's summary must carry.
 *
 * @param {object} catalog Parsed `tests/acceptance/invariants.json`.
 * @param {object|null} report Parsed release evidence, or null.
 * @returns {{ invariants: Record<string, number>, bySeverity: Record<string, Record<string, number>> }} Counts by status and by severity.
 */
export function evidenceSummary(catalog, report) {
  const zero = () => Object.fromEntries(STATUSES.map((status) => [status, 0]))
  const invariants = zero()
  const bySeverity = Object.fromEntries(SEVERITIES.map((severity) => [severity, zero()]))
  for (const invariant of catalog.invariants ?? []) {
    const status = computedInvariantStatus(invariant, report)
    invariants[status] += 1
    const bucket = bySeverity[invariant.severity]
    if (bucket !== undefined) bucket[status] += 1
  }
  return { invariants, bySeverity }
}

/**
 * Problems in a reported check row's invariant, lane, env, and status.
 *
 * @param {object} reported Report row.
 * @param {{ invariant: object, check: object }} expected Catalog check.
 * @returns {string[]} Violations.
 */
function checkIdentityProblems(reported, expected) {
  const { invariant, check } = expected
  const label = `release.json: check ${check.id}`
  return ruleProblems(label, [
    rule(reported.invariant === invariant.id, `invariant must be ${invariant.id}`),
    rule(reported.lane === check.lane, `lane must be ${check.lane}`),
    rule(reported.env === check.env, `env must be ${check.env}`),
    rule(reported.status === 'passing', 'status must be passing'),
  ])
}

/**
 * Problems in a reported check row's evidence list.
 *
 * @param {object} reported Report row.
 * @param {object} check Catalog check.
 * @returns {string[]} Violations.
 */
function checkEvidenceProblems(reported, check) {
  const label = `release.json: check ${check.id}`
  return ruleProblems(label, [
    rule(JSON.stringify(reported.evidence) === JSON.stringify(check.evidence), `evidence must equal the catalog's ${JSON.stringify(check.evidence)}`),
  ])
}

/**
 * Problems in a recorded negative control.
 *
 * @param {object} control Recorded control.
 * @param {object} expectedControl Catalog control.
 * @param {string} label Row label.
 * @returns {string[]} Violations.
 */
function controlRecordProblems(control, expectedControl, label) {
  if (control === null || typeof control !== 'object' || Array.isArray(control)) {
    return [`${label}: negativeControl must record the executed control`]
  }
  return ruleProblems(label, [
    rule(control.kind === expectedControl?.kind, `negativeControl.kind must be ${String(expectedControl?.kind)}`),
    rule(control.expectedFailure === expectedControl?.expectedFailure, "negativeControl.expectedFailure must equal the catalog's fragment"),
    rule(control.passed === true, 'the negative control must pass'),
    rule(typeof control.evidence === 'string' && control.evidence.trim() !== '', 'negativeControl.evidence must say what ran'),
  ])
}

/**
 * Problems in a reported check row against its catalog check.
 *
 * @param {object} reported Report row.
 * @param {{ invariant: object, check: object }} expected Catalog check.
 * @returns {string[]} Violations.
 */
function checkRowProblems(reported, expected) {
  return [
    ...checkIdentityProblems(reported, expected),
    ...checkEvidenceProblems(reported, expected.check),
    ...controlRecordProblems(reported.negativeControl, expected.check.negativeControl, `release.json: check ${expected.check.id}`),
  ]
}

/**
 * Problems in a reported reproduction row's invariant, lane, env, and evidence.
 *
 * @param {object} reported Report row.
 * @param {{ invariant: object, reproduction: object }} expected Catalog reproduction.
 * @returns {string[]} Violations.
 */
function reproductionIdentityProblems(reported, expected) {
  const { invariant, reproduction } = expected
  return ruleProblems(`release.json: reproduction ${reproduction.id}`, [
    rule(reported.invariant === invariant.id, `invariant must be ${invariant.id}`),
    rule(reported.lane === reproduction.lane, `lane must be ${reproduction.lane}`),
    rule(reported.env === reproduction.env, `env must be ${reproduction.env}`),
    rule(JSON.stringify(reported.evidence) === JSON.stringify(reproduction.evidence), `evidence must equal the catalog's ${JSON.stringify(reproduction.evidence)}`),
    rule(reported.expectedFailure === reproduction.expectedFailure, "expectedFailure must equal the catalog's fragment"),
  ])
}

/**
 * Problems in a reported reproduction row's outcome.
 *
 * @param {object} reported Report row.
 * @param {string} label Row label.
 * @returns {string[]} Violations.
 */
function reproductionOutcomeProblems(reported, label) {
  return ruleProblems(label, [
    rule(reported.passed === true, 'the evidence must still reproduce'),
    rule(reported.matched === true, 'the captured failure must contain expectedFailure'),
  ])
}

/**
 * Problems in a reported reproduction row against its catalog reproduction.
 *
 * @param {object} reported Report row.
 * @param {{ invariant: object, reproduction: object }} expected Catalog reproduction.
 * @returns {string[]} Violations.
 */
function reproductionRowProblems(reported, expected) {
  return [
    ...reproductionIdentityProblems(reported, expected),
    ...reproductionOutcomeProblems(reported, `release.json: reproduction ${expected.reproduction.id}`),
  ]
}

/**
 * Problems in the report's version and text identity fields.
 *
 * @param {object} report Parsed release evidence.
 * @param {string} packageVersion Version from `package.json`.
 * @returns {string[]} Violations.
 */
function versionProblems(report, packageVersion) {
  const problems = ruleProblems('release.json', [
    rule(report.formatVersion === 1, 'formatVersion must be 1'),
    rule(report.pluginVersion === packageVersion, `pluginVersion must be ${packageVersion}`),
  ])
  for (const field of ['dshVersion', 'nodeVersion', 'generatedAt']) {
    if (typeof report[field] !== 'string' || report[field].trim() === '') problems.push(`release.json: ${field} must be a non-empty string`)
  }
  return problems
}

/**
 * Problems in the report's commit and artifact digests.
 *
 * @param {object} report Parsed release evidence.
 * @returns {string[]} Violations.
 */
function digestProblems(report) {
  return ruleProblems('release.json', [
    rule(SHA.test(String(report.headSha ?? '')), 'headSha must be a full commit SHA'),
    rule(report.baseSha === null || SHA.test(String(report.baseSha)), 'baseSha must be a full commit SHA or null'),
    rule(SHA256.test(String(report.diffSha256 ?? '')), 'diffSha256 must be a SHA-256'),
    rule(SHA256.test(String(report.artifactSha256 ?? '')), 'artifactSha256 must be a SHA-256'),
    rule(SHA256.test(String(report.catalogSha256 ?? '')), 'catalogSha256 must be a SHA-256'),
  ])
}

/**
 * Problems in the recorded worktree state.
 *
 * @param {object} report Parsed release evidence.
 * @returns {string[]} Violations.
 */
function porcelainProblems(report) {
  return ruleProblems('release.json', [
    rule(Array.isArray(report.porcelain) && report.porcelain.every((path) => typeof path === 'string'), 'porcelain must be an array of paths'),
  ])
}

/**
 * Problems in one recorded command.
 *
 * @param {object} command Recorded command.
 * @param {number} index Command position.
 * @returns {string[]} Violations.
 */
function commandRowProblems(command, index) {
  const where = `release.json: commands[${index}]`
  const fields = ['startedAt', 'finishedAt']
  return [
    ...ruleProblems(where, [
      rule(typeof command?.command === 'string' && command.command.trim() !== '', 'command must be a non-empty string'),
      rule(Number.isInteger(command?.exitCode), 'exitCode must be an integer'),
    ]),
    ...fields
      .filter((field) => typeof command?.[field] !== 'string' || command[field].trim() === '')
      .map((field) => `${where}.${field} must be a non-empty string`),
  ]
}

/**
 * Problems in the recorded command list.
 *
 * @param {object} report Parsed release evidence.
 * @returns {string[]} Violations.
 */
function commandProblems(report) {
  if (!Array.isArray(report.commands) || report.commands.length === 0) {
    return ['release.json: commands must be a non-empty array']
  }
  return report.commands.flatMap((command, index) => commandRowProblems(command, index))
}

/**
 * Problems in the report's identity fields.
 *
 * @param {object} report Parsed release evidence.
 * @param {string} packageVersion Version from `package.json`.
 * @returns {string[]} Violations.
 */
function identityProblems(report, packageVersion) {
  return [
    ...versionProblems(report, packageVersion),
    ...digestProblems(report),
    ...porcelainProblems(report),
    ...commandProblems(report),
  ]
}

/**
 * Problems in the not-run lanes; V8/V9 fill `live` and `budgets`.
 *
 * @param {object} report Parsed release evidence.
 * @returns {string[]} Violations.
 */
function notRunProblems(report) {
  const problems = []
  if (report.live !== null) problems.push('release.json: live must be null until V8 records a live evaluation')
  if (report.budgets !== null) problems.push('release.json: budgets must be null until V8 records budget samples')
  if (!Array.isArray(report.notRun)) return [...problems, 'release.json: notRun must name every lane that did not run']
  for (const lane of ['live', 'budgets']) {
    if (!notRunReason(report.notRun, lane)) problems.push(`release.json: notRun must name a reason for ${lane}`)
  }
  return problems
}

/**
 * Whether the not-run list explains one lane.
 *
 * @param {object[]} rows Declared not-run rows.
 * @param {string} lane Lane name.
 * @returns {boolean} True when a row carries a non-empty reason.
 */
function notRunReason(rows, lane) {
  const row = rows.find((entry) => entry?.lane === lane)
  return row !== undefined && typeof row.reason === 'string' && row.reason.trim() !== ''
}

/**
 * The rows of a report section, indexed by id.
 *
 * @param {unknown} rows Reported rows.
 * @param {string} section Section name for messages.
 * @param {string[]} problems Accumulator.
 * @returns {Map<string, object> | null} Rows by id, or null when the section is malformed.
 */
function rowIndex(rows, section, problems) {
  if (!Array.isArray(rows)) {
    problems.push(`release.json: ${section} must be an array`)
    return null
  }
  const byId = new Map(rows.filter((row) => typeof row?.id === 'string').map((row) => [row.id, row]))
  if (byId.size !== rows.length) problems.push(`release.json: every ${section} row needs a unique string id`)
  return byId
}

/**
 * Problems in the check rows, including missing and extra rows.
 *
 * @param {object} report Parsed release evidence.
 * @param {object} catalog Parsed catalog.
 * @returns {string[]} Violations.
 */
function checkRowsProblems(report, catalog) {
  const problems = []
  const byId = rowIndex(report.checks, 'check', problems)
  if (byId === null) return problems
  for (const expected of passingChecks(catalog)) {
    const row = byId.get(expected.check.id)
    if (row === undefined) problems.push(`release.json: passing check ${expected.check.id} has no measured row`)
    else problems.push(...checkRowProblems(row, expected))
    byId.delete(expected.check.id)
  }
  for (const id of byId.keys()) problems.push(`release.json: check row ${id} does not match a passing check in the catalog`)
  return problems
}

/**
 * Problems in the reproduction rows, including missing and extra rows.
 *
 * @param {object} report Parsed release evidence.
 * @param {object} catalog Parsed catalog.
 * @returns {string[]} Violations.
 */
function reproductionRowsProblems(report, catalog) {
  const problems = []
  const byId = rowIndex(report.reproductions, 'reproduction', problems)
  if (byId === null) return problems
  const expected = catalog.invariants.flatMap((invariant) =>
    (invariant.reproductions ?? []).map((reproduction) => ({ invariant, reproduction })))
  for (const row of expected) {
    const reported = byId.get(row.reproduction.id)
    if (reported === undefined) problems.push(`release.json: reproduction ${row.reproduction.id} has no measured row`)
    else problems.push(...reproductionRowProblems(reported, row))
    byId.delete(row.reproduction.id)
  }
  for (const id of byId.keys()) problems.push(`release.json: reproduction row ${id} does not match an active reproduction in the catalog`)
  return problems
}

/**
 * Problems in the report's row set.
 *
 * @param {object} report Parsed release evidence.
 * @param {object} catalog Parsed `tests/acceptance/invariants.json`.
 * @returns {string[]} Violations.
 */
function rowsProblems(report, catalog) {
  return [...checkRowsProblems(report, catalog), ...reproductionRowsProblems(report, catalog)]
}

/**
 * Problems in the report structure against the catalog and package version.
 *
 * @param {{ report: unknown, catalog: object, packageVersion: string }} input Parsed files.
 * @returns {string[]} Violations.
 */
function structureProblems({ report, catalog, packageVersion }) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    return ['release.json is missing; run `npm run evidence:record` from a clean tested worktree']
  }
  const problems = identityProblems(report, packageVersion)
  if (!Array.isArray(catalog?.invariants)) return [...problems, 'cannot judge release evidence without tests/acceptance/invariants.json']
  problems.push(...rowsProblems(report, catalog), ...notRunProblems(report))
  const expected = evidenceSummary(catalog, report)
  if (JSON.stringify(report.summary) !== JSON.stringify(expected)) {
    problems.push('release.json: summary must equal the status counts recomputed from the evidence rows')
  }
  return problems
}

/**
 * Problems that bind the report to the current tree and artifact.
 *
 * @param {object} input
 * @param {object} input.report Parsed release evidence.
 * @param {string} input.headSha Current HEAD.
 * @param {boolean} input.headAncestor Whether the recorded head is HEAD or an ancestor of it.
 * @param {string[]} input.changedPathsSinceHead Paths changed between the recorded head and HEAD.
 * @param {string} input.catalogSha256 Current `tests/e2e/` digest.
 * @param {string} input.currentDiffSha256 SHA-256 of the current tracked worktree diff.
 * @param {string} input.currentArtifactSha256 SHA-256 of the current packed tarball.
 * @returns {string[]} Violations.
 */
function freshnessProblems({ report, headSha, headAncestor, changedPathsSinceHead, catalogSha256, currentDiffSha256, currentArtifactSha256 }) {
  const problems = []
  if (report.porcelain.length > 0) problems.push('release.json: evidence must be recorded from a clean worktree')
  if (report.diffSha256 !== currentDiffSha256) problems.push('release.json: diffSha256 does not match the current worktree diff')
  if (report.catalogSha256 !== catalogSha256) problems.push('release.json: catalogSha256 does not match the current tests/e2e catalog')
  if (report.artifactSha256 !== currentArtifactSha256) problems.push('release.json: artifactSha256 does not match the current packed tarball')
  if (report.headSha !== headSha) {
    if (!headAncestor) problems.push('release.json: headSha is not an ancestor of HEAD')
    const offending = changedPathsSinceHead.filter((path) => !isEvidenceOnlyPath(path))
    if (offending.length > 0) {
      problems.push(`release.json: runtime files changed after the recorded head: ${offending.join(', ')}; re-record the evidence`)
    }
  }
  return problems
}

/**
 * Every violation in the release evidence.
 *
 * @param {object} input
 * @param {unknown} input.report Parsed `tests/acceptance/evidence/release.json`, or null when absent.
 * @param {object} input.catalog Parsed `tests/acceptance/invariants.json`.
 * @param {string} input.packageVersion Version from `package.json`.
 * @param {'structure'|'full'} [input.mode] Structure only (the `check` gate) or structure plus freshness (release).
 * @param {string} [input.headSha] Current HEAD.
 * @param {boolean} [input.headAncestor] Whether the recorded head is HEAD or an ancestor.
 * @param {string[]} [input.changedPathsSinceHead] Paths changed after the recorded head.
 * @param {string} [input.catalogSha256] Current `tests/e2e/` digest.
 * @param {string} [input.currentDiffSha256] Current worktree diff digest.
 * @param {string} [input.currentArtifactSha256] Current packed tarball digest.
 * @returns {string[]} Violations.
 */
export function releaseEvidenceProblems({
  report,
  catalog,
  packageVersion,
  mode = 'structure',
  headSha = '',
  headAncestor = false,
  changedPathsSinceHead = [],
  catalogSha256 = '',
  currentDiffSha256 = '',
  currentArtifactSha256 = '',
}) {
  const problems = structureProblems({ report, catalog, packageVersion })
  if (mode === 'structure' || problems.length > 0) return problems
  return [...problems, ...freshnessProblems({
    report,
    headSha,
    headAncestor,
    changedPathsSinceHead,
    catalogSha256,
    currentDiffSha256,
    currentArtifactSha256,
  })]
}
