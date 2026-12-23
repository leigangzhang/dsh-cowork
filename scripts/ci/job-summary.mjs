/**
 * One Markdown job-summary format shared by every CI job producer.
 *
 * A summary is a heading named after the job display name, a one-line verdict
 * (`✅ passed` / `❌ failed` / `⚠️ degraded` with the reason), Inputs, Results
 * as a table, long content in `<details>` blocks, and the job's Artifacts.
 * `writeJobSummary` skips silently when `$GITHUB_STEP_SUMMARY` is unset, never
 * serializes environment variables, and keeps the whole file under 1 MiB by
 * truncating with a visible note.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Ceiling for one job summary file. */
export const MAX_SUMMARY_BYTES = 1024 * 1024

const MAX_MIB = 1024 * 1024
const STATUS_LABEL = Object.freeze({
  passed: '✅ passed',
  failed: '❌ failed',
  degraded: '⚠️ degraded',
})

/**
 * Write a structured summary fragment for a multi-step job.
 *
 * Intermediate steps write fragments to the directory named by
 * `DSH_SUMMARY_DIR`; the job's final step aggregates them into one summary.
 *
 * @param {string} name Fragment file name (without `.json`).
 * @param {object} fragment Structured summary data.
 * @param {{environment?: Record<string, string|undefined>}} [options] Environment with the fragment directory.
 * @returns {boolean} True when a fragment was written.
 */
export function writeSummaryFragment(name, fragment, { environment = process.env } = {}) {
  const directory = environment.DSH_SUMMARY_DIR
  if (typeof directory !== 'string' || directory === '') return false
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, `${name}.json`), `${JSON.stringify(fragment, null, 2)}\n`)
  return true
}

function parseFragment(path, job) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' && parsed.job === job ? parsed : null
  } catch {
    // A half-written fragment is not evidence; the aggregator ignores it.
    return null
  }
}

/**
 * Read the fragments recorded for one job.
 *
 * @param {string} job Job id stored in each fragment.
 * @param {{dir?: string|null, environment?: Record<string, string|undefined>}} [options] Fragment directory.
 * @returns {object[]} Parsed fragments in deterministic file-name order.
 */
export function readJobFragments(job, { dir = null, environment = process.env } = {}) {
  const directory = dir ?? environment.DSH_SUMMARY_DIR
  if (typeof directory !== 'string' || directory === '' || !existsSync(directory)) return []
  return readdirSync(directory)
    .filter((entry) => entry.endsWith('.json'))
    .sort()
    .map((name) => parseFragment(join(directory, name), job))
    .filter((fragment) => fragment !== null)
}

function failureOutcome(value) {
  return typeof value === 'string' && value !== '' && value !== 'success' && value !== 'skipped' ? value : null
}

function fragmentValue(fragments, key) {
  return fragments.find((fragment) => fragment[key] !== undefined)?.[key]
}

function unitFragmentValue(unit, unitOutcome) {
  if (unit === null) {
    return {
      ok: false,
      errors: [unitOutcome === null
        ? 'no unit coverage summary fragment was recorded'
        : `unit lane step outcome ${unitOutcome}; no unit-coverage fragment recorded`],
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
    codeHealth: buildCodeHealth(gate, health),
    event: env.event,
    base: env.base,
    head: env.head,
  })
}

/** The first eight hex characters of a commit-ish string, or `-`. */
export function shortSha(value) {
  const text = String(value ?? '').trim()
  if (text === '') return '-'
  return /^[0-9a-f]{7,64}$/iu.test(text) ? text.slice(0, 8) : text
}

/** Format a millisecond duration for a summary cell. */
export function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`
}

function singleLine(value) {
  return String(value ?? '').replace(/\s+/gu, ' ').trim()
}

function escapeCell(value) {
  return singleLine(value).replaceAll('|', '\\|')
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function renderTable(headers, rows) {
  const lines = [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
  ]
  for (const row of rows) lines.push(`| ${row.map(escapeCell).join(' | ')} |`)
  return lines.join('\n')
}

function sliceUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

/**
 * Truncate a summary to a byte ceiling, appending a visible truncation note.
 *
 * @param {string} content Summary Markdown.
 * @param {number} [maxBytes] Byte ceiling.
 * @returns {string} Content within the ceiling.
 */
export function truncateJobSummary(content, maxBytes = MAX_SUMMARY_BYTES) {
  const originalBytes = Buffer.byteLength(content, 'utf8')
  if (originalBytes <= maxBytes) return content
  const limit = maxBytes === MAX_SUMMARY_BYTES ? '1 MiB' : `${String(maxBytes)} bytes`
  const note = `\n\n> ⚠️ Summary truncated at ${limit} (original ${String(originalBytes)} bytes); see the job log for full details.\n`
  const room = maxBytes - Buffer.byteLength(note, 'utf8')
  if (room <= 0) return sliceUtf8(note.trimStart(), maxBytes)
  return `${sliceUtf8(content, room).trimEnd()}${note}`
}

function renderInputSection(inputs) {
  const items = inputs.length === 0 ? ['- none'] : inputs.map((input) => `- ${singleLine(input.label)}: ${singleLine(input.value)}`)
  return ['### Inputs', '', ...items, '']
}

function renderResultsSection(results, table) {
  if (table !== null) {
    if (!Array.isArray(table.headers) || !Array.isArray(table.rows)) throw new Error('job summary table needs headers and rows')
    return ['### Results', '', renderTable(table.headers, table.rows), '']
  }
  return ['### Results', '', renderTable(
    ['check', 'result', 'time', 'reason'],
    results.map((row) => [row.check, row.result, row.time ?? '-', row.reason ?? '-']),
  ), '']
}

function renderDetailSection(details) {
  const lines = []
  for (const detail of details) {
    lines.push(`<details><summary>${escapeHtml(detail.summary)}</summary>`, '', String(detail.content ?? '').trimEnd(), '', '</details>', '')
  }
  return lines
}

function renderArtifactSection(artifacts) {
  const items = artifacts.length === 0 ? ['- none'] : artifacts.map((artifact) => `- \`${singleLine(artifact)}\``)
  return ['### Artifacts', '', ...items, '']
}

/**
 * Render one job summary document.
 *
 * @param {{title: string, status: 'passed'|'failed'|'degraded', conclusion: string,
 *   inputs?: Array<{label: string, value: unknown}>,
 *   results?: Array<{check: string, result: string, time?: string, reason?: string}>,
 *   table?: {headers: string[], rows: Array<Array<unknown>>}|null,
 *   details?: Array<{summary: string, content: string}>,
 *   artifacts?: string[]}} input Summary model.
 * @returns {string} Markdown document.
 */
export function renderJobSummary({
  title,
  status,
  conclusion,
  inputs = [],
  results = [],
  table = null,
  details = [],
  artifacts = [],
}) {
  if (typeof title !== 'string' || title.trim() === '') throw new Error('job summary needs a title')
  if (STATUS_LABEL[status] === undefined) throw new Error(`job summary status must be passed, failed, or degraded, got ${JSON.stringify(status)}`)
  return [
    `## ${title}`,
    '',
    `${STATUS_LABEL[status]} — ${singleLine(conclusion)}`,
    '',
    ...renderInputSection(inputs),
    ...renderResultsSection(results, table),
    ...renderDetailSection(details),
    ...renderArtifactSection(artifacts),
  ].join('\n')
}

/**
 * Append one summary document to `$GITHUB_STEP_SUMMARY`, if configured.
 *
 * Existing content is preserved. The combined file is capped at `maxBytes`; a
 * file without a configured path is skipped silently.
 *
 * @param {string} content Rendered summary Markdown.
 * @param {{environment?: Record<string, string|undefined>, path?: string|null,
 *   maxBytes?: number, writeFile?: typeof writeFileSync, readFile?: typeof readFileSync,
 *   exists?: typeof existsSync}} [options] Target and injectable filesystem seams.
 * @returns {boolean} True when a file was written, false when skipped.
 */
export function writeJobSummary(content, {
  environment = process.env,
  path = null,
  maxBytes = MAX_SUMMARY_BYTES,
  writeFile = writeFileSync,
  readFile = readFileSync,
  exists = existsSync,
} = {}) {
  const target = path ?? environment.GITHUB_STEP_SUMMARY
  if (typeof target !== 'string' || target === '') return false
  let existing = ''
  if (exists(target)) existing = readFile(target, 'utf8')
  const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
  writeFile(target, truncateJobSummary(`${existing}${separator}${content}`, maxBytes))
  return true
}

function detailsBlock(summary, content) {
  if (typeof content !== 'string' || content.trim() === '') return null
  return { summary, content }
}

function conclusionOf(parts, fallback) {
  const failed = parts.filter((part) => part.ok === false)
  if (failed.length > 0) return failed.map((part) => `${part.label}: ${part.reason}`).join('; ')
  const degraded = parts.filter((part) => part.degraded === true)
  const chosen = degraded.length > 0 ? degraded : parts
  return chosen.length > 0 ? chosen.map((part) => `${part.label}: ${part.reason}`).join('; ') : fallback
}

function scopeOptionalInputs(inputs) {
  const optional = [
    ['head_ref', inputs.headRef, (value) => value !== undefined && value !== '', (value) => String(value)],
    ['same_repo', inputs.sameRepo, (value) => value !== undefined, (value) => String(value)],
    ['heavy_auto', inputs.heavyAuto, (value) => value !== undefined, (value) => value === '' ? 'unset' : String(value)],
    ['heavy_label', inputs.heavyLabel, (value) => value !== undefined, (value) => String(value)],
  ]
  return optional
    .filter(([, value, present]) => present(value))
    .map(([label, value, , format]) => ({ label, value: format(value) }))
}

function scopeChangedPathsDetail(paths) {
  if (paths.length === 0) return { summary: 'Changed paths (0)', content: 'no changed paths' }
  return { summary: `Changed paths (${String(paths.length)})`, content: paths.map((path) => `- \`${path}\``).join('\n') }
}

/**
 * Summary for the `scope` job.
 *
 * @param {{base: string, head: string, result: object, decision: object,
 *   reasons: {docsOnly: string, coreOnly: string},
 *   inputs?: Record<string, unknown>}} input Classification and decision.
 * @returns {string} Summary Markdown.
 */
export function renderScopeSummary({ base, head, result, decision, reasons, inputs = {} }) {
  return renderJobSummary({
    title: 'Scope the change',
    status: 'passed',
    conclusion: `heavy ${decision.heavy} (${decision.heavyReason}); heavy_run=${String(decision.heavyRun)} (${decision.heavyRunReason})`,
    inputs: [
      { label: 'event', value: inputs.eventName ?? 'local' },
      { label: 'base', value: shortSha(base) },
      { label: 'head', value: shortSha(head) },
      { label: 'changed paths', value: String(result.paths.length) },
      ...scopeOptionalInputs(inputs),
    ],
    results: [
      { check: 'docs_only', result: String(result.docsOnly), time: '-', reason: reasons.docsOnly },
      { check: 'core_only', result: String(result.coreOnly), time: '-', reason: reasons.coreOnly },
      { check: 'heavy', result: decision.heavy, time: '-', reason: decision.heavyReason },
      { check: 'heavy_run', result: String(decision.heavyRun), time: '-', reason: decision.heavyRunReason },
    ],
    details: [scopeChangedPathsDetail(result.paths)],
    artifacts: [],
  })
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

function gateReason(gate) {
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

function ledgerSummaryDocument(ledger, title, event, results) {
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
 * Summary for the `static` job, including invariant-delta counts.
 *
 * @param {{ledger: object, invariantDelta?: {affected?: unknown[], reportOnly?: unknown[]}|null,
 *   event?: string}} input Ledger and optional delta report.
 * @returns {string} Summary Markdown.
 */
export function renderStaticSummary({ ledger, invariantDelta = null, event = 'local' }) {
  const results = (ledger.gates ?? []).map(gateRow)
  if (invariantDelta !== null && typeof invariantDelta === 'object') {
    const affected = Array.isArray(invariantDelta.affected) ? invariantDelta.affected.length : 0
    const reportOnly = Array.isArray(invariantDelta.reportOnly) ? invariantDelta.reportOnly.length : 0
    results.push(
      { check: 'invariant-delta affected', result: String(affected), time: '-', reason: `${String(affected)} affected invariant(s) in the diff` },
      { check: 'invariant-delta unchanged red', result: String(reportOnly), time: '-', reason: `${String(reportOnly)} unchanged red invariant(s), report-only` },
    )
  }
  return ledgerSummaryDocument(ledger, 'Run static checks', event, results)
}

/** Generic gate-runner summary for aggregates that are not a CI job. */
export function renderGatesSummary({ ledger, title, event = 'local' }) {
  return ledgerSummaryDocument(ledger, title, event, (ledger.gates ?? []).map(gateRow))
}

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
      check: 'unit-coverage',
      result: 'passed',
      time: formatDuration(unit.durationMs),
      reason: `${String(unit.testFiles ?? 0)} test files on ${String(unit.jobs ?? 0)} worker(s)`,
    }
  }
  return {
    check: 'unit-coverage',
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
 * @param {{unit?: object|null, codeHealth?: object|null, event?: string,
 *   base?: string|null, head?: string|null}} input Job results.
 * @returns {string} Summary Markdown.
 */
export function renderUnitSummary({ unit = null, codeHealth = null, event = 'local', base = null, head = null, title = 'Run unit tests with coverage', artifacts = ['unit-coverage'] } = {}) {
  const sections = unitSections(unit, codeHealth)
  const results = sections.flatMap((section) => section.results)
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

function heavyUnitSourceRow(source) {
  if (source === null || source === undefined) return null
  const reasonParts = [source.reason ?? 'no reuse reason']
  if (source.runId !== null && source.runId !== undefined) reasonParts.push(`run ${String(source.runId)}`)
  return {
    check: 'unit-coverage source',
    result: source.source === 'ci-run' ? 'reused' : 'local',
    time: '-',
    reason: reasonParts.join('; '),
  }
}

function heavyCommandState(command) {
  if (command.state !== undefined) return command.state
  if (command.exitCode === 0) return 'passed'
  if (command.exitCode === null || command.exitCode === undefined) return 'missing'
  return 'failed'
}

function heavyCommandFallbackReason(command) {
  if (command.reason !== undefined && command.reason !== null && command.reason !== '') return command.reason
  if (command.signal !== null && command.signal !== undefined) return `signal ${String(command.signal)}; exit ${String(command.exitCode)}`
  if (command.exitCode === null || command.exitCode === undefined) return 'no exit code'
  return `exit ${String(command.exitCode)}`
}

function heavyCommandRow(command) {
  const reasonParts = [command.blocking ? 'blocking' : 'observational', heavyCommandFallbackReason(command)]
  if (command.detail !== undefined && command.detail !== null && command.detail !== '') reasonParts.push(command.detail)
  return {
    check: command.name,
    result: heavyCommandState(command),
    time: formatDuration(command.durationMs),
    reason: reasonParts.join('; '),
  }
}

function heavyResultRow(result) {
  const reasons = Array.isArray(result.reasons) ? result.reasons : []
  return {
    check: 'heavy-result',
    result: result.result ?? 'fail',
    time: '-',
    reason: reasons.length > 0 ? reasons.join('; ') : 'no blocking reasons',
  }
}

function coverageGapContent(gaps) {
  if (gaps === null) return 'unavailable'
  if (gaps.available === true) return `${gaps.text ?? ''}${gaps.truncated === true ? '\n\n(truncated)' : ''}`
  return gaps.reason === undefined ? 'unavailable' : String(gaps.reason)
}

function heavyInputs(result, ledger, event) {
  return [
    { label: 'event', value: event },
    { label: 'base', value: shortSha(result.base) },
    { label: 'head', value: shortSha(result.head) },
    { label: 'current main', value: shortSha(result.currentMain) },
    { label: 'run', value: ledger?.runId ?? '-' },
  ]
}

/**
 * Summary for the `heavy` job.
 *
 * @param {{result: object, ledger?: object|null, commands: object[],
 *   unitCoverage?: object|null, event?: string}} input Heavy result and gate records.
 * @returns {string} Summary Markdown.
 */
export function renderHeavySummary({ result, ledger = null, commands = [], unitCoverage = null, event = 'local' }) {
  const source = unitCoverage ?? result.unitCoverage
  const sourceRow = heavyUnitSourceRow(source)
  const commandRows = commands.map(heavyCommandRow)
  const results = [...(sourceRow === null ? [] : [sourceRow]), ...commandRows, heavyResultRow(result)]
  const reasons = Array.isArray(result.reasons) ? result.reasons : []
  const passed = result.result === 'pass'
  const blocking = commands.filter((command) => command.blocking)
  const blockingPassed = blocking.filter((command) => command.exitCode === 0).length
  const gapDetail = detailsBlock('Coverage gaps', coverageGapContent(result.coverageGaps ?? null))
  return renderJobSummary({
    title: 'Run host checks on the heavy runner',
    status: passed ? 'passed' : 'failed',
    conclusion: passed
      ? `heavy result pass (${String(blockingPassed)}/${String(blocking.length)} blocking commands passed)`
      : `heavy result fail: ${reasons.join('; ') || 'blocking command failed'}`,
    inputs: heavyInputs(result, ledger, event),
    results,
    details: gapDetail === null ? [] : [gapDetail],
    artifacts: ['heavy-result'],
  })
}

/**
 * Summary for the `pr-gate` job.
 *
 * @param {{input: object, verdict: {ok: boolean, errors: string[], rows: object[]},
 *   event?: string, base?: string|null, head?: string|null}} input Job results and verdict.
 * @returns {string} Summary Markdown.
 */
export function renderPrGateSummary({ input, verdict, event = 'local', base = null, head = null }) {
  const rows = (verdict.rows ?? []).map((row) => [
    row.job,
    row.result ?? 'missing',
    row.required,
    row.verdict,
    row.reason,
  ])
  return renderJobSummary({
    title: 'Require all checks to pass',
    status: verdict.ok ? 'passed' : 'failed',
    conclusion: verdict.ok
      ? 'all required jobs succeeded or were skipped by scope'
      : `${String(verdict.errors.length)} job check(s) failed: ${verdict.errors.join('; ')}`,
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: shortSha(base) },
      { label: 'head', value: shortSha(head) },
      { label: 'docs_only', value: String(input.docsOnly) },
      { label: 'heavy_required', value: String(input.heavyRequired) },
    ],
    table: { headers: ['job', 'result', 'required?', 'verdict', 'reason'], rows },
    artifacts: [],
  })
}

/**
 * Summary for the `base-recheck` job.
 *
 * @param {{label: string, outcome: {pulls?: object[], relabeled?: number[], skippedDrafts?: number[]}|null,
 *   failures?: string[], event?: string, base?: string|null, head?: string|null}} input Relabel outcome.
 * @returns {string} Summary Markdown.
 */
export function renderBaseRecheckSummary({ label, outcome, failures = [], event = 'local', base = null, head = null }) {
  const entries = Array.isArray(outcome?.pulls) ? outcome.pulls : []
  const results = entries.map((entry) => ({
    check: `#${String(entry.number)} ${entry.title ?? '(untitled)'}`,
    result: entry.action,
    time: '-',
    reason: entry.reason ?? '-',
  }))
  const failedEntries = entries.filter((entry) => entry.action === 'failed')
  const relabeled = entries.filter((entry) => entry.action === 'relabeled').length
  const drafts = entries.filter((entry) => entry.action === 'skipped-draft').length
  const ok = failures.length === 0 && failedEntries.length === 0
  return renderJobSummary({
    title: 'Invalidate stale PR verdicts',
    status: ok ? 'passed' : 'failed',
    conclusion: ok
      ? `processed ${String(entries.length)} PR(s): relabeled ${String(relabeled)}, skipped ${String(drafts)} draft(s)`
      : `${String(failures.length + failedEntries.length)} failure(s): ${[...failures, ...failedEntries.map((entry) => entry.reason)].join('; ')}`,
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: shortSha(base) },
      { label: 'head', value: shortSha(head) },
      { label: 'label', value: label },
    ],
    results,
    artifacts: [],
  })
}

const FAILED_STEP_OUTCOMES = new Set(['failure', 'cancelled', 'timed_out'])

function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : ''
}

function stepOutcomeOf(steps, id) {
  const entry = steps?.[id]
  return nonEmptyString(entry?.outcome) || nonEmptyString(entry?.conclusion) || 'unknown'
}

function stepRowsOf(steps, labels) {
  return Object.entries(labels).map(([id, label]) => {
    const result = stepOutcomeOf(steps, id)
    return { check: label, result, time: '-', reason: result === 'success' ? '-' : result }
  })
}

function stepFailuresOf(steps, labels, ignored = []) {
  const ignoredIds = new Set(ignored)
  return Object.entries(labels)
    .filter(([id]) => !ignoredIds.has(id))
    .filter(([id]) => FAILED_STEP_OUTCOMES.has(stepOutcomeOf(steps, id)))
    .map(([id, label]) => ({ id, label, outcome: stepOutcomeOf(steps, id) }))
}

function toleratedFailuresOf(steps, labels, ignored) {
  return stepFailuresOf(steps, labels, []).filter((failure) => ignored.includes(failure.id))
}

function describeFailures(failures) {
  return failures.map((failure) => `${failure.label} (${failure.outcome})`).join('; ')
}

function ledgerGateDetail(ledger) {
  if (ledger === null || typeof ledger !== 'object' || !Array.isArray(ledger.gates)) return null
  const rows = ledger.gates.map((gate) => [gate.id, gate.state, formatDuration(gate.durationMs), gateReason(gate)])
  return detailsBlock(`Gates (${String(ledger.gates.length)})`, renderTable(['gate', 'result', 'time', 'reason'], rows))
}

function dashed(value) {
  return value ?? '-'
}

function heavyNightlyStatus(jobStatus, heavyOutcome, failures) {
  const badOutcome = heavyOutcome !== '' && heavyOutcome !== 'success'
  return jobStatus !== 'success' || badOutcome || failures.length > 0 ? 'failed' : 'passed'
}

function heavyNightlyReason(failures, jobStatus, heavyOutcome) {
  if (failures.length > 0) return describeFailures(failures)
  return `job status ${jobStatus}${heavyOutcome === '' ? '' : `; aggregate ${heavyOutcome}`}`
}

/**
 * Summary for the Heavy Nightly job.
 *
 * @param {{event?: string, head?: string|null, base?: string, runId?: string|null,
 *   jobStatus?: string, heavyOutcome?: string, steps?: object, labels?: Record<string, string>,
 *   ledger?: object|null, artifacts?: string[]}} input Nightly job facts.
 * @returns {string} Summary Markdown.
 */
export function renderHeavyNightlySummary({
  event = 'schedule',
  head = null,
  base = 'origin/main',
  runId = null,
  jobStatus = 'unknown',
  heavyOutcome = '',
  steps = {},
  labels = {},
  ledger = null,
  artifacts = [],
}) {
  const failures = stepFailuresOf(steps, labels)
  const status = heavyNightlyStatus(jobStatus, heavyOutcome, failures)
  const detail = ledgerGateDetail(ledger)
  return renderJobSummary({
    title: 'Run the heavy nightly checks',
    status,
    conclusion: status === 'failed' ? heavyNightlyReason(failures, jobStatus, heavyOutcome) : 'all heavy nightly checks passed',
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: base },
      { label: 'head', value: shortSha(head) },
      { label: 'run', value: dashed(runId) },
    ],
    results: stepRowsOf(steps, labels),
    details: detail === null ? [] : [detail],
    artifacts,
  })
}

function planDetails(shardPlan, runsOn) {
  const details = []
  if (shardPlan !== null && typeof shardPlan === 'object' && Array.isArray(shardPlan.shards)) {
    const rows = shardPlan.shards.map((shard) => [
      `shard ${String(shard.index + 1)}/${String(shardPlan.shards.length)}`,
      Array.isArray(shard.files) ? shard.files.length : 0,
      Array.isArray(shard.mutants) ? shard.mutants.length : 0,
      formatDuration(shard.estimatedDurationMs),
    ])
    details.push(detailsBlock(
      `Shard plan (${String(shardPlan.shards.length)} shards)`,
      renderTable(['shard', 'files', 'mutants', 'estimate'], rows),
    ))
  }
  if (typeof runsOn === 'string' && runsOn !== '') {
    details.push(detailsBlock('Shard placement', `runs-on: \`${runsOn}\``))
  }
  return details.filter((detail) => detail !== null)
}

function planStatusOf(failures, degradedSteps, jobStatus) {
  if (failures.length > 0 || jobStatus !== 'success') return 'failed'
  return degradedSteps.length > 0 ? 'degraded' : 'passed'
}

function planDegradedReason(degradedSteps) {
  return degradedSteps.map((step) => `${step.label} ${step.outcome}`).join('; ')
}

function planConclusionOf(status, failures, degradedSteps, jobStatus, head) {
  if (status === 'failed') return describeFailures(failures) || `job status ${jobStatus}`
  if (status === 'degraded') return `peer not ready for shards (${planDegradedReason(degradedSteps)})`
  return `plan built and delivered for ${shortSha(head)}`
}

function planInputsOf({ event, head, runId, shards, deadline, peerHost, localRepo }) {
  return [
    { label: 'event', value: event },
    { label: 'head', value: shortSha(head) },
    { label: 'run', value: dashed(runId) },
    { label: 'shards', value: dashed(shards) },
    { label: 'deadline', value: dashed(deadline) },
    { label: 'peer', value: dashed(peerHost) },
    { label: 'local checkout', value: dashed(localRepo) },
  ]
}

/**
 * Summary for the mutation plan job.
 *
 * @param {{event?: string, head?: string|null, runId?: string|null, deadline?: string|null,
 *   peerHost?: string|null, localRepo?: string|null, shards?: string|null,
 *   steps?: object, labels?: Record<string, string>, tolerated?: string[],
 *   runsOn?: string|null, shardPlan?: object|null, jobStatus?: string, artifacts?: string[]}} input Plan job facts.
 * @returns {string} Summary Markdown.
 */
export function renderMutationPlanSummary({
  event = 'schedule',
  head = null,
  runId = null,
  deadline = null,
  peerHost = null,
  localRepo = null,
  shards = null,
  steps = {},
  labels = {},
  tolerated = [],
  runsOn = null,
  shardPlan = null,
  jobStatus = 'success',
  artifacts = [],
}) {
  const failures = stepFailuresOf(steps, labels, tolerated)
  const degradedSteps = toleratedFailuresOf(steps, labels, tolerated)
  const status = planStatusOf(failures, degradedSteps, jobStatus)
  return renderJobSummary({
    title: 'Plan the mutation shards',
    status,
    conclusion: planConclusionOf(status, failures, degradedSteps, jobStatus, head),
    inputs: planInputsOf({ event, head, runId, shards, deadline, peerHost, localRepo }),
    results: stepRowsOf(steps, labels),
    details: planDetails(shardPlan, runsOn),
    artifacts,
  })
}

function ledgerStateOf(meta) {
  if (meta === null || typeof meta !== 'object') return { result: 'missing', reason: 'the shard wrote no metadata' }
  const code = Number(meta.exitCode)
  if (code === 0) return { result: 'complete', reason: `exit 0 on ${String(meta.runner ?? 'unknown')}` }
  if (code === 3) return { result: 'partial', reason: `partial ledger at deadline on ${String(meta.runner ?? 'unknown')}` }
  const reason = typeof meta.reason === 'string' && meta.reason !== '' ? meta.reason : `exit ${String(meta.exitCode)}`
  return { result: 'failed', reason }
}

function shardStatusOf(steps, labels, meta) {
  const failures = stepFailuresOf(steps, labels)
  const ledger = ledgerStateOf(meta)
  if (failures.length > 0 && meta === null) return { status: 'failed', reason: describeFailures(failures), ledger }
  if (ledger.result === 'failed') return { status: 'failed', reason: ledger.reason, ledger }
  if (ledger.result === 'partial' || (ledger.result === 'complete' && failures.length > 0)) {
    return { status: 'degraded', reason: failures.length > 0 ? describeFailures(failures) : ledger.reason, ledger }
  }
  return { status: 'passed', reason: ledger.reason, ledger }
}

function shardLogDetail(logTail) {
  if (typeof logTail !== 'string' || logTail.trim() === '') return null
  return detailsBlock('Shard log tail', `\`\`\`\n${logTail.trimEnd()}\n\`\`\``)
}

/**
 * Summary for one mutation shard matrix job.
 *
 * @param {{shard: string|number, shards: string|number, head?: string|null, deadline?: string|null,
 *   runner?: string|null, planDelivery?: string|null, steps?: object,
 *   labels?: Record<string, string>, meta?: object|null, logTail?: string, artifacts?: string[]}} input Shard facts.
 * @returns {string} Summary Markdown.
 */
export function renderMutationShardSummary({
  shard,
  shards,
  head = null,
  deadline = null,
  runner = null,
  planDelivery = null,
  steps = {},
  labels = {},
  meta = null,
  logTail = '',
  artifacts = [],
}) {
  const verdict = shardStatusOf(steps, labels, meta)
  const rows = stepRowsOf(steps, labels)
  rows.push({
    check: 'shard ledger',
    result: verdict.ledger.result,
    time: '-',
    reason: verdict.ledger.reason,
  })
  const detail = shardLogDetail(logTail)
  return renderJobSummary({
    title: `Run mutation shard ${String(shard)} of ${String(shards)}`,
    status: verdict.status,
    conclusion: verdict.reason,
    inputs: [
      { label: 'shard', value: `${String(shard)}/${String(shards)}` },
      { label: 'head', value: shortSha(head) },
      { label: 'deadline', value: dashed(deadline) },
      { label: 'runner', value: dashed(runner) },
      { label: 'plan delivery', value: dashed(planDelivery) },
    ],
    results: rows,
    details: detail === null ? [] : [detail],
    artifacts,
  })
}

function shardStatusRow(status, total) {
  const minutes = status.minutes === null || status.minutes === undefined ? '-' : `${String(status.minutes)}m`
  return {
    check: `shard ${String(status.shard)}/${String(total)}`,
    result: status.ledger,
    time: minutes,
    reason: status.failure ?? `${String(status.runner ?? 'unknown')} exit ${String(status.exitCode ?? '?')}`,
  }
}

function collectRow(check, result, reason) {
  return { check, result: result ?? 'unknown', time: '-', reason }
}

function collectMergeRow(mergeExit) {
  return collectRow('merge', mergeExit === '0' ? 'passed' : 'failed', `exit ${mergeExit || 'none'}`)
}

function collectOutcomeRow(check, outcome, describe) {
  const result = outcome ?? 'unknown'
  return collectRow(check, result, result === 'success' ? '-' : describe(result))
}

function collectDriftRow(outcome, count) {
  const reason = count === null || count === undefined ? 'no drift report' : `drift ${String(count)}`
  return collectRow('cache check', outcome ?? 'unknown', reason)
}

function collectResultRows({ statuses, shards, planResult, planPeer, shardResult, syncOutcome, mergeExit, floorsOutcome, driftOutcome, driftCount, publishOutcome }) {
  return [
    collectRow('plan job', planResult, `peer plan delivery: ${planPeer ?? 'unknown'}`),
    collectRow('shard jobs', shardResult, '-'),
    ...statuses.map((status) => shardStatusRow(status, shards)),
    collectMergeRow(mergeExit),
    collectOutcomeRow('floors', floorsOutcome, (result) => `outcome ${result}`),
    collectDriftRow(driftOutcome, driftCount),
    collectRow('baseline publish', publishOutcome, '-'),
    collectOutcomeRow('peer cache sync', syncOutcome, (result) => `outcome ${result}`),
  ]
}

function collectDetails({ shardMarkdown, logs = {}, runDropFiles = [] }) {
  const details = []
  if (typeof shardMarkdown === 'string' && shardMarkdown.trim() !== '') {
    details.push(detailsBlock('Shard status', shardMarkdown.trimEnd()))
  }
  for (const name of ['merge', 'floors', 'drift']) {
    const text = logs[name]
    if (typeof text !== 'string' || text.trim() === '') continue
    details.push(detailsBlock(`${name} log`, `\`\`\`\n${text.trimEnd()}\n\`\`\``))
  }
  if (Array.isArray(runDropFiles) && runDropFiles.length > 0) {
    details.push(detailsBlock(`Run drop files (${String(runDropFiles.length)})`, runDropFiles.map((name) => `- \`${name}\``).join('\n')))
  }
  return details.filter((detail) => detail !== null)
}

function collectDegradedReasons(syncOutcome, planPeer) {
  const reasons = []
  if (syncOutcome !== 'success') reasons.push(`peer cache sync: ${syncOutcome}`)
  if (planPeer !== 'success') reasons.push(`peer plan delivery: ${planPeer}`)
  return reasons
}

function collectStatusOf(failures, degraded) {
  if (failures.length > 0) return 'failed'
  return degraded.length > 0 ? 'degraded' : 'passed'
}

function collectConclusionOf(failures, degraded) {
  if (failures.length > 0) {
    const shown = failures.slice(0, 3).join('; ')
    const more = failures.length > 3 ? `; +${String(failures.length - 3)} more` : ''
    return `${String(failures.length)} failure(s): ${shown}${more}`
  }
  if (degraded.length > 0) return `night is green with a degraded peer (${degraded.join('; ')})`
  return 'every shard completed, the merged ledger meets the floors, and the cache check found no drift'
}

function collectInputsOf({ event, head, runUrl, peer, shards, planPeer }) {
  return [
    { label: 'event', value: event },
    { label: 'head', value: shortSha(head) },
    { label: 'run', value: dashed(runUrl) },
    { label: 'peer', value: dashed(peer) },
    { label: 'shards', value: String(shards) },
    { label: 'plan peer delivery', value: planPeer },
  ]
}

/**
 * Summary for the mutation collect job.
 *
 * @param {{event?: string, head?: string|null, runUrl?: string|null, peer?: string|null,
 *   shards?: string, planResult?: string, planPeer?: string, shardResult?: string,
 *   syncOutcome?: string, mergeExit?: string, floorsOutcome?: string, driftOutcome?: string,
 *   driftCount?: number|null, publishOutcome?: string, statuses?: object[], failures?: string[],
 *   shardMarkdown?: string, logs?: Record<string, string>, runDropFiles?: string[],
 *   artifacts?: string[]}} input Collect job facts.
 * @returns {string} Summary Markdown.
 */
export function renderMutationCollectSummary({
  event = 'schedule',
  head = null,
  runUrl = null,
  peer = null,
  shards = '6',
  planResult = 'unknown',
  planPeer = 'unknown',
  shardResult = 'unknown',
  syncOutcome = 'unknown',
  mergeExit = '',
  floorsOutcome = 'unknown',
  driftOutcome = 'unknown',
  driftCount = null,
  publishOutcome = 'unknown',
  statuses = [],
  failures = [],
  shardMarkdown = '',
  logs = {},
  runDropFiles = [],
  artifacts = [],
}) {
  const degraded = collectDegradedReasons(syncOutcome, planPeer)
  return renderJobSummary({
    title: 'Collect and publish the mutation results',
    status: collectStatusOf(failures, degraded),
    conclusion: collectConclusionOf(failures, degraded),
    inputs: collectInputsOf({ event, head, runUrl, peer, shards, planPeer }),
    results: collectResultRows({
      statuses, shards, planResult, planPeer, shardResult, syncOutcome,
      mergeExit, floorsOutcome, driftOutcome, driftCount, publishOutcome,
    }),
    details: collectDetails({ shardMarkdown, logs, runDropFiles }),
    artifacts,
  })
}

function cliMain() {
  const command = process.argv[2]
  if (command !== 'write-unit') {
    throw new Error('usage: node scripts/ci/job-summary.mjs write-unit (reads DSH_SUMMARY_DIR and GITHUB_STEP_SUMMARY)')
  }
  const fragments = readJobFragments('unit')
  const content = renderUnitFragments(fragments)
  if (!writeJobSummary(content, { environment: process.env })) {
    throw new Error('GITHUB_STEP_SUMMARY is not set')
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    cliMain()
  } catch (error) {
    process.stderr.write(`job-summary: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
