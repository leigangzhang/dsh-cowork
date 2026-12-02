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
function liveIdentityProblems(live) {
  const label = 'release.json: live'
  const problems = ruleProblems(label, [
    rule(live.command === 'npm run test:e2e:live', 'command must be npm run test:e2e:live'),
    rule(typeof live.model?.provider === 'string' && live.model.provider.trim() !== '', 'model.provider is required'),
    rule(typeof live.model?.model === 'string' && live.model.model.trim() !== '', 'model.model is required'),
    rule(typeof live.model?.effort === 'string' && live.model.effort.trim() !== '', 'model.effort is required'),
    rule(/^[0-9a-f]{64}$/u.test(String(live.promptVersion?.sha256 ?? '')), 'promptVersion.sha256 must be a SHA-256'),
    rule(Number.isSafeInteger(live.toolVersion?.schemaBudgetBytes) && live.toolVersion.schemaBudgetBytes > 0, 'toolVersion.schemaBudgetBytes must be a positive integer'),
    rule(Number.isSafeInteger(live.trials) && live.trials > 0, 'trials must be a positive integer'),
    rule(Number.isSafeInteger(live.passedTrials) && live.passedTrials >= 0 && live.passedTrials <= live.trials, 'passedTrials must be between zero and trials'),
    rule(typeof live.passRate === 'number' && live.passRate >= 0 && live.passRate <= 1, 'passRate must be in [0, 1]'),
    rule(Array.isArray(live.checks) && live.checks.length > 0, 'checks must be a non-empty array'),
    rule(Array.isArray(live.failures), 'failures must be an array'),
  ])
  if (problems.length > 0) return problems
  const tokens = live.tokens ?? {}
  for (const field of ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
    if (!Number.isSafeInteger(tokens[field]) || tokens[field] < 0) problems.push(`${label}: tokens.${field} must be a non-negative integer`)
  }
  for (const field of ['llmMs', 'ttftMs']) {
    if (typeof live.latencyMs?.[field] !== 'number' || live.latencyMs[field] < 0) problems.push(`${label}: latencyMs.${field} must be a non-negative number`)
  }
  if (typeof live.costUsd !== 'number' || live.costUsd < 0) problems.push(`${label}: costUsd must be a non-negative number`)
  if (live.pricing === null || typeof live.pricing !== 'object' || Array.isArray(live.pricing)) {
    problems.push(`${label}: pricing must record the price basis`)
  }
  if (Math.abs(live.passRate - live.passedTrials / live.trials) > 1e-9) problems.push(`${label}: passRate must equal passedTrials / trials`)
  return problems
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
function liveRowsProblems(live, catalog) {
  const problems = []
  const expected = catalog.invariants.flatMap((invariant) => (invariant.checks ?? [])
    .filter((check) => check.lane === 'live')
    .map((check) => ({ invariant, check })))
  for (const [index, row] of live.checks.entries()) {
    problems.push(...liveCheckRowProblems(row, `release.json: live.checks[${index}]`))
  }
  for (const { check } of expected) {
    const ref = (check.evidence ?? []).find((entry) => typeof entry === 'string' && entry.startsWith('live:'))
    const parsed = /^live:([^#]+)#(.+)$/u.exec(String(ref ?? ''))
    if (parsed === null) {
      problems.push(`release.json: live check ${check.id} cites no live:<scenario>#<check> reference`)
      continue
    }
    const row = live.checks.find((candidate) => candidate.scenario === parsed[1] && candidate.check === parsed[2])
    if (row === undefined) {
      problems.push(`release.json: live check ${check.id} has no measured row for ${String(ref)}`)
    } else if (check.state === 'passing' && row.met !== true) {
      problems.push(`release.json: live check ${check.id} is passing in the catalog but ${String(row.passedTrials)}/${String(row.ran)} trials met the assertion`)
    }
  }
  const failed = live.trials - live.passedTrials
  if (live.failures.length !== failed) {
    problems.push(`release.json: live.failures must contain one row per failed trial (${String(failed)})`)
  }
  return problems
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
function budgetMetricProblems(row, check) {
  const label = `release.json: budgets.metrics.${check.id}`
  const problems = []
  if (row.metric !== check.metric) problems.push(`${label}: metric must be ${String(check.metric)}`)
  if (check.state === 'blocked') return problems
  if (check.metric === 'latency-ms') {
    const targets = check.targetMs
    for (const key of Object.keys(targets ?? {})) {
      if (typeof row.p95Ms?.[key] !== 'number' || row.p95Ms[key] < 0) problems.push(`${label}: p95Ms.${key} must be a non-negative number`)
      if (typeof row.p50Ms?.[key] !== 'number' || row.p50Ms[key] < 0) problems.push(`${label}: p50Ms.${key} must be a non-negative number`)
      if (row.targetMs?.[key] !== targets[key]) problems.push(`${label}: targetMs.${key} must equal the catalog's ${String(targets[key])}`)
    }
    if (JSON.stringify(row.baselineMs) !== JSON.stringify(check.baselineMs)) problems.push(`${label}: baselineMs must equal the catalog's declared baseline`)
    if (row.samples?.overview !== row.samples?.inbox) problems.push(`${label}: both routes must use the same sample count`)
  } else {
    if (row.value !== undefined && (typeof row.value !== 'number' || row.value < 0)) problems.push(`${label}: value must be a non-negative number`)
    if (row.target !== check.target) problems.push(`${label}: target must equal the catalog's ${String(check.target)}`)
    if (row.baseline !== check.baseline) problems.push(`${label}: baseline must equal the catalog's ${String(check.baseline)}`)
  }
  return problems
}

/**
 * Problems in one catalog budget check's row and verdict.
 *
 * @param {object} row Reported metric row.
 * @param {object} check Catalog budget check.
 * @returns {string[]} Violations.
 */
function budgetRowProblems(row, check) {
  const problems = budgetMetricProblems(row, check)
  const label = `release.json: budgets.metrics.${check.id}`
  if (check.state === 'passing') {
    if (row.passed !== true) problems.push(`${label}: a passing budget check must record passed true`)
    if (check.metric === 'latency-ms') {
      for (const [key, target] of Object.entries(check.targetMs)) {
        if (row.p95Ms?.[key] > target) problems.push(`${label}: p95 ${key} exceeds its target`)
      }
    } else if (row.value > check.target) {
      problems.push(`${label}: measured value exceeds its target`)
    }
  } else {
    if (row.passed === true) problems.push(`${label}: a ${String(check.state)} budget check cannot record passed true`)
    if (check.state === 'blocked' && (typeof row.reason !== 'string' || row.reason.trim() === '')) problems.push(`${label}: a blocked budget check needs its exit-condition reason`)
  }
  return problems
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
  const problems = ruleProblems('release.json: budgets', [
    rule(budgets.command === 'npm run test:budget', 'command must be npm run test:budget'),
    rule(budgets.env === 'budget', 'env must be budget'),
    rule(Number.isSafeInteger(budgets.warmup) && budgets.warmup >= 0, 'warmup must be a non-negative integer'),
    rule(Number.isSafeInteger(budgets.samples) && budgets.samples > 0, 'samples must be a positive integer'),
    rule(budgets.result === 'pass', 'result must record the lane verdict'),
    rule(budgets.metrics !== null && typeof budgets.metrics === 'object' && !Array.isArray(budgets.metrics), 'metrics must be an object'),
  ])
  if (problems.length > 0) return problems
  const expected = catalog.invariants.flatMap((invariant) => (invariant.checks ?? []).filter((check) => check.lane === 'budget'))
  for (const check of expected) {
    const row = budgets.metrics[check.id]
    if (row === undefined) problems.push(`release.json: budget check ${check.id} has no measured row`)
    else problems.push(...budgetRowProblems(row, check))
  }
  for (const id of Object.keys(budgets.metrics)) {
    if (!expected.some((check) => check.id === id)) problems.push(`release.json: budgets row ${id} does not match a budget check in the catalog`)
  }
  return problems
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
  const problems = []
  for (const row of report.notRun) {
    if (typeof row?.lane !== 'string' || typeof row?.reason !== 'string' || row.reason.trim() === '') {
      problems.push('release.json: every notRun row needs a lane and a non-empty reason')
    } else if (row.lane === 'live' || row.lane === 'budgets') {
      problems.push(`release.json: ${row.lane} is measured in V8 and cannot be listed in notRun`)
    }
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
  problems.push(...liveProblems(report, catalog), ...budgetProblems(report, catalog), ...rowsProblems(report, catalog), ...notRunProblems(report))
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
