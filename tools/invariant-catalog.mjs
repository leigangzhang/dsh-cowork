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
  ownerTargetProblems,
  rule,
  ruleProblems,
} from './invariant-rules.mjs'
import { rowsProblems, uiBrowserEvidenceProblems } from './invariant-checks.mjs'
import { computedInvariantStatus } from './invariant-evidence.mjs'
import {
  browserJourneyProblems,
  coreJourneyEvidenceProblems,
  coverageProblems,
  environmentProblems,
  journeyList,
  journeysProblems,
  manifestJourneyProblems,
} from './invariant-journeys.mjs'

// ---------------------------------------------------------------------------
// status agreement
// ---------------------------------------------------------------------------

/**
 * The first decision-record date that must carry `## Invariant impact`.
 *
 * V1–V8 records already carry it; older records are grandfathered until their
 * owning step is rebaselined against the V2 verification contract.
 */
const DECISION_IMPACT_SINCE = '2026-12-01'

/**
 * Problems where the declared status disagrees with the status the release
 * evidence supports.
 *
 * `holds` needs every check passing, every passing row measured with a passed
 * negative control, and no active reproduction; `violated` needs its
 * reproductions to still reproduce; everything else is `unverified`. A status
 * is a conclusion from evidence, not a hand-written label.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {object|null} evidence Parsed release evidence.
 * @returns {string[]} Violations.
 */
function statusMatchProblems(id, invariant, evidence) {
  const computed = computedInvariantStatus(invariant, evidence)
  return ruleProblems(id, [
    rule(computed === invariant.status, `declared status ${String(invariant.status)} does not match the evidence-computed ${computed}`),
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
 * Problems in one invariant's declared status, given its checks, reproductions,
 * and the release evidence.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {string[]} sources Declared sources.
 * @param {string[]} owner Declared owners.
 * @param {Set<string>} defaultEnvIds Registered environments whose fidelity is `default`.
 * @param {object|null} evidence Parsed release evidence.
 * @returns {string[]} Violations.
 */
function statusProblems(id, invariant, sources, owner, defaultEnvIds, evidence) {
  const checks = Array.isArray(invariant.checks) ? invariant.checks : []
  const problems = statusMatchProblems(id, invariant, evidence)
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
  return rule(ownerList(invariant.owner), 'owner must be a non-empty array of v0.<minor>/<step>')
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
 * @returns {string[]} Violations.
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
  addProblems(problems, rowsProblems(invariant.id, invariant, ids))
  addProblems(problems, uiBrowserEvidenceProblems(invariant.id, invariant))
  addProblems(problems, invariantReferenceProblems(invariant, ids))
  addProblems(problems, ownerTargetProblems(invariant.owner, ids.ctx.readText).map((problem) => `${invariant.id}: ${problem}`))
  const sources = isStringArray(invariant.sources) ? invariant.sources : []
  const owner = isStringArray(invariant.owner) ? invariant.owner : []
  addProblems(problems, statusProblems(invariant.id, invariant, sources, owner, ids.ctx.defaultEnvIds, ids.ctx.evidence))
  return problems
}

/**
 * Problems in one invariant.
 *
 * @param {number} index Position label for messages.
 * @param {unknown} invariant The invariant record.
 * @param {object} ids Shared id sets, known journeys, and probes.
 * @returns {string[]} Violations.
 */
function invariantProblems(index, invariant, ids) {
  if (!isObject(invariant) || !isNonEmptyString(invariant.id)) {
    return [`invariants[${index}]: id must be a non-empty string`]
  }
  const idProblems = invariantIdProblems(invariant.id, ids.invariants)
  return addProblems(idProblems, invariantBodyProblems(invariant, ids))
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
 * The date a decision record's file name declares, or an empty string.
 *
 * @param {string} path Record path.
 * @returns {string} `YYYY-MM-DD` prefix, or an empty string when absent.
 */
function recordDate(path) {
  return /(\d{4}-\d{2}-\d{2})-/u.exec(path.split('/').at(-1))?.[1] ?? ''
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
  if (body === null) {
    if (recordDate(note.path) >= DECISION_IMPACT_SINCE) {
      problems.push(`${note.path}: ## Invariant impact is required for records dated on or after ${DECISION_IMPACT_SINCE}`)
    }
    return problems
  }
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
 * The environment each manifest scenario declares.
 *
 * @param {unknown} manifest Parsed `tests/e2e/manifest.json`.
 * @returns {Map<string, string>} Scenario id to environment id.
 */
function scenarioEnvironments(manifest) {
  return new Map((manifest?.scenarios ?? [])
    .filter((scenario) => scenario?.id !== undefined && scenario?.env !== undefined)
    .map((scenario) => [scenario.id, scenario.env]))
}

/**
 * The environment each browser manifest scenario declares.
 *
 * @param {object} manifest Parsed `tests/browser/manifest.json`.
 * @returns {Map<string, string>} Scenario id to environment id.
 */
function browserScenarioEnvironments(manifest) {
  return new Map((manifest?.scenarios ?? [])
    .filter((scenario) => scenario?.id !== undefined && scenario?.env !== undefined)
    .map((scenario) => [scenario.id, scenario.env]))
}

/**
 * The manifest's live-model scenario ids.
 *
 * @param {unknown} manifest Parsed `tests/e2e/manifest.json`.
 * @returns {Set<string>} Live-model scenario ids.
 */
function liveScenarioIds(manifest) {
  return new Set((manifest?.scenarios ?? [])
    .filter((scenario) => scenario?.mode === 'live-model')
    .map((scenario) => scenario.id))
}

/**
 * Every catalog budget check by id.
 *
 * @param {unknown} catalog Parsed invariants catalog.
 * @returns {Map<string, object>} Budget checks by id.
 */
function budgetChecks(catalog) {
  return new Map((catalog?.invariants ?? [])
    .flatMap((invariant) => invariant?.checks ?? [])
    .filter((check) => check?.lane === 'budget')
    .map((check) => [check.id, check]))
}

/**
 * Problems in every invariant, collected with shared id sets.
 *
 * @param {object[]} invariants Catalog invariants.
 * @param {object} ids Shared id sets, known journeys, and probes.
 * @returns {string[]} Violations.
 */
function invariantsProblems(invariants, ids) {
  return invariants.flatMap((invariant, index) => invariantProblems(index, invariant, ids))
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
 * @param {Map<string, { names: Map<string, number>, problems: string[] }>} input.scenarioChecks Static check ledger by keyless scenario id.
 * @param {Map<string, { scenario: string, check: string }>} input.faults Registered keyless E2E faults.
 * @param {object} [input.browserManifest] Parsed `tests/browser/manifest.json`.
 * @param {Map<string, { names: Map<string, number>, problems: string[] }>} [input.browserChecks] Browser scenario static ledgers.
 * @param {string[]} [input.browserLedgerProblems] Problems found while scanning browser scenario modules.
 * @param {Map<string, { scenario: string, check: string }>} [input.browserFaults] Registered browser faults.
 * @param {Map<string, { metric: string }>} [input.budgetFaults] Registered over-budget faults.
 * @param {Map<string, number>} [input.transcriptClaims] Transcript claim counts by `suite#claim`.
 * @param {Map<string, { suite: string, claim: string, description: string }>} [input.transcriptFaults] Registered transcript faults.
 * @param {string[]} [input.scenarioLedgerProblems] Dynamic or duplicated check names found while scanning scenario sources.
 * @param {object|null} input.evidence Parsed `tests/acceptance/evidence/release.json`, or null when absent.
 * @param {string[]} [input.rawTexts] Texts whose `failing-expected` mentions are red.
 * @returns {string[]} One message per violation.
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
  scenarioChecks,
  scenarioLedgerProblems = [],
  faults,
  browserManifest = null,
  browserChecks = new Map(),
  browserLedgerProblems = [],
  browserFaults = new Map(),
  budgetFaults = new Map(),
  transcriptClaims = new Map(),
  transcriptFaults = new Map(),
  evidence,
  rawTexts = [],
}) {
  const env = environmentProblems(environments, fileExists, readText)
  const problems = addProblems([...env.problems], [...scenarioLedgerProblems, ...browserLedgerProblems, ...rawTextProblems(rawTexts)])
  if (!catalogShape(catalog)) {
    return addProblems(problems, [`invariants: formatVersion must be ${FORMAT_VERSION} and invariants an array`])
  }
  const invariantById = byId(catalog.invariants)
  const journeyById = byId(journeyList(journeys))
  addProblems(problems, manifestJourneyProblems(manifest, new Set(journeyById.keys())))
  addProblems(problems, browserJourneyProblems(browserManifest, new Set(journeyById.keys())))
  const ctx = {
    keylessIds: keylessScenarioIds(manifest),
    liveIds: liveScenarioIds(manifest),
    scenarioEnvs: scenarioEnvironments(manifest),
    scenarioChecks,
    budgetChecks: budgetChecks(catalog),
    faults,
    browserIds: new Set((browserManifest?.scenarios ?? []).map((scenario) => scenario.id)),
    browserEnvs: browserScenarioEnvironments(browserManifest),
    browserChecks,
    browserFaults,
    budgetFaults,
    transcriptClaims,
    transcriptFaults,
    evidence,
    envIds: env.ids,
    defaultEnvIds: env.defaultIds,
    fileExists,
    readText,
  }
  const ids = { invariants: new Set(), knownJourneys: new Set(journeyById.keys()), checkIds: new Set(), reproductionIds: new Set(), ctx }
  addProblems(problems, invariantsProblems(catalog.invariants, ids))
  addProblems(problems, coreJourneyEvidenceProblems(journeyList(journeys), catalog.invariants, manifest))
  const journeyState = { seen: new Set(), knownInvariants: invariantById, envIds: env.ids, sourceFiles, ctx }
  addProblems(problems, journeysProblems(journeys, journeyState))
  addProblems(problems, coverageProblems({ invariantById, journeyById, sourceFiles }))
  addProblems(problems, notes.flatMap((note) => noteProblems(note, ids.invariants)))
  addProblems(problems, templateProblems(templates))
  return problems
}
