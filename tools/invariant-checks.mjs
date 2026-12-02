/**
 * Evidence, check, and reproduction rules for the verification contract.
 *
 * One check's evidence must resolve to a literal test registration or a named
 * E2E check; a reproduction is current wrong behaviour, not proof. Every
 * function is small enough for the reviewed complexity baseline.
 */

import {
  CHECK_SOURCES,
  CHECK_STATES,
  KI_ID,
  LANES,
  SEAM_SIDES,
  addProblems,
  isNonEmptyString,
  isObject,
  isPositiveNumber,
  isStringArray,
  oneOf,
  ownerList,
  registersTest,
  rule,
  ruleProblems,
} from './invariant-rules.mjs'

/**
 * Problems in one `<file>#<test>` reference.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref Evidence reference.
 * @param {{ fileExists: (path: string) => boolean, readText: (path: string) => string }} ctx Probes.
 * @returns {string[]} Violations.
 */
function testEvidenceProblems(label, ref, ctx) {
  const hash = ref.indexOf('#')
  if (hash <= 0 || hash === ref.length - 1) {
    return [`${label}: evidence ${ref} must be <test file>#<test name> or e2e:<scenario>#<check>`]
  }
  const file = ref.slice(0, hash)
  const name = ref.slice(hash + 1)
  if (!ctx.fileExists(file)) return [`${label}: evidence file ${file} does not exist`]
  if (!registersTest(ctx.readText(file), name)) return [`${label}: ${file} registers no test named ${JSON.stringify(name)}`]
  return []
}

/**
 * Problems in a scenario-level E2E reference.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref `e2e:<scenario>` or `e2e:<scenario>#<check>`.
 * @param {Set<string>} keylessIds Manifest keyless scenario ids.
 * @returns {string[]} Violations.
 */
function scenarioEvidenceProblems(label, ref, keylessIds) {
  const [id, checkName] = ref.slice('e2e:'.length).split('#')
  if (!keylessIds.has(id)) return [`${label}: evidence ${ref} is not a keyless scenario in tests/e2e/manifest.json`]
  if (checkName === '') return [`${label}: evidence ${ref} names no check after #`]
  return []
}

/**
 * The V1 legacy form of a scenario reference, or an empty string.
 *
 * @param {string} ref Evidence reference.
 * @returns {string} The ref when it names a scenario but no check.
 */
function scenarioLegacy(ref) {
  return ref.includes('#') ? '' : ref
}

/**
 * Problems in one evidence reference plus its V1 legacy form.
 *
 * @param {string} label Check or reproduction label.
 * @param {string} ref Evidence reference.
 * @param {{ fileExists: (path: string) => boolean, readText: (path: string) => string, keylessIds: Set<string> }} ctx Probes and keyless scenario ids.
 * @returns {{ problems: string[], legacy: string }} Violations and the legacy form, if any.
 */
function evidenceProblems(label, ref, ctx) {
  if (!isNonEmptyString(ref)) return { problems: [`${label}: evidence must be a non-empty string`], legacy: '' }
  if (!ref.startsWith('e2e:')) return { problems: testEvidenceProblems(label, ref, ctx), legacy: '' }
  return { problems: scenarioEvidenceProblems(label, ref, ctx.keylessIds), legacy: scenarioLegacy(ref) }
}

/**
 * Problems in a declared `negativeControl` body.
 *
 * @param {string} label Check label for messages.
 * @param {object} control Declared negative control.
 * @returns {string[]} Violations.
 */
function controlBodyProblems(label, control) {
  return ruleProblems(label, [
    rule(isNonEmptyString(control.description), 'negativeControl needs a description'),
    rule(isNonEmptyString(control.expectedFailure), 'negativeControl needs an expectedFailure fragment'),
  ])
}

/**
 * Problems in a check's optional negative control.
 *
 * @param {string} label Check label for messages.
 * @param {unknown} control Declared negative control.
 * @returns {string[]} Violations.
 */
function negativeControlProblems(label, control) {
  if (control === undefined || control === null) return []
  if (!isObject(control)) return [`${label}: negativeControl must be an object or null`]
  return controlBodyProblems(label, control)
}

/**
 * Problems in a check's lane.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the lane is allowed.
 */
function checkLaneRule(check) {
  return rule(oneOf(check.lane, LANES), `lane ${String(check.lane)} is not allowed`)
}

/**
 * Problems in a check's state.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the state is allowed.
 */
function checkStateRule(check) {
  return rule(oneOf(check.state, CHECK_STATES), `state ${String(check.state)} is not allowed; record current wrong behaviour as a reproduction`)
}

/**
 * Problems in a check's source field.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the source is allowed.
 */
function checkSourceRule(check) {
  return rule(check.source === undefined || oneOf(check.source, CHECK_SOURCES), `source ${String(check.source)} is not allowed`)
}

/**
 * Problems in a check's `ki` field.
 *
 * @param {object} check The check record.
 * @returns {string | null} A problem, or null when the reference is valid.
 */
function checkKiRule(check) {
  return rule(check.ki === undefined || check.ki === null || KI_ID.test(String(check.ki)), 'ki must be KI-<n> or null')
}

/**
 * Problems in a check's lane, state, description, source, and ki.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function checkFieldProblems(label, check) {
  return ruleProblems(label, [
    checkLaneRule(check),
    checkStateRule(check),
    rule(isNonEmptyString(check.description), 'description is required'),
    checkSourceRule(check),
    checkKiRule(check),
  ])
}

/**
 * Problems in the state/evidence agreement of a check with an evidence array.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function evidenceStateProblems(label, check) {
  return ruleProblems(label, [
    rule(check.state !== 'passing' || check.evidence.length > 0, 'a passing check needs evidence'),
    rule(check.state === 'passing' || check.evidence.length === 0, `a ${check.state} check cites no evidence`),
  ])
}

/**
 * The first legacy scenario reference in an evidence result list.
 *
 * @param {Array<{ legacy: string }>} results Evidence results.
 * @returns {string} The legacy reference, or an empty string.
 */
function firstLegacy(results) {
  const found = results.find((result) => result.legacy !== '')
  return found === undefined ? '' : found.legacy
}

/**
 * Problems in a check's evidence list and its state/evidence agreement.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @param {object} ctx Probes and keyless scenario ids.
 * @returns {{ problems: string[], legacy: string }} Violations and legacy evidence.
 */
function checkEvidenceProblems(label, check, ctx) {
  if (!isStringArray(check.evidence)) return { problems: [`${label}: evidence must be an array of references`], legacy: '' }
  const results = check.evidence.map((ref) => evidenceProblems(label, ref, ctx))
  const problems = evidenceStateProblems(label, check)
  for (const result of results) addProblems(problems, result.problems)
  return { problems, legacy: firstLegacy(results) }
}

/**
 * Problems in one side of a seam check.
 *
 * @param {string} label Check label for messages.
 * @param {string} side `producer` or `consumer`.
 * @param {unknown} path Declared module path.
 * @param {(path: string) => boolean} fileExists Repo-relative file probe.
 * @returns {string | null} A problem, or null when the side is valid.
 */
function seamSideProblem(label, side, path, fileExists) {
  if (!isNonEmptyString(path)) return `${label}: a seam check needs a ${side} module path`
  return fileExists(path) ? null : `${label}: ${side} ${path} does not exist`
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
  return SEAM_SIDES
    .map((side) => seamSideProblem(label, side, check[side], fileExists))
    .filter((problem) => problem !== null)
}

/**
 * Whether a budget baseline is present and measured.
 *
 * @param {object} check The check record.
 * @returns {boolean} True when every baseline value is a positive number.
 */
function hasMeasuredBaseline(check) {
  return isObject(check.baselineMs) && Object.keys(check.baselineMs).length > 0 && Object.values(check.baselineMs).every(isPositiveNumber)
}

/**
 * Problems in a budget check's baseline and target.
 *
 * @param {string} label Check label for messages.
 * @param {object} check The check record.
 * @returns {string[]} Violations.
 */
function budgetProblems(label, check) {
  return ruleProblems(label, [
    rule(hasMeasuredBaseline(check), 'a budget check needs baselineMs with positive measured values'),
    rule(check.targetMs === null || isPositiveNumber(check.targetMs), `targetMs must be null or a positive number, not ${JSON.stringify(check.targetMs)}`),
  ])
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
  const problems = []
  addProblems(problems, checkFieldProblems(label, check))
  addProblems(problems, evidence.problems)
  if (!ctx.envIds.has(check.env)) problems.push(`${label}: env ${String(check.env)} is not registered in environments.json`)
  addProblems(problems, seamProblems(label, check, ctx.fileExists))
  if (check.lane === 'budget') addProblems(problems, budgetProblems(label, check))
  addProblems(problems, negativeControlProblems(label, check.negativeControl))
  return { problems, legacy: evidence.legacy }
}

// ---------------------------------------------------------------------------
// reproductions
// ---------------------------------------------------------------------------

/**
 * Problems in a reproduction's lane.
 *
 * @param {object} reproduction The reproduction record.
 * @returns {string | null} A problem, or null when the lane is allowed.
 */
function reproductionLaneRule(reproduction) {
  return rule(oneOf(reproduction.lane, LANES), `lane ${String(reproduction.lane)} is not allowed`)
}

/**
 * Problems in a reproduction's optional ki reference.
 *
 * @param {object} reproduction The reproduction record.
 * @returns {string | null} A problem, or null when the reference is valid.
 */
function reproductionKiRule(reproduction) {
  return rule(reproduction.ki === undefined || reproduction.ki === null || KI_ID.test(String(reproduction.ki)), 'ki must be KI-<n> or null')
}

/**
 * Problems in a reproduction's evidence list.
 *
 * @param {string} label Reproduction label for messages.
 * @param {object} reproduction The reproduction record.
 * @param {object} ctx Probes and keyless scenario ids.
 * @returns {string[]} Violations.
 */
function reproductionEvidenceProblems(label, reproduction, ctx) {
  if (!isStringArray(reproduction.evidence) || reproduction.evidence.length === 0) {
    return [`${label}: evidence must be a non-empty array`]
  }
  return reproduction.evidence.flatMap((ref) => evidenceProblems(label, ref, ctx).problems)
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
  const problems = ruleProblems(label, [
    reproductionLaneRule(reproduction),
    rule(isNonEmptyString(reproduction.description), 'description is required'),
    rule(isNonEmptyString(reproduction.expectedFailure), 'expectedFailure is required'),
    rule(ownerList(reproduction.owner), 'owner must be a non-empty array of R<n> or V<n>'),
    reproductionKiRule(reproduction),
  ])
  if (!ctx.envIds.has(reproduction.env)) problems.push(`${label}: env ${String(reproduction.env)} is not registered in environments.json`)
  return addProblems(problems, reproductionEvidenceProblems(label, reproduction, ctx))
}

// ---------------------------------------------------------------------------
// invariant checks and reproductions
// ---------------------------------------------------------------------------

/**
 * Problems in one named check, including duplicate detection.
 *
 * @param {string} label Check label.
 * @param {object} check The check record.
 * @param {{ checkIds: Set<string>, ctx: object }} ids Shared check ids and probes.
 * @returns {{ problems: string[], legacy: string }} Violations and legacy evidence.
 */
function namedCheckProblems(label, check, ids) {
  const duplicate = rule(!ids.checkIds.has(check.id), 'duplicate check id')
  ids.checkIds.add(check.id)
  const result = checkProblems(label, check, ids.ctx)
  return { problems: addProblems(duplicate === null ? [] : [`${label}: ${duplicate}`], result.problems), legacy: result.legacy }
}

/**
 * The result for one check row, valid or malformed.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} check The declared check.
 * @param {number} index Position for malformed rows.
 * @param {{ checkIds: Set<string>, ctx: object }} ids Shared check ids and probes.
 * @returns {{ problems: string[], legacy: string }} Violations and legacy evidence.
 */
function checkRowResult(id, check, index, ids) {
  if (!isObject(check) || !isNonEmptyString(check.id)) {
    return { problems: [`${id}: checks[${index}] id must be a non-empty string`], legacy: '' }
  }
  return namedCheckProblems(`${id}/${check.id}`, check, ids)
}

/**
 * Combine per-row results into one problem list and legacy list.
 *
 * @param {Array<{ problems: string[], legacy: string }>} results Row results.
 * @returns {{ problems: string[], legacy: string[] }} Combined results.
 */
function combineRowResults(results) {
  return {
    problems: results.flatMap((result) => result.problems),
    legacy: results.map((result) => result.legacy).filter((ref) => ref !== ''),
  }
}

/**
 * Problems in an invariant's checks list.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} checks Declared checks.
 * @param {{ checkIds: Set<string>, ctx: object }} ids Shared check ids and probes.
 * @returns {{ problems: string[], legacy: string[] }} Violations and legacy evidence refs.
 */
function checksProblems(id, checks, ids) {
  if (!Array.isArray(checks)) return { problems: [`${id}: checks must be an array`], legacy: [] }
  return combineRowResults(checks.map((check, index) => checkRowResult(id, check, index, ids)))
}

/**
 * Problems in one reproduction row.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} reproduction The declared reproduction.
 * @param {number} index Position for malformed rows.
 * @param {{ reproductionIds: Set<string>, ctx: object }} ids Shared ids and probes.
 * @returns {string[]} Violations.
 */
function reproductionRowProblems(id, reproduction, index, ids) {
  if (!isObject(reproduction) || !isNonEmptyString(reproduction.id)) {
    return [`${id}: reproductions[${index}] id must be a non-empty string`]
  }
  const label = `${id}/reproduction:${reproduction.id}`
  const duplicate = rule(!ids.reproductionIds.has(reproduction.id), 'duplicate reproduction id')
  ids.reproductionIds.add(reproduction.id)
  const problems = duplicate === null ? [] : [`${label}: ${duplicate}`]
  return addProblems(problems, reproductionProblems(label, reproduction, ids.ctx))
}

/**
 * Problems in an invariant's reproductions list.
 *
 * @param {string} id Invariant id for messages.
 * @param {unknown} reproductions Declared reproductions.
 * @param {{ reproductionIds: Set<string>, ctx: object }} ids Shared ids and probes.
 * @returns {string[]} Violations.
 */
function reproductionsProblems(id, reproductions, ids) {
  if (!Array.isArray(reproductions)) return [`${id}: reproductions must be an array`]
  return reproductions.flatMap((reproduction, index) => reproductionRowProblems(id, reproduction, index, ids))
}

/**
 * Problems in one invariant's checks and reproductions, including id
 * uniqueness across the catalog.
 *
 * @param {string} id Invariant id for messages.
 * @param {object} invariant The invariant record.
 * @param {{ checkIds: Set<string>, reproductionIds: Set<string>, ctx: object }} ids Shared ids and probes.
 * @returns {{ problems: string[], legacy: string[] }} Violations and legacy evidence refs.
 */
function rowsProblems(id, invariant, ids) {
  const checks = checksProblems(id, invariant.checks, ids)
  const problems = addProblems(checks.problems, reproductionsProblems(id, invariant.reproductions, ids))
  return { problems, legacy: checks.legacy }
}

export { rowsProblems }
