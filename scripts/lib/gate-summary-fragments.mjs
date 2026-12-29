/**
 * Gate summary fragments and the unit/code-health fragment renderers.
 *
 * Each gate's declaration carries a `summary` kind; the mode assembler in
 * `job-summary.mjs` picks the fragment renderer from this table. Unit and
 * code-health fragments collect the structured payloads their lanes write to
 * `DSH_SUMMARY_DIR`.
 */
import { detailsBlock, formatDuration, renderJobSummary, renderTable, shortSha } from './summary-format.mjs'

function failureOutcome(value) {
  return typeof value === 'string' && value !== '' && value !== 'success' && value !== 'skipped' ? value : null
}

function fragmentValue(fragments, key) {
  return fragments.find((fragment) => fragment[key] !== undefined)?.[key]
}

export function budgetWarningRows(fragments) {
  const warnings = fragmentValue(fragments, 'budgetWarnings')
  if (!Array.isArray(warnings)) return []
  return warnings.map((reason) => ({ check: 'budget', result: 'warning', reason }))
}

function unitFragmentValue(unit, unitOutcome) {
  if (unit === null) {
    return {
      ok: false,
      errors: [unitOutcome === null
        ? 'no unit coverage summary fragment was recorded'
        : `unit lane step outcome ${unitOutcome}; no test-unit fragment recorded`],
      owner: null,
      modules: [],
    }
  }
  if (unitOutcome === null) return unit
  return { ...unit, ok: false, errors: [...(Array.isArray(unit.errors) ? unit.errors : []), `unit lane step outcome ${unitOutcome}`] }
}

function missingGateFragment(codeOutcome, codeStatus) {
  if (codeOutcome !== null) {
    return { ok: false, problems: [`code-health lane step outcome ${codeOutcome}; no fallow-gate fragment recorded`] }
  }
  if (codeStatus === 'success') return { ok: false, problems: ['code-health lane succeeded but wrote no fallow-gate fragment'] }
  return undefined
}

function missingHealthFragment(codeOutcome, codeStatus) {
  if (codeOutcome !== null) {
    return {
      ok: false,
      decisionLine: `code-health lane step outcome ${codeOutcome}; no fallow-health fragment recorded`,
      score: 'n/a',
      report: '',
    }
  }
  if (codeStatus === 'success') {
    return { ok: false, decisionLine: 'code-health lane succeeded but wrote no fallow-health fragment', score: 'n/a', report: '' }
  }
  return undefined
}

function applyCodeOutcome(gate, health, codeOutcome) {
  if (codeOutcome === null || gate?.ok === false || health?.ok === false) return gate
  if (gate === undefined) return { ok: false, problems: [`code-health lane step outcome ${codeOutcome}`] }
  return { ...gate, ok: false, problems: [...(gate.problems ?? []), `code-health lane step outcome ${codeOutcome}`] }
}

/**
 * Aggregate the unit job's fragments and step outcomes into one summary.
 *
 * A failed/cancelled step without its expected fragment still produces a red
 * summary naming the step; a `success` code-health step without both fragments
 * is treated as missing evidence rather than as a pass.
 */
function resolveGateFragment(fragments, codeOutcome, codeStatus) {
  const value = fragmentValue(fragments, 'fallowGate')
  if (value !== undefined) return value
  return missingGateFragment(codeOutcome, codeStatus)
}

function resolveHealthFragment(fragments, codeOutcome, codeStatus) {
  const value = fragmentValue(fragments, 'fallowHealth')
  if (value !== undefined) return value
  return missingHealthFragment(codeOutcome, codeStatus)
}

function buildCodeHealth(gate, health) {
  const codeHealth = {}
  if (gate !== undefined) codeHealth.fallowGate = gate
  if (health !== undefined) codeHealth.fallowHealth = health
  return Object.keys(codeHealth).length > 0 ? codeHealth : null
}

function firstValue(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined) return value
  }
  return null
}

function unitProperty(unit, key) {
  return unit === null ? null : unit[key]
}

function fragmentEnvironment(environment, unit) {
  return {
    event: firstValue(environment.GITHUB_EVENT_NAME, 'local'),
    base: firstValue(environment.BASE_SHA, unitProperty(unit, 'base')),
    head: firstValue(environment.HEAD_SHA, environment.GITHUB_SHA, unitProperty(unit, 'head')),
  }
}

export function renderUnitFragments(fragments, { environment = process.env } = {}) {
  const unitOutcome = failureOutcome(environment.UNIT_LANE_OUTCOME)
  const codeStatus = environment.CODE_HEALTH_OUTCOME
  const codeOutcome = failureOutcome(codeStatus)
  const rawUnit = fragmentValue(fragments, 'unit')
  const unit = unitFragmentValue(rawUnit === undefined ? null : rawUnit, unitOutcome)
  const gateValue = resolveGateFragment(fragments, codeOutcome, codeStatus)
  const health = resolveHealthFragment(fragments, codeOutcome, codeStatus)
  const gate = applyCodeOutcome(gateValue, health, codeOutcome)
  const env = fragmentEnvironment(environment, unit)
  return renderUnitSummary({
    unit,
    warnings: budgetWarningRows(fragments),
    codeHealth: buildCodeHealth(gate, health),
    event: env.event,
    base: env.base,
    head: env.head,
  })
}

/** The first eight hex characters of a commit-ish string, or `-`. */

function percentage(covered, total) {
  return total === 0 ? '100.00' : ((covered / total) * 100).toFixed(2)
}

/** Markdown table of per-module coverage rows. */
export function formatModuleCoverageTable(rows) {
  const lines = [
    '| Module | Files | Lines | Branches | Functions |',
    '|---|---:|---:|---:|---:|',
  ]
  for (const row of rows) {
    lines.push(
      `| \`${row.module}\` | ${String(row.files)} | ${percentage(row.lines.covered, row.lines.total)}% | `
        + `${percentage(row.branches.covered, row.branches.total)}% | ${percentage(row.functions.covered, row.functions.total)}% |`,
    )
  }
  return lines.join('\n')
}

function appendUnitInputs(inputs, unit) {
  if (unit === null) return
  if (unit.testFiles !== undefined) inputs.push({ label: 'test files', value: String(unit.testFiles) })
  if (unit.jobs !== undefined) inputs.push({ label: 'jobs', value: String(unit.jobs) })
}

function unitSummaryInputs(unit, codeHealth, event, base, head) {
  const inputs = [
    { label: 'event', value: event },
    { label: 'base', value: shortSha(firstValue(base, unitProperty(unit, 'base'), unitProperty(codeHealth, 'base'))) },
    { label: 'head', value: shortSha(firstValue(head, unitProperty(unit, 'head'), unitProperty(codeHealth, 'head'))) },
  ]
  appendUnitInputs(inputs, unit)
  return inputs
}

function ownerSummary(unit, unitOk) {
  const owner = unit.owner ?? null
  if (owner === null) {
    const reason = 'owner map verdict unavailable'
    return { ok: false, reason, row: { check: 'owner map', result: 'failed', time: '-', reason } }
  }
  const ok = owner.ok !== false && unitOk
  const baseReason = `owner map ${String(owner.files)} files line ${percentage(owner.covered, owner.total)}% (${String(owner.covered)}/${String(owner.total)})`
  const failure = !ok && owner.failures?.length > 0 ? `; ${String(owner.failures.length)} failure(s): ${owner.failures[0]}` : ''
  const reason = `${baseReason}${failure}`
  return { ok, reason, row: { check: 'owner map', result: ok ? 'passed' : 'failed', time: '-', reason } }
}

function unitErrors(unit) {
  const errors = unit.errors
  return Array.isArray(errors) ? errors.join('; ') : ''
}

function unitCoverageRow(unit, unitOk, errors) {
  if (unitOk) {
    return {
      check: 'test-unit',
      result: 'passed',
      time: formatDuration(unit.durationMs),
      reason: `${String(unit.testFiles ?? 0)} test files on ${String(unit.jobs ?? 0)} worker(s)`,
    }
  }
  return {
    check: 'test-unit',
    result: 'failed',
    time: formatDuration(unit.durationMs),
    reason: errors === '' ? 'unit coverage failed' : errors,
  }
}

function unitModulesDetails(unit) {
  if (!Array.isArray(unit.modules) || unit.modules.length === 0) return []
  const detail = detailsBlock('Coverage by src module', formatModuleCoverageTable(unit.modules))
  return detail === null ? [] : [detail]
}

function unitSuccessReason(unit, owner) {
  const cover = owner === null ? '?' : percentage(owner.covered, owner.total)
  return `${String(unit.testFiles ?? 0)} test files, owner map ${cover}%`
}

function unitSection(unit) {
  const unitOk = unit.ok !== false
  const errors = unitErrors(unit)
  const owner = ownerSummary(unit, unitOk)
  const ok = unitOk && owner.ok
  const reason = ok ? unitSuccessReason(unit, unit.owner) : (errors === '' ? owner.reason : errors)
  return {
    results: [unitCoverageRow(unit, unitOk, errors), owner.row],
    details: unitModulesDetails(unit),
    parts: [{ ok, label: 'unit coverage', reason }],
    degraded: unit.degraded === true,
  }
}

function fallowGateRowResult(ok, degraded) {
  if (!ok) return 'failed'
  if (degraded) return 'degraded'
  return 'passed'
}

function fallowGateReason(ok, degraded, gate) {
  if (degraded) return gate.problems?.join('; ') || 'code-health degraded'
  if (ok) {
    return `${String(gate.introduced ?? 0)} introduced (${String(gate.exempted ?? 0)} tool-declared warnings), ${String(gate.worsened ?? 0)} worsened`
  }
  return gate.problems?.join('; ') || 'fallow gate failed'
}

function describeFallowGate(gate) {
  const ok = gate.ok !== false
  const degraded = gate.degraded === true
  const reason = fallowGateReason(ok, degraded, gate)
  return {
    results: [{ check: 'fallow-gate', result: fallowGateRowResult(ok, degraded), time: '-', reason }],
    details: [],
    parts: [{ ok, degraded, label: 'fallow gate', reason }],
    degraded,
  }
}

function describeFallowHealth(health) {
  const ok = health.ok !== false
  const degraded = health.degraded === true
  const reason = `${health.decisionLine ?? 'health verdict unavailable'}${health.score !== undefined ? `; health score ${String(health.score)}` : ''}`
  const details = health.report !== undefined && health.report !== ''
    ? [detailsBlock('Fallow health report', health.report)].filter((detail) => detail !== null)
    : []
  return {
    results: [{ check: 'fallow health', result: !ok ? 'failed' : degraded ? 'degraded' : 'passed', time: '-', reason }],
    details,
    parts: [{ ok, degraded, label: 'fallow health', reason }],
    degraded,
  }
}

function unitSections(unit, codeHealth) {
  const sections = []
  if (unit !== null) sections.push(unitSection(unit))
  if (codeHealth !== null) {
    if (codeHealth.fallowGate !== undefined) sections.push(describeFallowGate(codeHealth.fallowGate))
    if (codeHealth.fallowHealth !== undefined) sections.push(describeFallowHealth(codeHealth.fallowHealth))
  }
  return sections
}

function unitSummaryStatus(sections, results, codeHealth) {
  if (results.some((row) => row.result === 'failed')) return 'failed'
  if (sections.some((section) => section.degraded)) return 'degraded'
  if (codeHealth !== null && codeHealth.degraded === true) return 'degraded'
  return 'passed'
}

/**
 * Summary for the `unit` job, with unit coverage data and optional code-health results.
 *
 * @param {{unit?: object|null, codeHealth?: object|null, event?: string, warnings?: object[],
 *   base?: string|null, head?: string|null}} input Job results.
 * @returns {string} Summary Markdown.
 */
export function renderUnitSummary({ unit = null, codeHealth = null, event = 'local', base = null, head = null, title = 'Run unit tests with coverage', artifacts = ['test-unit'], warnings = [] } = {}) {
  const sections = unitSections(unit, codeHealth)
  const results = [...sections.flatMap((section) => section.results), ...warnings]
  const details = sections.flatMap((section) => section.details)
  const parts = sections.flatMap((section) => section.parts)
  return renderJobSummary({
    title,
    status: unitSummaryStatus(sections, results, codeHealth),
    conclusion: conclusionOf(parts, 'no unit or code-health results recorded'),
    inputs: unitSummaryInputs(unit, codeHealth, event, base, head),
    results,
    details,
    artifacts,
  })
}


function conclusionOf(parts, fallback) {
  const failed = parts.filter((part) => part.ok === false)
  if (failed.length > 0) return failed.map((part) => `${part.label}: ${part.reason}`).join('; ')
  const degraded = parts.filter((part) => part.degraded === true)
  const chosen = degraded.length > 0 ? degraded : parts
  return chosen.length > 0 ? chosen.map((part) => `${part.label}: ${part.reason}`).join('; ') : fallback
}


function failedGateReason(gate) {
  if (gate.skipReason !== null && gate.skipReason !== undefined) return gate.skipReason
  const exitCode = gate.command?.exitCode ?? 'null'
  if (gate.signal !== null && gate.signal !== undefined) return `signal ${String(gate.signal)}; exit ${String(exitCode)}`
  return `exit ${String(exitCode)}`
}

const GATE_REASON = Object.freeze({
  reused: (gate) => {
    if (typeof gate.skipReason === 'string' && gate.skipReason !== '') return gate.skipReason
    return gate.reusedFrom === null || gate.reusedFrom === undefined
      ? 'reused'
      : `reused from ${String(gate.reusedFrom.runId)} at ${shortSha(gate.reusedFrom.headSha)}`
  },
  skipped: (gate) => gate.skipReason ?? gate.state,
  failed: failedGateReason,
  'not-selected': () => 'not selected',
  passed: (gate) => `exit ${String(gate.command?.exitCode ?? 0)}`,
})

export function gateReason(gate) {
  const handler = GATE_REASON[gate.state]
  return handler === undefined ? '-' : handler(gate)
}

function gateRow(gate) {
  return {
    check: gate.id,
    result: gate.state,
    time: formatDuration(gate.durationMs),
    reason: gateReason(gate),
  }
}

function ledgerStatus(ledger) {
  const verdict = ledger.summary?.verdict ?? 'failed'
  if (verdict === 'passed') return 'passed'
  if (verdict === 'incomplete') return 'degraded'
  return 'failed'
}

function gateIdsInState(ledger, state) {
  return (ledger.gates ?? []).filter((gate) => gate.state === state).map((gate) => gate.id)
}

function ledgerConclusion(ledger) {
  const verdict = ledger.summary?.verdict ?? 'failed'
  if (verdict === 'passed') return `${ledger.mode} aggregate passed in ${formatDuration(ledger.summary?.totalMs)}`
  const skipped = gateIdsInState(ledger, 'skipped')
  if (verdict === 'incomplete') return `${ledger.mode} aggregate incomplete; skipped: ${skipped.join(', ') || 'none'}`
  const failed = gateIdsInState(ledger, 'failed')
  const failedPart = failed.length > 0 ? `: ${failed.join(', ')}` : ''
  const skippedPart = skipped.length > 0 ? `; skipped: ${skipped.join(', ')}` : ''
  return `${ledger.mode} aggregate failed${failedPart}${skippedPart}`
}

function ledgerSummaryInputs(ledger, event) {
  return [
    { label: 'event', value: event },
    { label: 'base', value: shortSha(ledger.identity?.baseSha) },
    { label: 'head', value: shortSha(ledger.identity?.headSha) },
    { label: 'run', value: ledger.runId ?? '-' },
  ]
}

export function renderLedgerSummaryDocument(ledger, title, event, results) {
  return renderJobSummary({
    title,
    status: ledgerStatus(ledger),
    conclusion: ledgerConclusion(ledger),
    inputs: ledgerSummaryInputs(ledger, event),
    results,
    artifacts: [],
  })
}

/**
 * The invariant-delta rows the static summary appends after the gate rows.
 *
 * @param {{affected?: unknown[], reportOnly?: unknown[]}} invariantDelta Parsed delta report.
 * @returns {object[]} Result rows.
 */
export function invariantDeltaRows(invariantDelta) {
  if (invariantDelta === null || typeof invariantDelta !== 'object') return []
  const affected = Array.isArray(invariantDelta.affected) ? invariantDelta.affected.length : 0
  const reportOnly = Array.isArray(invariantDelta.reportOnly) ? invariantDelta.reportOnly.length : 0
  return [
    { check: 'invariant-delta affected', result: String(affected), time: '-', reason: `${String(affected)} affected invariant(s) in the diff` },
    { check: 'invariant-delta unchanged red', result: String(reportOnly), time: '-', reason: `${String(reportOnly)} unchanged red invariant(s), report-only` },
  ]
}

/** The generic result rows for one ledger, one per gate record. */
export function ledgerGateRows(ledger) {
  return (ledger.gates ?? []).map(gateRow)
}

/**
 * Summary for the `static` job, including invariant-delta counts.
 *
 * @param {{ledger: object, invariantDelta?: {affected?: unknown[], reportOnly?: unknown[]}|null,
 *   event?: string}} input Ledger and optional delta report.
 * @returns {string} Summary Markdown.
 */
export function renderStaticSummary({ ledger, invariantDelta = null, event = 'local' }) {
  const results = ledgerGateRows(ledger)
  if (invariantDelta !== null && typeof invariantDelta === 'object') results.push(...invariantDeltaRows(invariantDelta))
  return renderLedgerSummaryDocument(ledger, 'Run static checks', event, results)
}
