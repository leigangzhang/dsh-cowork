/**
 * Invariant, status, and record rules plus the verification-contract entry.
 *
 * `tests/acceptance/invariants.json` owns what the plugin promises its user and
 * `tests/acceptance/journeys.json` owns the user paths that must exercise those
 * promises. This module judges the invariant rows and their status agreement,
 * the decision-record references, and assembles the full rule run. The evidence
 * and journey rules live in sibling modules; every function stays small enough
 * for the reviewed complexity baseline.
 *
 * The rules are V1 rules. Evidence lifecycle (exact check names, release
 * evidence, executed negative controls) and lane derivation from `reach` belong
 * to PLAN-V0.3 V3/V4/V8; this module records the structure those steps fill.
 */

import {
  DEFAULT_FIDELITY,
  FAILING_EXPECTED,
  FINDING,
  FORMAT_VERSION,
  INVARIANT_ID,
  INVARIANT_REF,
  KI_ID,
  NO_CHANGE_STATEMENT,
  REACH,
  SEVERITIES,
  STATUSES,
  addProblems,
  hasHeading,
  isNonEmptyString,
  isNonEmptyStringArray,
  isObject,
  isStringArray,
  oneOf,
  ownerList,
  rule,
  ruleProblems,
} from './invariant-rules.mjs'
import { rowsProblems } from './invariant-checks.mjs'
import { coverageProblems, environmentProblems, journeyList, journeysProblems } from './invariant-journeys.mjs'

// ---------------------------------------------------------------------------
// status agreement
// ---------------------------------------------------------------------------

/**
 * Problems in a `holds` claim.
 *
 * Every check must pass, no reproduction may be active, and at least one
 * passing check must run in a default-fidelity environment: proof that comes
 * only from a variant or test-only environment cannot support a user promise.
 *
 * @param {string} id Invariant id for messages.
 * @param {object[]} checks The invariant's checks.
 * @param {object[]} reproductions The invariant's reproductions.
 * @param {Set<string>} defaultEnvIds Registered environments whose fidelity is `default`.
 * @returns {string[]} Violations.
 */
function holdsProblems(id, checks, reproductions, defaultEnvIds) {
  const problems = []
  const notPassing = checks.find((check) => check.state !== 'passing')
  if (notPassing !== undefined) problems.push(`${id}: holds requires every check passing; ${notPassing.id} is ${notPassing.state}`)
  if (reproductions.length > 0) problems.push(`${id}: holds must not carry a reproduction`)
  const defaultProof = checks.some((check) => check.state === 'passing' && defaultEnvIds.has(check.env))
  if (!defaultProof) problems.push(`${id}: holds needs a passing check in a ${DEFAULT_FIDELITY} fidelity environment`)
  return problems
}

/**
 * Problems where every check passes and no reproduction is active, so the only
 * truthful status is `holds`.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {object[]} checks The invariant's checks.
 * @param {object[]} reproductions The invariant's reproductions.
 * @returns {string[]} Violations.
 */
function expectedHoldsProblems(id, invariant, checks, reproductions) {
  const allPassing = checks.length > 0 && checks.every((check) => check.state === 'passing')
  if (!allPassing || reproductions.length > 0 || invariant.status === 'holds') return []
  return [`${id}: every check passes and no reproduction is active, so status must be holds`]
}

/**
 * Problems where an active reproduction contradicts the declared status.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {object[]} reproductions The invariant's reproductions.
 * @returns {string[]} Violations.
 */
function reproductionStatusProblems(id, invariant, reproductions) {
  return ruleProblems(id, [
    rule(reproductions.length === 0 || invariant.status === 'violated', 'a reproduction requires status violated'),
  ])
}

/**
 * Problems in a `violated` claim's sources and owner.
 *
 * @param {string} id Invariant id for messages.
 * @param {string[]} sources Declared sources.
 * @param {string[]} owner Declared owners.
 * @returns {string[]} Violations.
 */
function violatedProblems(id, sources, owner) {
  return ruleProblems(id, [
    rule(sources.some((source) => FINDING.test(source) || KI_ID.test(source)), 'a violated invariant must cite at least one finding or KI'),
    rule(owner.length > 0, 'a violated invariant must name its owner'),
  ])
}

/**
 * Problems in an `unverified` claim's proof of what is still open.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {object[]} checks The invariant's checks.
 * @returns {string[]} Violations.
 */
function unverifiedProblems(id, invariant, checks) {
  return ruleProblems(id, [
    rule(isNonEmptyString(invariant.nextAction), 'an unverified invariant needs a nextAction'),
    rule(!checks.every((check) => check.state === 'passing'), 'an unverified invariant must name at least one missing or blocked check'),
  ])
}

/**
 * Problems in the default-fidelity coverage a non-unverified claim owes.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {object[]} checks The invariant's checks.
 * @param {Set<string>} defaultEnvIds Registered environments whose fidelity is `default`.
 * @returns {string[]} Violations.
 */
function defaultEnvProblems(id, invariant, checks, defaultEnvIds) {
  return ruleProblems(id, [
    rule(
      invariant.status === 'unverified' || checks.some((check) => defaultEnvIds.has(check.env)),
      `no check runs in a ${DEFAULT_FIDELITY} fidelity environment`,
    ),
  ])
}

/**
 * Problems in one invariant's declared status, given its checks and
 * reproductions.
 *
 * The V1 rule is directional so hand-written violation evidence stays honest:
 * `holds` must be mechanically true, a reproduction forces `violated`, and
 * `unverified` must name what is still unproven. Recomputing `violated` from a
 * reproduction runner is V3 work. The V2 rule adds that a `holds` claim needs
 * at least one passing check in a default-fidelity environment.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {string[]} sources Declared sources.
 * @param {string[]} owner Declared owners.
 * @param {Set<string>} defaultEnvIds Registered environments whose fidelity is `default`.
 * @returns {string[]} Violations.
 */
function statusProblems(id, invariant, sources, owner, defaultEnvIds) {
  const checks = Array.isArray(invariant.checks) ? invariant.checks : []
  const reproductions = Array.isArray(invariant.reproductions) ? invariant.reproductions : []
  const problems = []
  if (invariant.status === 'holds') addProblems(problems, holdsProblems(id, checks, reproductions, defaultEnvIds))
  addProblems(problems, expectedHoldsProblems(id, invariant, checks, reproductions))
  addProblems(problems, reproductionStatusProblems(id, invariant, reproductions))
  if (invariant.status === 'violated') addProblems(problems, violatedProblems(id, sources, owner))
  if (invariant.status === 'unverified') addProblems(problems, unverifiedProblems(id, invariant, checks))
  addProblems(problems, defaultEnvProblems(id, invariant, checks, defaultEnvIds))
  return problems
}

// ---------------------------------------------------------------------------
// invariants
// ---------------------------------------------------------------------------

/**
 * Problems in an invariant's statement.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when present.
 */
function statementRule(invariant) {
  return rule(isNonEmptyString(invariant.statement), 'statement is required')
}

/**
 * Problems in an invariant's rationale.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when present.
 */
function rationaleRule(invariant) {
  return rule(isNonEmptyString(invariant.rationale), 'rationale is required')
}

/**
 * Problems in an invariant's severity.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when allowed.
 */
function severityRule(invariant) {
  return rule(oneOf(invariant.severity, SEVERITIES), `severity ${String(invariant.severity)} must be one of ${SEVERITIES.join('|')}`)
}

/**
 * Problems in an invariant's owner list.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when the list is valid.
 */
function ownerRule(invariant) {
  return rule(ownerList(invariant.owner), 'owner must be a non-empty array of R<n> or V<n>')
}

/**
 * Problems in an invariant's decisions list.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when the list is valid.
 */
function decisionsRule(invariant) {
  return rule(isStringArray(invariant.decisions), 'decisions must be an array of paths')
}

/**
 * Problems in an invariant's sources list.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when the list is valid.
 */
function sourcesRule(invariant) {
  return rule(isStringArray(invariant.sources) && invariant.sources.length > 0, 'sources must be a non-empty array of finding ids, KI ids, or paths')
}

/**
 * Problems in an invariant's journeys list.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when the list is valid.
 */
function journeysRule(invariant) {
  return rule(isNonEmptyStringArray(invariant.journeys), 'journeys must be a non-empty array of journey ids')
}

/**
 * Problems in an invariant's reach set.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when the set is valid.
 */
function reachRule(invariant) {
  return rule(
    isNonEmptyStringArray(invariant.reach) && invariant.reach.every((value) => oneOf(value, REACH)),
    `reach must be a non-empty array from ${REACH.join('|')}`,
  )
}

/**
 * Problems in an invariant's status value.
 *
 * @param {object} invariant The invariant record.
 * @returns {string | null} A problem, or null when allowed.
 */
function statusRule(invariant) {
  return rule(oneOf(invariant.status, STATUSES), `status ${String(invariant.status)} is not allowed`)
}

/**
 * Problems in an invariant's id and its uniqueness.
 *
 * @param {string} id Invariant id.
 * @param {Set<string>} seen Invariant ids seen so far, updated in place.
 * @returns {string[]} Violations.
 */
function invariantIdProblems(id, seen) {
  const duplicate = rule(!seen.has(id), 'duplicate invariant id')
  seen.add(id)
  const problems = duplicate === null ? [] : [`${id}: ${duplicate}`]
  const malformed = [rule(INVARIANT_ID.test(id), 'id must match INV-<AREA>-<n>')].filter((problem) => problem !== null)
  return addProblems(problems, malformed.map((problem) => `${id}: ${problem}`))
}

/**
 * Problems in an invariant's `sources` references.
 *
 * @param {string} id Invariant id for messages.
 * @param {string[]} sources Declared sources.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function sourceProblems(id, sources, fileExists) {
  return sources
    .filter((source) => !FINDING.test(source) && !KI_ID.test(source) && !fileExists(source))
    .map((source) => `${id}: source ${source} is neither a finding id, a KI id, nor an existing file`)
}

/**
 * Problems in an invariant's `decisions` references.
 *
 * @param {string} id Invariant id for messages.
 * @param {string[]} decisions Declared decision record paths.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function decisionProblems(id, decisions, fileExists) {
  return decisions
    .filter((path) => !fileExists(path))
    .map((path) => `${id}: decision record ${path} does not exist`)
}

/**
 * Problems in an invariant's journey references.
 *
 * @param {string} id Invariant id for messages.
 * @param {string[]} journeys Declared journey ids.
 * @param {Set<string>} knownJourneys Journey ids declared by the journey catalog.
 * @returns {string[]} Violations.
 */
function journeyLinkProblems(id, journeys, knownJourneys) {
  return journeys
    .filter((journey) => !knownJourneys.has(journey))
    .map((journey) => `${id}: journey ${journey} is not in tests/acceptance/journeys.json`)
}

/**
 * Problems in an invariant's nested reference fields.
 *
 * @param {object} invariant The invariant record.
 * @param {object} ids Shared ids, journeys, and probes.
 * @returns {string[]} Violations.
 */
function invariantReferenceProblems(invariant, ids) {
  const sources = isStringArray(invariant.sources) ? invariant.sources : []
  const decisions = isStringArray(invariant.decisions) ? invariant.decisions : []
  const journeys = isStringArray(invariant.journeys) ? invariant.journeys : []
  const problems = []
  addProblems(problems, sourceProblems(invariant.id, sources, ids.ctx.fileExists))
  addProblems(problems, decisionProblems(invariant.id, decisions, ids.ctx.fileExists))
  addProblems(problems, journeyLinkProblems(invariant.id, journeys, ids.knownJourneys))
  return problems
}

/**
 * Problems in an invariant's checks shape.
 *
 * @param {object} invariant The invariant record.
 * @returns {string[]} Violations.
 */
function checksShapeProblems(invariant) {
  return ruleProblems(invariant.id, [
    rule(!Array.isArray(invariant.checks) || invariant.checks.length > 0, 'checks must not be empty'),
  ])
}

/**
 * Problems in one invariant's shape and references.
 *
 * @param {object} invariant The invariant record.
 * @param {object} ids Shared id sets, known journeys, and probes.
 * @returns {{ problems: string[], legacy: string[] }} Violations and legacy evidence refs.
 */
function invariantBodyProblems(invariant, ids) {
  const problems = ruleProblems(invariant.id, [
    statementRule(invariant),
    rationaleRule(invariant),
    severityRule(invariant),
    ownerRule(invariant),
    decisionsRule(invariant),
    sourcesRule(invariant),
    journeysRule(invariant),
    reachRule(invariant),
    statusRule(invariant),
  ])
  addProblems(problems, checksShapeProblems(invariant))
  const rows = rowsProblems(invariant.id, invariant, ids)
  addProblems(problems, rows.problems)
  addProblems(problems, invariantReferenceProblems(invariant, ids))
  const sources = isStringArray(invariant.sources) ? invariant.sources : []
  const owner = isStringArray(invariant.owner) ? invariant.owner : []
  addProblems(problems, statusProblems(invariant.id, invariant, sources, owner, ids.ctx.defaultEnvIds))
  return { problems, legacy: rows.legacy }
}

/**
 * Problems in one invariant.
 *
 * @param {number} index Position label for messages.
 * @param {unknown} invariant The invariant record.
 * @param {object} ids Shared id sets, known journeys, and probes.
 * @returns {{ problems: string[], legacy: string[] }} Violations and legacy evidence refs.
 */
function invariantProblems(index, invariant, ids) {
  if (!isObject(invariant) || !isNonEmptyString(invariant.id)) {
    return { problems: [`invariants[${index}]: id must be a non-empty string`], legacy: [] }
  }
  const idProblems = invariantIdProblems(invariant.id, ids.invariants)
  const body = invariantBodyProblems(invariant, ids)
  return { problems: addProblems(idProblems, body.problems), legacy: body.legacy }
}

// ---------------------------------------------------------------------------
// decision records and templates
// ---------------------------------------------------------------------------

/**
 * The body of one level-two Markdown section.
 *
 * @param {string} text Document text.
 * @param {string} heading Exact heading line.
 * @returns {string | null} Body text, or null when the heading is absent.
 */
function sectionBody(text, heading) {
  const lines = text.split('\n')
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) return null
  const body = []
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s/.test(lines[index])) break
    body.push(lines[index])
  }
  return body.join('\n')
}

/**
 * Problems from an `## Invariant impact` body that neither lists an id nor
 * says that no product invariant moves.
 *
 * @param {string} path Record path for messages.
 * @param {string} body Section body.
 * @param {Set<string>} invariantIds Catalog invariant ids.
 * @returns {string[]} Violations.
 */
function impactBodyProblems(path, body, invariantIds) {
  const empty = body.trim() === ''
  if (empty) return [`${path}: ## Invariant impact is empty`]
  const listed = [...body.matchAll(INVARIANT_REF)].some(([match]) => invariantIds.has(match))
  const stated = NO_CHANGE_STATEMENT.test(body)
  return listed || stated ? [] : [`${path}: ## Invariant impact must list invariant ids or state that the change does not alter a product invariant`]
}

/**
 * Problems in one decision record's invariant references.
 *
 * @param {{ path: string, text: string }} note Decision record.
 * @param {Set<string>} invariantIds Catalog invariant ids.
 * @returns {string[]} Violations.
 */
function noteProblems(note, invariantIds) {
  const problems = []
  for (const [match] of note.text.matchAll(INVARIANT_REF)) {
    if (!invariantIds.has(match)) problems.push(`${note.path}: unknown invariant id ${match}`)
  }
  const body = sectionBody(note.text, '## Invariant impact')
  if (body === null) return problems
  return addProblems(problems, impactBodyProblems(note.path, body, invariantIds))
}

/**
 * Problems in a template's impact section body.
 *
 * @param {{ path: string, text: string }} template Template document.
 * @returns {string[]} Violations.
 */
function templateSectionProblem(template) {
  const body = sectionBody(template.text, '## Invariant impact')
  if (body === null) return [`${template.path}: missing ## Invariant impact`]
  if (body.trim() === '') return [`${template.path}: ## Invariant impact is empty`]
  return []
}

/**
 * Problems in the placement of a template's impact section.
 *
 * @param {{ path: string, text: string }} template Template document.
 * @returns {string[]} Violations.
 */
function templateOrderProblems(template) {
  const before = template.path.includes('/implemented/') ? '## Decision' : '## Proposal'
  const after = '## Alternatives considered'
  const at = template.text.indexOf('## Invariant impact')
  const ordered = template.text.indexOf(`${before}\n`) < at && at < template.text.indexOf(`${after}\n`)
  if (hasHeading(template.text, before) && hasHeading(template.text, after) && ordered) return []
  return [`${template.path}: ## Invariant impact must sit between ${before} and ${after}`]
}

/**
 * Problems from every template's impact section and its placement.
 *
 * @param {Array<{ path: string, text: string }>} templates Template documents.
 * @returns {string[]} Violations.
 */
function templateProblems(templates) {
  return templates.flatMap((template) => [...templateSectionProblem(template), ...templateOrderProblems(template)])
}

// ---------------------------------------------------------------------------
// catalog orchestration
// ---------------------------------------------------------------------------

/**
 * Problems from raw catalog texts that still name the retired check state.
 *
 * @param {string[]} rawTexts Catalog and journey texts.
 * @returns {string[]} Violations.
 */
function rawTextProblems(rawTexts) {
  return rawTexts
    .filter((text) => text.includes(FAILING_EXPECTED))
    .map(() => `catalog: ${FAILING_EXPECTED} is no longer a check state; record current wrong behaviour as a reproduction`)
}

/**
 * Whether the invariant catalog has the V2 shape.
 *
 * @param {unknown} catalog Parsed `tests/acceptance/invariants.json`.
 * @returns {boolean} True when the shape is usable.
 */
function catalogShape(catalog) {
  return isObject(catalog) && catalog.formatVersion === FORMAT_VERSION && Array.isArray(catalog.invariants)
}

/**
 * Map one field id to each record that carries it.
 *
 * @param {object[]} records Records with an `id` field.
 * @returns {Map<string, object>} Records by id.
 */
function byId(records) {
  return new Map(records.filter((record) => isObject(record) && isNonEmptyString(record.id)).map((record) => [record.id, record]))
}

/**
 * The manifest's keyless scenario ids.
 *
 * @param {unknown} manifest Parsed `tests/e2e/manifest.json`.
 * @returns {Set<string>} Keyless scenario ids.
 */
function keylessScenarioIds(manifest) {
  return new Set((manifest?.scenarios ?? [])
    .filter((scenario) => scenario?.mode === 'keyless')
    .map((scenario) => scenario.id))
}

/**
 * Problems in every invariant, collected with shared id sets.
 *
 * @param {object[]} invariants Catalog invariants.
 * @param {object} ids Shared id sets, known journeys, and probes.
 * @returns {{ problems: string[], legacy: string[] }} Violations and legacy evidence refs.
 */
function invariantsProblems(invariants, ids) {
  const results = invariants.map((invariant, index) => invariantProblems(index, invariant, ids))
  return { problems: results.flatMap((result) => result.problems), legacy: results.flatMap((result) => result.legacy) }
}

/**
 * Every violation in the executable verification contract.
 *
 * @param {object} input
 * @param {unknown} input.catalog Parsed `tests/acceptance/invariants.json`.
 * @param {unknown} input.journeys Parsed `tests/acceptance/journeys.json`.
 * @param {unknown} input.environments Parsed `tests/acceptance/environments.json`.
 * @param {unknown} input.manifest Parsed `tests/e2e/manifest.json`.
 * @param {Array<{ path: string, text: string }>} input.notes Decision records under `.agents/notes/`.
 * @param {Array<{ path: string, text: string }>} input.templates The proposed and implemented templates.
 * @param {string[]} input.sourceFiles Repo-relative product source files under `src/`.
 * @param {(path: string) => boolean} input.fileExists Repo-relative file probe.
 * @param {(path: string) => string} input.readText Repo-relative file reader.
 * @param {string[]} [input.rawTexts] Texts whose `failing-expected` mentions are red.
 * @returns {{ problems: string[], legacy: string[] }} One message per violation and the scenario-level evidence refs awaiting V3 migration.
 */
export function invariantCatalogProblems({
  catalog,
  journeys,
  environments,
  manifest,
  notes,
  templates,
  sourceFiles,
  fileExists,
  readText,
  rawTexts = [],
}) {
  const env = environmentProblems(environments, fileExists)
  const problems = addProblems([...env.problems], rawTextProblems(rawTexts))
  if (!catalogShape(catalog)) {
    return { problems: addProblems(problems, [`invariants: formatVersion must be ${FORMAT_VERSION} and invariants an array`]), legacy: [] }
  }
  const invariantById = byId(catalog.invariants)
  const journeyById = byId(journeyList(journeys))
  const ctx = {
    keylessIds: keylessScenarioIds(manifest),
    envIds: env.ids,
    defaultEnvIds: env.defaultIds,
    fileExists,
    readText,
  }
  const ids = { invariants: new Set(), knownJourneys: new Set(journeyById.keys()), checkIds: new Set(), reproductionIds: new Set(), ctx }
  const invariants = invariantsProblems(catalog.invariants, ids)
  addProblems(problems, invariants.problems)
  const journeyState = { seen: new Set(), knownInvariants: invariantById, envIds: env.ids, sourceFiles, ctx }
  addProblems(problems, journeysProblems(journeys, journeyState))
  addProblems(problems, coverageProblems({ invariantById, journeyById, sourceFiles }))
  addProblems(problems, notes.flatMap((note) => noteProblems(note, ids.invariants)))
  addProblems(problems, templateProblems(templates))
  return { problems, legacy: [...new Set(invariants.legacy)].sort() }
}
