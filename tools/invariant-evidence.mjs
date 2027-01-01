/**
 * The release-evidence contract.
 *
 * `tests/acceptance/evidence/release.json` is the only release evidence source:
 * it records the HEAD, the worktree digest, the packed artifact, every passing
 * check's execution and negative control, and every reproduction's result.
 * `npm run check:repo-rules` validates its structure against the catalog; `npm run
 * evidence:verify` additionally binds it to the current HEAD, artifact, catalog,
 * and worktree. Statuses are recomputed from these rows, never hand-written.
 *
 * This module is pure: the caller supplies the parsed files and the git/artifact
 * facts, so the CLI and the tests judge the same rules.
 *
 * Beyond the V0.3 contract, a command row may carry
 * `reusedFrom: { runId, headSha, gateId }` (PLAN-V0.4 §7 E6): the result came
 * from an ancestor run. Structure checks the record's shape; the freshness
 * check additionally requires every path changed between that HEAD and the
 * current HEAD to stay outside the gate's declared `inputs`, and calls the
 * channel stale otherwise. That check is an increment on top of V0.3 G3, not a
 * replacement for it.
 */

import { buildEvidenceProblems, sameArtifact } from '../scripts/lib/build-record.mjs'
import { reusedFromProblems } from '../scripts/lib/lane-result.mjs'
import { patternMatches } from './doc-gate-engine.mjs'
import { rule, ruleProblems } from './invariant-rules.mjs'

const SHA = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
const STATUSES = ['holds', 'violated', 'unverified']
const SEVERITIES = ['critical', 'high', 'medium', 'low']

/** Paths that may change after the recorded HEAD without invalidating the evidence. */
const EVIDENCE_ONLY_PREFIXES = [
  'tests/acceptance/evidence/',
  'docs/',
  '.agents/notes/',
]

/**
 * Whether a path is evidence-only: it cannot change the shipped runtime or the
 * evidence's meaning.
 *
 * @param {string} path Repository-relative path.
 * @returns {boolean} True when a later change to this path keeps the evidence current.
 */
export function isEvidenceOnlyPath(path) {
  return EVIDENCE_ONLY_PREFIXES.some((prefix) => path.startsWith(prefix))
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
    rule([1, 2].includes(report.formatVersion), 'formatVersion must be 1 or 2'),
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
    ...(command?.reusedFrom === undefined
      ? []
      : reusedFromProblems(command.reusedFrom).map((problem) => `${where}.${problem}`)),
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
function identityProblems(report, packageVersion, catalog) {
  return [
    ...versionProblems(report, packageVersion),
    ...digestProblems(report),
    ...porcelainProblems(report),
    ...commandProblems(report),
    ...(report.formatVersion === 2 ? buildEvidenceProblems(report, catalog) : []),
  ]
}

/**
 * Whether a value is an array of non-negative integers.
 *
 * @param {unknown} value Candidate.
 * @returns {boolean} True when every entry is a non-negative integer.
 */
function nonNegativeIntegers(value) {
  return Array.isArray(value) && value.every((entry) => Number.isSafeInteger(entry) && entry >= 0)
}

/**
 * Problems in the live section's identity: model, prompt/tool version, and
 * trial counts. A live section without these cannot say which model produced
 * the result.
 *
 * @param {object} live Live section.
 * @returns {string[]} Violations.
 */
/** Whether a value is the live lane's command. */
function isLiveCommand(value) {
  return value === 'npm run test:e2e:live'
}

/** Whether a value is a hex SHA-256. */
function isSha256Value(value) {
  return /^[0-9a-f]{64}$/u.test(String(value ?? ''))
}

/** Whether a value is a rate in [0, 1]. */
function isRateValue(value) {
  return typeof value === 'number' && value >= 0 && value <= 1
}

/** Whether a value is a non-empty array. */
function isNonEmptyArrayValue(value) {
  return Array.isArray(value) && value.length > 0
}

/** Whether a value is an array. */
function isArrayValue(value) {
  return Array.isArray(value)
}

/** A non-empty string. */
function isNonEmptyStringValue(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/** A non-negative safe integer. */
function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0
}

/** A positive safe integer. */
function isPositiveIntegerValue(value) {
  return Number.isSafeInteger(value) && value > 0
}

/** A platform-valid price basis object. */
function isPricingBasis(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The header fields of the live section. */
function liveHeaderProblems(live) {
  return ruleProblems('release.json: live', [
    rule(isLiveCommand(live.command), 'command must be npm run test:e2e:live'),
    rule(isNonEmptyStringValue(live.model?.provider), 'model.provider is required'),
    rule(isNonEmptyStringValue(live.model?.model), 'model.model is required'),
    rule(isNonEmptyStringValue(live.model?.effort), 'model.effort is required'),
    rule(isSha256Value(live.promptVersion?.sha256), 'promptVersion.sha256 must be a SHA-256'),
    rule(isPositiveIntegerValue(live.toolVersion?.schemaBudgetBytes), 'toolVersion.schemaBudgetBytes must be a positive integer'),
    rule(isPositiveIntegerValue(live.trials), 'trials must be a positive integer'),
    rule(isNonNegativeInteger(live.passedTrials) && live.passedTrials <= live.trials, 'passedTrials must be between zero and trials'),
    rule(isRateValue(live.passRate), 'passRate must be in [0, 1]'),
    rule(isNonEmptyArrayValue(live.checks), 'checks must be a non-empty array'),
    rule(isArrayValue(live.failures), 'failures must be an array'),
  ])
}

/** The four token fields a live section records. */
const LIVE_TOKEN_FIELDS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

/** Token rows must be non-negative integers. */
function liveTokenProblems(live) {
  return LIVE_TOKEN_FIELDS
    .filter((field) => !isNonNegativeInteger(live.tokens?.[field]))
    .map((field) => `release.json: live: tokens.${field} must be a non-negative integer`)
}

/** Latency and cost rows must be non-negative numbers. */
function liveLatencyProblems(live) {
  const problems = []
  for (const field of ['llmMs', 'ttftMs']) {
    if (typeof live.latencyMs?.[field] !== 'number' || live.latencyMs[field] < 0) problems.push(`release.json: live: latencyMs.${field} must be a non-negative number`)
  }
  if (typeof live.costUsd !== 'number' || live.costUsd < 0) problems.push('release.json: live: costUsd must be a non-negative number')
  return problems
}

/** The price basis and the declared pass-rate identity. */
function liveArithmeticProblems(live) {
  const problems = []
  if (!isPricingBasis(live.pricing)) problems.push('release.json: live: pricing must record the price basis')
  if (Math.abs(live.passRate - live.passedTrials / live.trials) > 1e-9) problems.push('release.json: live: passRate must equal passedTrials / trials')
  return problems
}

/**
 * Problems in the live section's identity: model, prompt/tool version, and
 * trial counts. A live section without these cannot say which model produced
 * the result.
 *
 * @param {object} live Live section.
 * @returns {string[]} Violations.
 */
function liveIdentityProblems(live) {
  const header = liveHeaderProblems(live)
  if (header.length > 0) return header
  return [...liveTokenProblems(live), ...liveLatencyProblems(live), ...liveArithmeticProblems(live)]
}

/**
 * Problems in one live check row.
 *
 * @param {object} row Reported check row.
 * @param {string} label Row label.
 * @returns {string[]} Violations.
 */
function liveCheckRowProblems(row, label) {
  return ruleProblems(label, [
    rule(typeof row.scenario === 'string' && row.scenario.trim() !== '', 'scenario is required'),
    rule(typeof row.check === 'string' && row.check.trim() !== '', 'check is required'),
    rule(Number.isSafeInteger(row.ran) && row.ran >= 1, 'ran must be a positive integer'),
    rule(Number.isSafeInteger(row.attempted) && row.attempted >= row.ran, 'attempted must be at least ran'),
    rule(Number.isSafeInteger(row.passedTrials) && row.passedTrials >= 0 && row.passedTrials <= row.ran, 'passedTrials must be between zero and ran'),
    rule(typeof row.met === 'boolean', 'met must be a boolean'),
  ])
}

/**
 * Problems in the live section's check rows and their coverage of the catalog.
 *
 * @param {object} live Live section.
 * @param {object} catalog Parsed invariant catalog.
 * @returns {string[]} Violations.
 */
/** Problems in the shape of every reported live check row. */
function liveRowShapeProblems(live) {
  return live.checks.flatMap((row, index) => liveCheckRowProblems(row, `release.json: live.checks[${index}]`))
}

/** The live reference one catalog check cites, parsed. */
function liveRefOf(check) {
  const ref = (check.evidence ?? []).find((entry) => typeof entry === 'string' && entry.startsWith('live:'))
  return /^live:([^#]+)#(.+)$/u.exec(String(ref ?? ''))
}

/** Problems in one catalog live check's reported row. */
function liveCheckCoverageProblems(live, check) {
  const parsed = liveRefOf(check)
  if (parsed === null) return [`release.json: live check ${check.id} cites no live:<scenario>#<check> reference`]
  const row = live.checks.find((candidate) => candidate.scenario === parsed[1] && candidate.check === parsed[2])
  if (row === undefined) return [`release.json: live check ${check.id} has no measured row for live:${parsed[1]}#${parsed[2]}`]
  if (check.state === 'passing' && row.met !== true) {
    return [`release.json: live check ${check.id} is passing in the catalog but ${String(row.passedTrials)}/${String(row.ran)} trials met the assertion`]
  }
  return []
}

/** Every live check in the catalog must have a matching row. */
function liveCoverageProblems(live, catalog) {
  return catalog.invariants
    .flatMap((invariant) => (invariant.checks ?? []).filter((check) => check.lane === 'live'))
    .flatMap((check) => liveCheckCoverageProblems(live, check))
}

/** The failure rows must match the failed trial count. */
function liveFailureCountProblems(live) {
  const failed = live.trials - live.passedTrials
  return live.failures.length === failed
    ? []
    : [`release.json: live.failures must contain one row per failed trial (${String(failed)})`]
}

/**
 * Problems in the live section's check rows and their coverage of the catalog.
 *
 * @param {object} live Live section.
 * @param {object} catalog Parsed invariant catalog.
 * @returns {string[]} Violations.
 */
function liveRowsProblems(live, catalog) {
  return [...liveRowShapeProblems(live), ...liveCoverageProblems(live, catalog), ...liveFailureCountProblems(live)]
}

/**
 * Problems in the live section.
 *
 * @param {object} report Parsed release evidence.
 * @param {object} catalog Parsed invariant catalog.
 * @returns {string[]} Violations.
 */
function liveProblems(report, catalog) {
  const live = report.live
  if (live === null || typeof live !== 'object' || Array.isArray(live)) {
    return ['release.json: live must be an object recorded by the live lane; it is not optional in V8']
  }
  const problems = liveIdentityProblems(live)
  if (problems.length > 0) return problems
  return liveRowsProblems(live, catalog)
}

/**
 * Problems in one budget metric row's shape for its catalog check.
 *
 * @param {object} row Reported metric row.
 * @param {object} check Catalog budget check.
 * @returns {string[]} Violations.
 */
/** Problems in the latency fields of one budget row. */
function latencyRowProblems(row, check, label) {
  const targets = check.targetMs ?? {}
  const keys = Object.keys(targets)
  const problems = [
    ...keys.filter((key) => typeof row.p95Ms?.[key] !== 'number' || row.p95Ms[key] < 0)
      .map((key) => `${label}: p95Ms.${key} must be a non-negative number`),
    ...keys.filter((key) => typeof row.p50Ms?.[key] !== 'number' || row.p50Ms[key] < 0)
      .map((key) => `${label}: p50Ms.${key} must be a non-negative number`),
    ...keys.filter((key) => row.targetMs?.[key] !== targets[key])
      .map((key) => `${label}: targetMs.${key} must equal the catalog's ${String(targets[key])}`),
  ]
  if (JSON.stringify(row.baselineMs) !== JSON.stringify(check.baselineMs)) problems.push(`${label}: baselineMs must equal the catalog's declared baseline`)
  if (row.samples?.overview !== row.samples?.inbox) problems.push(`${label}: both routes must use the same sample count`)
  return problems
}

/** Problems in the count/bytes fields of one budget row. */
function countRowProblems(row, check, label) {
  const problems = []
  if (row.value !== undefined && (typeof row.value !== 'number' || row.value < 0)) problems.push(`${label}: value must be a non-negative number`)
  if (row.target !== check.target) problems.push(`${label}: target must equal the catalog's ${String(check.target)}`)
  if (row.baseline !== check.baseline) problems.push(`${label}: baseline must equal the catalog's ${String(check.baseline)}`)
  return problems
}

/**
 * Problems in one budget metric row's shape for its catalog check.
 *
 * @param {object} row Reported metric row.
 * @param {object} check Catalog budget check.
 * @returns {string[]} Violations.
 */
function budgetMetricProblems(row, check) {
  const label = `release.json: budgets.metrics.${check.id}`
  const problems = row.metric === check.metric ? [] : [`${label}: metric must be ${String(check.metric)}`]
  if (check.state === 'blocked') return problems
  if (check.metric === 'latency-ms') return [...problems, ...latencyRowProblems(row, check, label)]
  return [...problems, ...countRowProblems(row, check, label)]
}

/**
 * Problems in one catalog budget check's row and verdict.
 *
 * @param {object} row Reported metric row.
 * @param {object} check Catalog budget check.
 * @returns {string[]} Violations.
 */
/** Problems in a passing budget row's verdict. */
function passingBudgetVerdictProblems(row, check, label) {
  const problems = row.passed === true ? [] : [`${label}: a passing budget check must record passed true`]
  if (check.metric !== 'latency-ms') {
    if (row.value > check.target) problems.push(`${label}: measured value exceeds its target`)
    return problems
  }
  for (const [key, target] of Object.entries(check.targetMs ?? {})) {
    if (row.p95Ms?.[key] > target) problems.push(`${label}: p95 ${key} exceeds its target`)
  }
  return problems
}

/** Problems in a blocked or missing budget row's verdict. */
function nonPassingBudgetVerdictProblems(row, check, label) {
  const problems = row.passed === true ? [`${label}: a ${String(check.state)} budget check cannot record passed true`] : []
  if (check.state !== 'blocked') return problems
  if (typeof row.reason === 'string' && row.reason.trim() !== '') return problems
  return [...problems, `${label}: a blocked budget check needs its exit-condition reason`]
}

/**
 * Problems in one catalog budget check's row and verdict.
 *
 * @param {object} row Reported metric row.
 * @param {object} check Catalog budget check.
 * @returns {string[]} Violations.
 */
function budgetRowProblems(row, check) {
  const label = `release.json: budgets.metrics.${check.id}`
  const shape = budgetMetricProblems(row, check)
  return check.state === 'passing'
    ? [...shape, ...passingBudgetVerdictProblems(row, check, label)]
    : [...shape, ...nonPassingBudgetVerdictProblems(row, check, label)]
}

/**
 * Problems in the budget section and its coverage of the catalog.
 *
 * @param {object} report Parsed release evidence.
 * @param {object} catalog Parsed invariant catalog.
 * @returns {string[]} Violations.
 */
/** The header fields of the budget section. */
function budgetSectionProblems(budgets) {
  return ruleProblems('release.json: budgets', [
    rule(budgets.command === 'npm run test:budget', 'command must be npm run test:budget'),
    rule(budgets.env === 'budget', 'env must be budget'),
    rule(isNonNegativeInteger(budgets.warmup), 'warmup must be a non-negative integer'),
    rule(isPositiveIntegerValue(budgets.samples), 'samples must be a positive integer'),
    rule(budgets.result === 'pass', 'result must record the lane verdict'),
    rule(budgets.metrics !== null && typeof budgets.metrics === 'object' && !Array.isArray(budgets.metrics), 'metrics must be an object'),
  ])
}

/** The catalog's budget checks. */
function catalogBudgetChecks(catalog) {
  return catalog.invariants.flatMap((invariant) => (invariant.checks ?? []).filter((check) => check.lane === 'budget'))
}

/** The missing, malformed, and extra budget rows. */
function budgetCoverageProblems(budgets, catalog) {
  const expected = catalogBudgetChecks(catalog)
  const missing = expected
    .filter((check) => budgets.metrics[check.id] === undefined)
    .map((check) => `release.json: budget check ${check.id} has no measured row`)
  const measured = expected
    .filter((check) => budgets.metrics[check.id] !== undefined)
    .flatMap((check) => budgetRowProblems(budgets.metrics[check.id], check))
  const extra = Object.keys(budgets.metrics)
    .filter((id) => !expected.some((check) => check.id === id))
    .map((id) => `release.json: budgets row ${id} does not match a budget check in the catalog`)
  return [...missing, ...measured, ...extra]
}

/**
 * Problems in the budget section and its coverage of the catalog.
 *
 * @param {object} report Parsed release evidence.
 * @param {object} catalog Parsed invariant catalog.
 * @returns {string[]} Violations.
 */
function budgetProblems(report, catalog) {
  const budgets = report.budgets
  if (budgets === null || typeof budgets !== 'object' || Array.isArray(budgets)) {
    return ['release.json: budgets must be an object recorded by the budget lane; it is not optional in V8']
  }
  const header = budgetSectionProblems(budgets)
  return header.length > 0 ? header : budgetCoverageProblems(budgets, catalog)
}

/**
 * Problems in the not-run list. `live` and `budgets` are measured in V8, so
 * listing either as not run is a contradiction; any other lane must explain
 * itself.
 *
 * @param {object} report Parsed release evidence.
 * @returns {string[]} Violations.
 */
/** Problems in one not-run row. */
function notRunRowProblems(row) {
  const wellFormed = typeof row?.lane === 'string' && typeof row?.reason === 'string' && row.reason.trim() !== ''
  if (!wellFormed) return ['release.json: every notRun row needs a lane and a non-empty reason']
  return row.lane === 'live' || row.lane === 'budgets'
    ? [`release.json: ${row.lane} is measured in V8 and cannot be listed in notRun`]
    : []
}

/**
 * Problems in the not-run list. `live` and `budgets` are measured in V8, so
 * listing either as not run is a contradiction; any other lane must explain
 * itself.
 *
 * @param {object} report Parsed release evidence.
 * @returns {string[]} Violations.
 */
function notRunProblems(report) {
  if (!Array.isArray(report.notRun)) return ['release.json: notRun must be an array']
  return report.notRun.flatMap(notRunRowProblems)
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
  const problems = identityProblems(report, packageVersion, catalog)
  if (!Array.isArray(catalog?.invariants)) return [...problems, 'cannot judge release evidence without tests/acceptance/invariants.json']
  problems.push(...liveProblems(report, catalog), ...budgetProblems(report, catalog), ...rowsProblems(report, catalog), ...notRunProblems(report), ...hostMatrixProblems(report.hosts))
  const expected = evidenceSummary(catalog, report)
  if (JSON.stringify(report.summary) !== JSON.stringify(expected)) {
    problems.push('release.json: summary must equal the status counts recomputed from the evidence rows')
  }
  return problems
}

/** The host roles the release evidence must cover (PLAN-V0.4 §7 E10). */
const HOST_ROLES = Object.freeze(['floor', 'latest'])

/**
 * Shape and completeness problems in the optional `hosts[]` block.
 *
 * Each row names one role, the version that binary reported, a SHA-256 of its
 * path, and the matrix gates it passed; a reused floor role also carries the
 * `reusedFrom` list naming the latest gates that covered it. A present block
 * must be well formed in every mode; `required` additionally demands both
 * roles, which is what `evidence:verify` and `release:verify` enforce.
 * Requiring them only when asked keeps `npm run check:repo-rules` able to read evidence
 * recorded before the matrix landed.
 *
 * @param {unknown} hosts Parsed `hosts` field.
 * @param {{required?: boolean}} [options] Whether both roles are mandatory.
 * @returns {string[]} One message per problem.
 */
export function hostMatrixProblems(hosts, { required = false } = {}) {
  if (hosts === undefined) {
    return required ? ['release.json: hosts[] is missing; a release needs one host record per role (floor, latest)'] : []
  }
  if (!Array.isArray(hosts)) return ['release.json: hosts must be an array of host rows']
  const problems = []
  const seen = new Set()
  for (const [index, row] of hosts.entries()) problems.push(...hostRowProblems(row, index, seen))
  if (!required) return problems
  for (const role of HOST_ROLES) {
    if (!seen.has(role)) problems.push(`release.json: hosts[] is missing the ${role} host record; a release requires both roles`)
  }
  return problems
}

/**
 * Warnings a recorded host matrix carries but that must not block a release.
 *
 * `binarySha256` is the SHA-256 of the configured path, so two equal values mean
 * floor and latest resolved the same binary. Both roles then booted the same
 * host: their lanes still ran, but they cannot prove a newer host is compatible.
 * Emitting this warning keeps two identical rows from reading as a dual-version
 * pass; the release gate reports it and the recorder prints it (KI-95), while
 * the blocker set stays unchanged so a same-binary record is still usable.
 *
 * @param {unknown} hosts Parsed `hosts` field.
 * @returns {string[]} Warning messages; empty when the roles used different binaries.
 */
export function hostMatrixWarnings(hosts) {
  if (!Array.isArray(hosts)) return []
  const byRole = new Map()
  for (const row of hosts) {
    if (row !== null && typeof row === 'object' && !Array.isArray(row) && HOST_ROLES.includes(row.role)) byRole.set(row.role, row)
  }
  const floor = byRole.get('floor')
  const latest = byRole.get('latest')
  if (floor === undefined || latest === undefined) return []
  if (typeof floor.binarySha256 !== 'string' || typeof latest.binarySha256 !== 'string') return []
  if (floor.binarySha256 !== latest.binarySha256) return []
  const version = typeof floor.version === 'string' ? floor.version : 'unknown version'
  return [`host matrix: floor and latest are the same binary (${version}, binarySha256 ${floor.binarySha256.slice(0, 12)}…); this is not dual-version evidence and does not prove newest-host compatibility (KI-95)`]
}

/**
 * Shape problems in one `hosts[]` row; records the role it claims in `seen` so
 * the caller can report a missing or duplicated role.
 *
 * @param {unknown} row Row under test.
 * @param {number} index Row index for messages.
 * @param {Set<string>} seen Roles already claimed by earlier rows.
 * @returns {string[]} One message per problem.
 */
function hostRowProblems(row, index, seen) {
  const label = `release.json: hosts[${index}]`
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return [`${label} must be an object`]
  const problems = hostRoleProblems(row, label, seen)
  if (typeof row.version !== 'string' || row.version.trim() === '') problems.push(`${label}.version must be the reported DSH version`)
  if (typeof row.binarySha256 !== 'string' || !SHA256.test(row.binarySha256)) problems.push(`${label}.binarySha256 must be a binary-path SHA-256`)
  if (!isGateList(row.gates)) problems.push(`${label}.gates must list the matrix gates that host passed`)
  problems.push(...hostRowReuseProblems(row, label))
  return problems
}

/** Shape problems in an optional host-row reuse annotation. */
function hostRowReuseProblems(row, label) {
  if (row.reusedFrom === undefined) return []
  if (!Array.isArray(row.reusedFrom) || row.reusedFrom.length === 0) {
    return [`${label}.reusedFrom must be a non-empty list of reuse records`]
  }
  return row.reusedFrom.flatMap((entry, index) => reusedFromProblems(entry)
    .map((problem) => `${label}.reusedFrom[${index}]: ${problem}`))
}

/** The role problems of one host row; records a first claim in `seen`. */
function hostRoleProblems(row, label, seen) {
  if (!HOST_ROLES.includes(row.role)) return [`${label}.role must be floor or latest`]
  if (seen.has(row.role)) return [`${label}.role repeats ${row.role}`]
  seen.add(row.role)
  return []
}

/** Whether a value is a non-empty list of gate ids. */
function isGateList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((gate) => typeof gate === 'string' && gate !== '')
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
 * The reuse records whose original HEAD no longer explains the current tree.
 *
 * For every command row with `reusedFrom`, the paths changed between the
 * recorded HEAD and the current HEAD must stay outside the gate's declared
 * `inputs`. An intersecting path makes that channel stale: the evidence claims
 * a result the current tree no longer supports. An unknown gate, a gate with no
 * declared inputs, and a HEAD that is not an ancestor all fail closed.
 * Evidence-only paths (`docs/`, `.agents/notes/`, `tests/acceptance/evidence/`)
 * are filtered before the intersection: they cannot change a measured channel
 * result, and the evidence file itself is committed right after the run that
 * wrote it, so counting it would expire every channel the report cites.
 *
 * @param {object} input
 * @param {object} input.report Parsed release evidence.
 * @param {Map<string, string[]>} input.gateInputs Gate id to its declared input globs.
 * @param {string} input.headSha Current HEAD.
 * @param {(priorHead: string) => boolean} input.isAncestor Whether a reused HEAD is HEAD or an ancestor.
 * @param {(priorHead: string) => string[]|null} input.changedPathsBetween Paths changed since a reused HEAD, or null when git cannot answer.
 * @returns {string[]} Violations.
 */
export function reuseFreshnessProblems({ report, gateInputs, headSha, isAncestor, changedPathsBetween }) {
  const commands = Array.isArray(report?.commands) ? report.commands : []
  const problems = []
  for (const [index, command] of commands.entries()) {
    const reused = command?.reusedFrom
    if (reused === undefined) continue
    const where = `release.json: commands[${index}] (gate ${String(reused?.gateId)})`
    problems.push(...reuseRecordProblems(reused, { where, gateInputs, headSha, isAncestor, changedPathsBetween }))
  }
  return problems
}

/**
 * Freshness problems for one reused command record, in the order they are
 * reported: malformed shape, unknown gate, no declared inputs, non-ancestor
 * HEAD, unreadable changed paths, then an intersecting input.
 *
 * @param {object} reused The `reusedFrom` record.
 * @param {object} ctx
 * @param {string} ctx.where The `release.json: commands[i]` message prefix.
 * @param {Map<string, string[]>} ctx.gateInputs Gate id to its declared input globs.
 * @param {string} ctx.headSha Current HEAD.
 * @param {(priorHead: string) => boolean} ctx.isAncestor Whether a reused HEAD is HEAD or an ancestor.
 * @param {(priorHead: string) => string[]|null} ctx.changedPathsBetween Paths changed since a reused HEAD.
 * @returns {string[]} Violations for this record.
 */
function reuseRecordProblems(reused, { where, gateInputs, headSha, isAncestor, changedPathsBetween }) {
  const shape = reusedFromProblems(reused)
  if (shape.length > 0) return shape.map((problem) => `${where}: ${problem}`)
  const inputs = gateInputs.get(reused.gateId)
  if (inputs === undefined) {
    return [`${where} was reused from run ${reused.runId}, but the gate graph does not declare that gate`]
  }
  if (inputs.length === 0) {
    return [`${where} was reused from run ${reused.runId}, but the gate declares no inputs so its result cannot be checked for staleness`]
  }
  if (reused.headSha === headSha) return []
  return staleReuseProblems(reused, { where, inputs, headSha, isAncestor, changedPathsBetween })
}

/**
 * Staleness problems for a reused record whose HEAD differs from the current
 * one: a non-ancestor, unreadable paths, or an input the current tree changed.
 *
 * @param {object} reused The `reusedFrom` record.
 * @param {object} ctx
 * @param {string} ctx.where The `release.json: commands[i]` message prefix.
 * @param {string[]} ctx.inputs The gate's declared input globs.
 * @param {string} ctx.headSha Current HEAD.
 * @param {(priorHead: string) => boolean} ctx.isAncestor Whether a reused HEAD is HEAD or an ancestor.
 * @param {(priorHead: string) => string[]|null} ctx.changedPathsBetween Paths changed since a reused HEAD.
 * @returns {string[]} Violations for this record.
 */
function staleReuseProblems(reused, { where, inputs, headSha, isAncestor, changedPathsBetween }) {
  if (!isAncestor(reused.headSha)) {
    return [`${where} was reused from HEAD ${reused.headSha}, which is not an ancestor of the current HEAD ${headSha}`]
  }
  const changed = changedPathsBetween(reused.headSha)
  if (changed === null) {
    return [`${where} was reused from HEAD ${reused.headSha}, but the changed paths to the current HEAD ${headSha} are unreadable`]
  }
  const offending = changed
    .filter((path) => !isEvidenceOnlyPath(path))
    .filter((path) => inputs.some((pattern) => patternMatches(pattern, path)))
  if (offending.length === 0) return []
  return [`${where} is stale: it was reused from HEAD ${reused.headSha} at run ${reused.runId}, but paths changed up to the current HEAD ${headSha} intersect its inputs: ${offending.join(', ')}`]
}

/**
 * Every violation in the release evidence.
 *
 * @param {object} input
 * @param {unknown} input.report Parsed `tests/acceptance/evidence/release.json`, or null when absent.
 * @param {object} input.catalog Parsed `tests/acceptance/invariants.json`.
 * @param {string} input.packageVersion Version from `package.json`.
 * @param {'structure'|'full'} [input.mode] Structure only (the `check-repo-rules` gate) or structure plus freshness (release).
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
  currentBuildArtifact = null,
}) {
  const problems = structureProblems({ report, catalog, packageVersion })
  if (mode === 'structure') return problems
  if (problems.length > 0) return [...problems, ...hostMatrixProblems(report?.hosts, { required: true })]
  if (report.formatVersion !== 2) return ['release.json: full verification requires formatVersion 2']
  if (!sameArtifact(report.buildArtifact, currentBuildArtifact)) problems.push('release.json: buildArtifact does not match the release build')
  return [...problems, ...hostMatrixProblems(report.hosts, { required: true }), ...freshnessProblems({
    report,
    headSha,
    headAncestor,
    changedPathsSinceHead,
    catalogSha256,
    currentDiffSha256,
    currentArtifactSha256,
  })]
}
