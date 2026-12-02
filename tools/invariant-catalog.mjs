/**
 * Pure validators for the executable verification contract.
 *
 * `tests/acceptance/invariants.json` owns what the plugin promises its user;
 * `tests/acceptance/journeys.json` owns the user paths that must exercise those
 * promises. Both are data, and this module is the rule set that decides whether
 * the data is complete, internally consistent, and connected to decision
 * records. Everything here is a pure function: callers pass parsed JSON plus
 * repository probes, so `npm run check`, `npm run check:self-test`, and the
 * owning guard test all run the same rules without a second copy.
 *
 * The rules are V1 rules. Evidence lifecycle (exact check names, release
 * evidence, executed negative controls) and lane derivation from `reach` belong
 * to PLAN-V0.3 V3/V4/V8; this module records the structure those steps fill.
 */

import { patternMatches } from './doc-gate-engine.mjs'

/** Catalog format owned by PLAN-V0.3 V1. */
export const FORMAT_VERSION = 2
/** Environment registry format is still the V1-era format; V2 upgrades it. */
export const ENVIRONMENT_FORMAT_VERSION = 1

export const STATUSES = ['holds', 'violated', 'unverified']
export const SEVERITIES = ['critical', 'high', 'medium', 'low']
export const REACH = ['state', 'external-boundary', 'user-flow', 'cross-process', 'ui', 'model', 'nonfunctional']
export const LANES = ['unit', 'seam', 'keyless-e2e', 'browser', 'live', 'budget']
export const CHECK_STATES = ['passing', 'missing', 'blocked']
export const CHECK_SOURCES = ['plan', 'homepage', 'livetest', 'ki']

/** A responsible proposal step, e.g. `R8` or `V8`. */
export const OWNER = /^(?:R\d+|V\d+)$/
/** A reconnaissance finding id, e.g. `H1` or `L12`. */
export const FINDING = /^[A-Z]\d+$/
/** A known-issue row id, e.g. `KI-26`. */
export const KI_ID = /^KI-\d+$/
export const INVARIANT_ID = /^INV-[A-Z]+-\d+$/
export const JOURNEY_ID = /^J-[A-Z0-9-]+$/

/** The one glob a journey may not use: it would prove nothing about ownership. */
const CATCH_ALL_PATH = /^src(?:\/\*\*|\/\*\*\/\*)$/
/** A token that promises a product invariant in a note without listing one. */
const NO_CHANGE_STATEMENT = /不改变(?:任何)?产品承诺|不新增(?:任何)?产品不变量|does not change a product invariant|no product invariant/i
const INVARIANT_REF = /\bINV-[A-Z]+-\d+\b/g
const FAILING_EXPECTED = 'failing-expected'
const DEFAULT_ENV = 'default'
const SEAM_SIDES = ['producer', 'consumer']

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
const isString = (value) => typeof value === 'string'
const isStringArray = (value) => Array.isArray(value) && value.every(isString)
const isNonEmptyStringArray = (value) => Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
const isPositiveNumber = (value) => Number.isFinite(value) && value > 0

function oneOf(value, allowed) {
  return allowed.includes(value)
}

/**
 * Whether `text` registers a test whose name is exactly `name` as a string
 * literal; nested `t.test(...)` counts too.
 *
 * @param {string} text Test-file source.
 * @param {string} name The literal test name.
 * @returns {boolean} True when a `test(` call opens with that literal.
 */
export function registersTest(text, name) {
  return ["'", '"', '`'].some((quote) => text.includes(`test(${quote}${name}${quote}`))
}

/**
 * Problems in one environment registry.
 *
 * @param {unknown} environments Parsed `tests/acceptance/environments.json`.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {{ problems: string[], ids: Set<string> }} Violations and registered ids.
 */
function environmentProblems(environments, fileExists) {
  if (!isObject(environments) || environments.formatVersion !== ENVIRONMENT_FORMAT_VERSION || !Array.isArray(environments.environments)) {
    return {
      problems: [`environments: formatVersion must be ${ENVIRONMENT_FORMAT_VERSION} and environments an array`],
      ids: new Set(),
    }
  }
  const problems = []
  const ids = new Set()
  for (const [index, env] of environments.environments.entries()) {
    if (!isObject(env) || !isNonEmptyString(env.id)) {
      problems.push(`environments[${index}]: id must be a non-empty string`)
      continue
    }
    if (ids.has(env.id)) problems.push(`environment ${env.id}: duplicate id`)
    ids.add(env.id)
    if (!isNonEmptyString(env.description)) problems.push(`environment ${env.id}: description is required`)
    if (env.id !== DEFAULT_ENV && !isNonEmptyString(env.reason)) {
      problems.push(`environment ${env.id}: a non-default environment must state its reason`)
    }
    if (!isNonEmptyStringArray(env.sources)) {
      problems.push(`environment ${env.id}: sources must be a non-empty array of paths`)
    } else {
      for (const path of env.sources) {
        if (!fileExists(path)) problems.push(`environment ${env.id}: source ${path} does not exist`)
      }
    }
  }
  if (!ids.has(DEFAULT_ENV)) problems.push(`environments: the ${DEFAULT_ENV} environment is not registered`)
  return { problems, ids }
}

/**
 * Problems in an evidence reference.
 *
 * A V1 reference is `<test file>#<test name>` or the scenario-level
 * `e2e:<scenario>`. The scenario-level form cannot name a check, so it is
 * reported as legacy for the V3 migration instead of being treated as proof.
 *
 * @param {string} label Check or reproduction label for messages.
 * @param {string} ref Evidence reference.
 * @param {{ fileExists: (path: string) => boolean, readText: (path: string) => string, keylessIds: Set<string> }} ctx Probes and keyless scenario ids.
 * @returns {{ problems: string[], legacy: string }} Violations and the legacy form, if any.
 */
function evidenceProblems(label, ref, ctx) {
  if (!isString(ref) || ref === '') return { problems: [`${label}: evidence must be a non-empty string`], legacy: '' }
  if (ref.startsWith('e2e:')) {
    const [id, checkName] = ref.slice('e2e:'.length).split('#')
    if (!ctx.keylessIds.has(id)) {
      return { problems: [`${label}: evidence ${ref} is not a keyless scenario in tests/e2e/manifest.json`], legacy: '' }
    }
    if (checkName === undefined) return { problems: [], legacy: ref }
    if (checkName === '') return { problems: [`${label}: evidence ${ref} names no check after #`], legacy: '' }
    return { problems: [], legacy: '' }
  }
  const hash = ref.indexOf('#')
  if (hash <= 0 || hash === ref.length - 1) {
    return { problems: [`${label}: evidence ${ref} must be <test file>#<test name> or e2e:<scenario>#<check>`], legacy: '' }
  }
  const file = ref.slice(0, hash)
  const name = ref.slice(hash + 1)
  if (!ctx.fileExists(file)) return { problems: [`${label}: evidence file ${file} does not exist`], legacy: '' }
  if (!registersTest(ctx.readText(file), name)) {
    return { problems: [`${label}: ${file} registers no test named ${JSON.stringify(name)}`], legacy: '' }
  }
  return { problems: [], legacy: '' }
}

/**
 * Problems in a `negativeControl` record.
 *
 * V1 fixes the shape only; V3 runs the controls. A declared control must name
 * what it breaks and the stable failure fragment the runner expects.
 *
 * @param {string} label Check label for messages.
 * @param {unknown} control Declared negative control.
 * @returns {string[]} Violations.
 */
function negativeControlProblems(label, control) {
  if (control === undefined || control === null) return []
  if (!isObject(control)) return [`${label}: negativeControl must be an object or null`]
  const problems = []
  if (!isNonEmptyString(control.description)) problems.push(`${label}: negativeControl needs a description`)
  if (!isNonEmptyString(control.expectedFailure)) problems.push(`${label}: negativeControl needs an expectedFailure fragment`)
  return problems
}

/**
 * Problems in a budget check's measured baseline and target.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function budgetProblems(label, check) {
  const problems = []
  if (!isObject(check.baselineMs) || Object.keys(check.baselineMs).length === 0
    || !Object.values(check.baselineMs).every(isPositiveNumber)) {
    problems.push(`${label}: a budget check needs baselineMs with positive measured values`)
  }
  if (check.targetMs !== null && !isPositiveNumber(check.targetMs)) {
    problems.push(`${label}: targetMs must be null or a positive number, not ${JSON.stringify(check.targetMs)}`)
  }
  return problems
}

/**
 * Problems in one check's declared field set.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {{ envIds: Set<string> }} ctx Registered environment ids.
 * @returns {string[]} Violations.
 */
function checkFieldProblems(label, check, ctx) {
  const problems = []
  if (!oneOf(check.lane, LANES)) problems.push(`${label}: lane ${String(check.lane)} is not allowed`)
  if (!oneOf(check.state, CHECK_STATES)) {
    problems.push(`${label}: state ${String(check.state)} is not allowed; record current wrong behaviour as a reproduction`)
  }
  if (!ctx.envIds.has(check.env)) problems.push(`${label}: env ${String(check.env)} is not registered in environments.json`)
  if (!isNonEmptyString(check.description)) problems.push(`${label}: description is required`)
  if (check.source !== undefined && !oneOf(check.source, CHECK_SOURCES)) {
    problems.push(`${label}: source ${String(check.source)} is not allowed`)
  }
  if (check.ki !== undefined && check.ki !== null && !KI_ID.test(String(check.ki))) {
    problems.push(`${label}: ki must be KI-<n> or null`)
  }
  return problems
}

/**
 * Problems in one check's evidence list and its state/evidence agreement.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Probes and keyless scenario ids.
 * @returns {{ problems: string[], legacy: string }} Violations and legacy evidence.
 */
function checkEvidenceProblems(label, check, ctx) {
  if (!isStringArray(check.evidence)) return { problems: [`${label}: evidence must be an array of references`], legacy: '' }
  const problems = []
  if (check.state === 'passing' && check.evidence.length === 0) problems.push(`${label}: a passing check needs evidence`)
  if (check.state !== 'passing' && check.evidence.length > 0) problems.push(`${label}: a ${check.state} check cites no evidence`)
  let legacy = ''
  for (const ref of check.evidence) {
    const result = evidenceProblems(label, ref, ctx)
    problems.push(...result.problems)
    if (result.legacy !== '') legacy = result.legacy
  }
  return { problems, legacy }
}

/**
 * Problems in a seam check's producer and consumer modules.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string[]} Violations.
 */
function seamProblems(label, check, fileExists) {
  if (check.lane !== 'seam') return []
  return SEAM_SIDES.flatMap((side) => {
    if (!isNonEmptyString(check[side])) return [`${label}: a seam check needs a ${side} module path`]
    return fileExists(check[side]) ? [] : [`${label}: ${side} ${check[side]} does not exist`]
  })
}

/**
 * Problems in one check, including its optional negative control.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Probes, registered environments, and keyless scenario ids.
 * @returns {{ problems: string[], legacy: string }} Violations and legacy evidence.
 */
function checkProblems(label, check, ctx) {
  const evidence = checkEvidenceProblems(label, check, ctx)
  const problems = [
    ...checkFieldProblems(label, check, ctx),
    ...evidence.problems,
    ...seamProblems(label, check, ctx.fileExists),
    ...(check.lane === 'budget' ? budgetProblems(label, check) : []),
    ...negativeControlProblems(label, check.negativeControl),
  ]
  return { problems, legacy: evidence.legacy }
}

/**
 * Problems in one invariant's `sources` references.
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
 * Problems in one invariant's `decisions` references.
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
 * Problems in one invariant's declared status, given its checks and
 * reproductions.
 *
 * The V1 rule is directional so hand-written violation evidence stays honest:
 * `holds` must be mechanically true, a reproduction forces `violated`, and
 * `unverified` must name what is still unproven. Recomputing `violated` from a
 * reproduction runner is V3 work.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {string[]} sources Declared sources.
 * @param {string[]} owner Declared owners.
 * @returns {string[]} Violations.
 */
function statusProblems(id, invariant, sources, owner) {
  const checks = invariant.checks
  const reproductions = invariant.reproductions
  const problems = []
  const allPassing = checks.length > 0 && checks.every((check) => check.state === 'passing')
  if (invariant.status === 'holds') {
    const notPassing = checks.find((check) => check.state !== 'passing')
    if (notPassing !== undefined) {
      problems.push(`${id}: holds requires every check passing; ${notPassing.id} is ${notPassing.state}`)
    }
    if (reproductions.length > 0) problems.push(`${id}: holds must not carry a reproduction`)
  }
  if (allPassing && reproductions.length === 0 && invariant.status !== 'holds') {
    problems.push(`${id}: every check passes and no reproduction is active, so status must be holds`)
  }
  if (reproductions.length > 0 && invariant.status !== 'violated') {
    problems.push(`${id}: a reproduction requires status violated`)
  }
  if (invariant.status === 'violated') {
    const finding = sources.find((source) => FINDING.test(source) || KI_ID.test(source))
    if (finding === undefined) problems.push(`${id}: a violated invariant must cite at least one finding or KI`)
    if (owner.length === 0) problems.push(`${id}: a violated invariant must name its owner`)
  }
  if (invariant.status === 'unverified') {
    if (!isNonEmptyString(invariant.nextAction)) problems.push(`${id}: an unverified invariant needs a nextAction`)
    if (checks.every((check) => check.state === 'passing')) {
      problems.push(`${id}: an unverified invariant must name at least one missing or blocked check`)
    }
  }
  if (invariant.status !== 'unverified' && checks.length > 0 && !checks.some((check) => check.env === DEFAULT_ENV)) {
    problems.push(`${id}: no check runs in the ${DEFAULT_ENV} environment`)
  }
  return problems
}

/**
 * Problems in one invariant's checks and reproductions, including id
 * uniqueness across the catalog.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {{ checkIds: Set<string>, reproductionIds: Set<string>, ctx: object }} ids Shared id sets and probes.
 * @returns {{ problems: string[], legacy: string[] }} Violations and legacy evidence refs.
 */
function rowsProblems(id, invariant, ids) {
  const problems = []
  const legacy = []
  if (!Array.isArray(invariant.checks)) return { problems: [`${id}: checks must be an array`], legacy }
  for (const [index, check] of invariant.checks.entries()) {
    if (!isObject(check) || !isNonEmptyString(check.id)) {
      problems.push(`${id}: checks[${index}] id must be a non-empty string`)
      continue
    }
    if (ids.checkIds.has(check.id)) problems.push(`${id}/${check.id}: duplicate check id`)
    ids.checkIds.add(check.id)
    const result = checkProblems(`${id}/${check.id}`, check, ids.ctx)
    problems.push(...result.problems)
    if (result.legacy !== '') legacy.push(result.legacy)
  }
  if (!Array.isArray(invariant.reproductions)) return { problems: [...problems, `${id}: reproductions must be an array`], legacy }
  for (const [index, reproduction] of invariant.reproductions.entries()) {
    if (!isObject(reproduction) || !isNonEmptyString(reproduction.id)) {
      problems.push(`${id}: reproductions[${index}] id must be a non-empty string`)
      continue
    }
    const where = `${id}/reproduction:${reproduction.id}`
    if (ids.reproductionIds.has(reproduction.id)) problems.push(`${where}: duplicate reproduction id`)
    ids.reproductionIds.add(reproduction.id)
    problems.push(...reproductionProblems(where, reproduction, ids.ctx))
  }
  return { problems, legacy }
}

/**
 * Problems in one active reproduction.
 *
 * @param {string} label Reproduction label for messages.
 * @param {object} reproduction The reproduction record.
 * @param {object} ctx Probes, registered environments, and keyless scenario ids.
 * @returns {string[]} Violations.
 */
function reproductionProblems(label, reproduction, ctx) {
  const problems = []
  if (!oneOf(reproduction.lane, LANES)) problems.push(`${label}: lane ${String(reproduction.lane)} is not allowed`)
  if (!ctx.envIds.has(reproduction.env)) {
    problems.push(`${label}: env ${String(reproduction.env)} is not registered in environments.json`)
  }
  if (!isNonEmptyString(reproduction.description)) problems.push(`${label}: description is required`)
  if (!isNonEmptyString(reproduction.expectedFailure)) problems.push(`${label}: expectedFailure is required`)
  if (!isNonEmptyStringArray(reproduction.owner) || !reproduction.owner.every((name) => OWNER.test(name))) {
    problems.push(`${label}: owner must be a non-empty array of R<n> or V<n>`)
  }
  if (reproduction.ki !== undefined && reproduction.ki !== null && !KI_ID.test(String(reproduction.ki))) {
    problems.push(`${label}: ki must be KI-<n> or null`)
  }
  if (!isStringArray(reproduction.evidence) || reproduction.evidence.length === 0) {
    problems.push(`${label}: evidence must be a non-empty array`)
  } else {
    for (const ref of reproduction.evidence) problems.push(...evidenceProblems(label, ref, ctx).problems)
  }
  return problems
}

/**
 * Problems in one invariant.
 *
 * @param {string} label Position label for messages.
 * @param {unknown} invariant The invariant record.
 * @param {{ invariants: Set<string>, knownJourneys: Set<string>, checkIds: Set<string>, reproductionIds: Set<string>, ctx: object }} ids Ids seen so far; updated in place.
 * @returns {{ problems: string[], legacy: string[] }} Violations and legacy evidence refs.
 */
function invariantProblems(label, invariant, ids) {
  if (!isObject(invariant) || !isNonEmptyString(invariant.id)) {
    return { problems: [`${label}: id must be a non-empty string`], legacy: [] }
  }
  const id = invariant.id
  const problems = []
  if (ids.invariants.has(id)) problems.push(`${id}: duplicate invariant id`)
  ids.invariants.add(id)
  if (!INVARIANT_ID.test(id)) problems.push(`${id}: id must match INV-<AREA>-<n>`)
  if (!isNonEmptyString(invariant.statement)) problems.push(`${id}: statement is required`)
  if (!isNonEmptyString(invariant.rationale)) problems.push(`${id}: rationale is required`)
  if (!oneOf(invariant.severity, SEVERITIES)) {
    problems.push(`${id}: severity ${String(invariant.severity)} must be one of ${SEVERITIES.join('|')}`)
  }
  if (!isNonEmptyStringArray(invariant.owner) || !invariant.owner.every((name) => OWNER.test(name))) {
    problems.push(`${id}: owner must be a non-empty array of R<n> or V<n>`)
  }
  if (!isStringArray(invariant.decisions)) problems.push(`${id}: decisions must be an array of paths`)
  if (!isStringArray(invariant.sources) || invariant.sources.length === 0) {
    problems.push(`${id}: sources must be a non-empty array of finding ids, KI ids, or paths`)
  }
  if (!isNonEmptyStringArray(invariant.journeys)) {
    problems.push(`${id}: journeys must be a non-empty array of journey ids`)
  }
  if (!isNonEmptyStringArray(invariant.reach) || !invariant.reach.every((value) => oneOf(value, REACH))) {
    problems.push(`${id}: reach must be a non-empty array from ${REACH.join('|')}`)
  }
  if (!oneOf(invariant.status, STATUSES)) problems.push(`${id}: status ${String(invariant.status)} is not allowed`)
  if (Array.isArray(invariant.checks) && invariant.checks.length === 0) {
    problems.push(`${id}: checks must not be empty`)
  }
  const rows = rowsProblems(id, invariant, ids)
  problems.push(...rows.problems)
  const sources = isStringArray(invariant.sources) ? invariant.sources : []
  const owner = isStringArray(invariant.owner) ? invariant.owner : []
  const decisions = isStringArray(invariant.decisions) ? invariant.decisions : []
  problems.push(...sourceProblems(id, sources, ids.ctx.fileExists))
  problems.push(...decisionProblems(id, decisions, ids.ctx.fileExists))
  if (isStringArray(invariant.journeys)) {
    for (const journey of invariant.journeys) {
      if (!ids.knownJourneys.has(journey)) problems.push(`${id}: journey ${journey} is not in tests/acceptance/journeys.json`)
    }
  }
  if (Array.isArray(invariant.checks) || Array.isArray(invariant.reproductions)) {
    problems.push(...statusProblems(id, { ...invariant, checks: invariant.checks ?? [], reproductions: invariant.reproductions ?? [] }, sources, owner))
  }
  return { problems, legacy: rows.legacy }
}

/**
 * Problems in one journey's declared path globs.
 *
 * @param {string} id Journey id for messages.
 * @param {string[]} paths Declared globs.
 * @param {string[]} sourceFiles Repo-relative product source files.
 * @returns {string[]} Violations.
 */
function journeyPathProblems(id, paths, sourceFiles) {
  if (!isNonEmptyStringArray(paths)) return [`${id}: paths must be a non-empty array of src globs`]
  const problems = []
  for (const pattern of paths) {
    if (!pattern.startsWith('src/')) problems.push(`${id}: path ${pattern} must be under src/`)
    else if (CATCH_ALL_PATH.test(pattern)) problems.push(`${id}: path ${pattern} is the catch-all glob; name the product area instead`)
    else if (!sourceFiles.some((file) => patternMatches(pattern, file))) {
      problems.push(`${id}: path ${pattern} matches no product source file`)
    }
  }
  return problems
}

/**
 * Problems in one journey.
 *
 * @param {string} label Position label for messages.
 * @param {unknown} journey The journey record.
 * @param {{ seen: Set<string>, knownInvariants: Map<string, object>, envIds: Set<string>, sourceFiles: string[], ctx: object }} ctx Shared state; journey ids are updated in place.
 * @returns {string[]} Violations.
 */
function journeyProblems(label, journey, ctx) {
  if (!isObject(journey) || !isNonEmptyString(journey.id)) return [`${label}: id must be a non-empty string`]
  const id = journey.id
  const problems = []
  if (ctx.seen.has(id)) problems.push(`${id}: duplicate journey id`)
  ctx.seen.add(id)
  if (!JOURNEY_ID.test(id)) problems.push(`${id}: id must match J-<AREA>`)
  if (!isNonEmptyString(journey.title)) problems.push(`${id}: title is required`)
  if (!isNonEmptyStringArray(journey.actors)) problems.push(`${id}: actors must be a non-empty array of strings`)
  if (!isNonEmptyStringArray(journey.preconditions)) problems.push(`${id}: preconditions must be a non-empty array of strings`)
  if (!isNonEmptyStringArray(journey.steps)) problems.push(`${id}: steps must be a non-empty array of strings`)
  if (!isNonEmptyStringArray(journey.outcomes)) problems.push(`${id}: outcomes must be a non-empty array of strings`)
  if (!isNonEmptyStringArray(journey.paths)) problems.push(`${id}: paths must be a non-empty array of src globs`)
  else problems.push(...journeyPathProblems(id, journey.paths, ctx.sourceFiles))
  if (!isNonEmptyStringArray(journey.requiredEnvs)) {
    problems.push(`${id}: requiredEnvs must be a non-empty array of registered environment ids`)
  } else {
    for (const env of journey.requiredEnvs) {
      if (!ctx.envIds.has(env)) problems.push(`${id}: required env ${env} is not registered in environments.json`)
    }
  }
  const source = isString(journey.source) ? journey.source.split('#')[0] : ''
  if (!isNonEmptyString(source) || !ctx.ctx.fileExists(source)) {
    problems.push(`${id}: source ${String(journey.source)} does not exist`)
  }
  if (!isNonEmptyStringArray(journey.invariants)) {
    problems.push(`${id}: invariants must be a non-empty array of invariant ids`)
  } else {
    for (const invariantId of journey.invariants) {
      if (!ctx.knownInvariants.has(invariantId)) problems.push(`${id}: invariant ${invariantId} is not in tests/acceptance/invariants.json`)
    }
  }
  return problems
}

/**
 * Problems from the two-way link between journeys and invariants, and from
 * product source files no journey claims.
 *
 * @param {{ invariantById: Map<string, object>, journeyById: Map<string, object>, sourceFiles: string[] }} input Catalog maps and source files.
 * @returns {string[]} Violations.
 */
function coverageProblems({ invariantById, journeyById, sourceFiles }) {
  const problems = []
  for (const [invariantId, invariant] of invariantById) {
    for (const journeyId of invariant.journeys ?? []) {
      const journey = journeyById.get(journeyId)
      if (journey !== undefined && !(journey.invariants ?? []).includes(invariantId)) {
        problems.push(`${invariantId}: journey ${journeyId} does not list this invariant back`)
      }
    }
  }
  for (const [journeyId, journey] of journeyById) {
    for (const invariantId of journey.invariants ?? []) {
      const invariant = invariantById.get(invariantId)
      if (invariant !== undefined && !(invariant.journeys ?? []).includes(journeyId)) {
        problems.push(`${journeyId}: invariant ${invariantId} does not list this journey back`)
      }
    }
  }
  const patterns = [...journeyById.values()].flatMap((journey) => journey.paths ?? [])
  for (const file of sourceFiles) {
    if (!patterns.some((pattern) => patternMatches(pattern, file))) {
      problems.push(`${file}: no journey path covers this product source file`)
    }
  }
  return problems
}

/**
 * Problems in the decision records' invariant references.
 *
 * A note may mention an invariant id only when the catalog defines it. A note
 * that carries an `## Invariant impact` section must list an id or state that
 * the change does not alter a product invariant.
 *
 * @param {Array<{ path: string, text: string }>} notes Decision records.
 * @param {Set<string>} invariantIds Catalog invariant ids.
 * @returns {string[]} Violations.
 */
function noteProblems(notes, invariantIds) {
  const problems = []
  for (const note of notes) {
    for (const [match] of note.text.matchAll(INVARIANT_REF)) {
      if (!invariantIds.has(match)) problems.push(`${note.path}: unknown invariant id ${match}`)
    }
    const body = sectionBody(note.text, '## Invariant impact')
    if (body === null) continue
    const trimmed = body.trim()
    if (trimmed === '') {
      problems.push(`${note.path}: ## Invariant impact is empty`)
      continue
    }
    const listed = [...trimmed.matchAll(INVARIANT_REF)].some(([match]) => invariantIds.has(match))
    if (!listed && !NO_CHANGE_STATEMENT.test(trimmed)) {
      problems.push(`${note.path}: ## Invariant impact must list invariant ids or state that the change does not alter a product invariant`)
    }
  }
  return problems
}

/**
 * Whether `text` carries `heading` as a level-two heading line.
 *
 * @param {string} text Document text.
 * @param {string} heading Heading including the leading `## `.
 * @returns {boolean} True when the heading opens a section.
 */
function hasHeading(text, heading) {
  return new RegExp(`^${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(text)
}

/**
 * Problems in the proposed/implemented decision templates.
 *
 * The template is the mechanism that gives a new record its `## Invariant
 * impact` section, so both templates must carry it between Proposal/Decision
 * and Alternatives considered.
 *
 * @param {Array<{ path: string, text: string }>} templates The proposed and implemented templates.
 * @returns {string[]} Violations.
 */
function templateProblems(templates) {
  const problems = []
  for (const template of templates) {
    const body = sectionBody(template.text, '## Invariant impact')
    if (body === null) {
      problems.push(`${template.path}: missing ## Invariant impact`)
      continue
    }
    if (body.trim() === '') problems.push(`${template.path}: ## Invariant impact is empty`)
    const before = template.path.includes('/implemented/') ? '## Decision' : '## Proposal'
    const after = '## Alternatives considered'
    const at = template.text.indexOf('## Invariant impact')
    if (!hasHeading(template.text, before) || !hasHeading(template.text, after)
      || !(template.text.indexOf(`${before}\n`) < at && at < template.text.indexOf(`${after}\n`))) {
      problems.push(`${template.path}: ## Invariant impact must sit between ${before} and ${after}`)
    }
  }
  return problems
}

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
  const problems = [...env.problems]
  for (const text of rawTexts) {
    if (text.includes(FAILING_EXPECTED)) {
      problems.push(`catalog: ${FAILING_EXPECTED} is no longer a check state; record current wrong behaviour as a reproduction`)
    }
  }
  const keylessIds = new Set((manifest?.scenarios ?? [])
    .filter((scenario) => scenario?.mode === 'keyless')
    .map((scenario) => scenario.id))
  if (!isObject(catalog) || catalog.formatVersion !== FORMAT_VERSION || !Array.isArray(catalog.invariants)) {
    return { problems: [...problems, `invariants: formatVersion must be ${FORMAT_VERSION} and invariants an array`], legacy: [] }
  }
  const journeyList = isObject(journeys) && Array.isArray(journeys.journeys) ? journeys.journeys : []
  const invariantById = new Map()
  for (const invariant of catalog.invariants) {
    if (isObject(invariant) && isNonEmptyString(invariant.id)) invariantById.set(invariant.id, invariant)
  }
  const journeyById = new Map()
  for (const journey of journeyList) {
    if (isObject(journey) && isNonEmptyString(journey.id)) journeyById.set(journey.id, journey)
  }
  const ids = {
    invariants: new Set(),
    knownJourneys: new Set(journeyById.keys()),
    checkIds: new Set(),
    reproductionIds: new Set(),
    ctx: { keylessIds, envIds: env.ids, fileExists, readText },
  }
  const legacy = new Set()
  for (const [index, invariant] of catalog.invariants.entries()) {
    const result = invariantProblems(`invariants[${index}]`, invariant, ids)
    problems.push(...result.problems)
    for (const ref of result.legacy) legacy.add(ref)
  }
  if (!isObject(journeys) || journeys.formatVersion !== FORMAT_VERSION || !Array.isArray(journeys.journeys)) {
    problems.push(`journeys: formatVersion must be ${FORMAT_VERSION} and journeys an array`)
  } else {
    const journeyState = {
      seen: new Set(),
      knownInvariants: invariantById,
      envIds: env.ids,
      sourceFiles,
      ctx: ids.ctx,
    }
    for (const [index, journey] of journeyList.entries()) {
      problems.push(...journeyProblems(`journeys[${index}]`, journey, journeyState))
    }
  }
  problems.push(...coverageProblems({ invariantById, journeyById, sourceFiles }))
  problems.push(...noteProblems(notes, ids.invariants))
  problems.push(...templateProblems(templates))
  return { problems, legacy: [...legacy].sort() }
}
