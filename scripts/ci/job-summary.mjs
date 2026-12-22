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
  const fragments = []
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith('.json')).sort()) {
    try {
      const parsed = JSON.parse(readFileSync(join(directory, name), 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && parsed.job === job) fragments.push(parsed)
    } catch {
      // A half-written fragment is not evidence; the aggregator ignores it.
    }
  }
  return fragments
}

function failureOutcome(value) {
  return typeof value === 'string' && value !== '' && value !== 'success' && value !== 'skipped' ? value : null
}

/**
 * Aggregate the unit job's fragments and step outcomes into one summary.
 *
 * A failed/cancelled step without its expected fragment still produces a red
 * summary naming the step; a `success` code-health step without both fragments
 * is treated as missing evidence rather than as a pass.
 */
export function renderUnitFragments(fragments, { environment = process.env } = {}) {
  let unit = fragments.find((fragment) => fragment.unit !== undefined)?.unit ?? null
  let gate = fragments.find((fragment) => fragment.fallowGate !== undefined)?.fallowGate
  let health = fragments.find((fragment) => fragment.fallowHealth !== undefined)?.fallowHealth
  const unitOutcome = failureOutcome(environment.UNIT_LANE_OUTCOME)
  if (unit === null) {
    unit = {
      ok: false,
      errors: [unitOutcome === null
        ? 'no unit coverage summary fragment was recorded'
        : `unit lane step outcome ${unitOutcome}; no unit-coverage fragment recorded`],
      owner: null,
      modules: [],
    }
  } else if (unitOutcome !== null) {
    unit = { ...unit, ok: false, errors: [...(Array.isArray(unit.errors) ? unit.errors : []), `unit lane step outcome ${unitOutcome}`] }
  }
  const codeOutcome = failureOutcome(environment.CODE_HEALTH_OUTCOME)
  if (gate === undefined) {
    if (codeOutcome !== null) {
      gate = { ok: false, problems: [`code-health lane step outcome ${codeOutcome}; no fallow-gate fragment recorded`] }
    } else if (environment.CODE_HEALTH_OUTCOME === 'success') {
      gate = { ok: false, problems: ['code-health lane succeeded but wrote no fallow-gate fragment'] }
    }
  }
  if (health === undefined) {
    if (codeOutcome !== null) {
      health = {
        ok: false,
        decisionLine: `code-health lane step outcome ${codeOutcome}; no fallow-health fragment recorded`,
        score: 'n/a',
        report: '',
      }
    } else if (environment.CODE_HEALTH_OUTCOME === 'success') {
      health = { ok: false, decisionLine: 'code-health lane succeeded but wrote no fallow-health fragment', score: 'n/a', report: '' }
    }
  }
  if (codeOutcome !== null && gate?.ok !== false && health?.ok !== false) {
    gate = gate === undefined
      ? { ok: false, problems: [`code-health lane step outcome ${codeOutcome}`] }
      : { ...gate, ok: false, problems: [...(gate.problems ?? []), `code-health lane step outcome ${codeOutcome}`] }
  }
  const codeHealth = {}
  if (gate !== undefined) codeHealth.fallowGate = gate
  if (health !== undefined) codeHealth.fallowHealth = health
  return renderUnitSummary({
    unit,
    codeHealth: Object.keys(codeHealth).length > 0 ? codeHealth : null,
    event: environment.GITHUB_EVENT_NAME ?? 'local',
    base: environment.BASE_SHA ?? unit.base ?? null,
    head: environment.HEAD_SHA ?? environment.GITHUB_SHA ?? unit.head ?? null,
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
  const lines = [
    `## ${title}`,
    '',
    `${STATUS_LABEL[status]} — ${singleLine(conclusion)}`,
    '',
    '### Inputs',
    '',
  ]
  if (inputs.length === 0) lines.push('- none')
  else for (const input of inputs) lines.push(`- ${singleLine(input.label)}: ${singleLine(input.value)}`)
  lines.push('', '### Results', '')
  if (table !== null) {
    if (!Array.isArray(table.headers) || !Array.isArray(table.rows)) throw new Error('job summary table needs headers and rows')
    lines.push(renderTable(table.headers, table.rows))
  } else {
    lines.push(renderTable(
      ['check', 'result', 'time', 'reason'],
      results.map((row) => [row.check, row.result, row.time ?? '-', row.reason ?? '-']),
    ))
  }
  for (const detail of details) {
    lines.push('', `<details><summary>${escapeHtml(detail.summary)}</summary>`, '', String(detail.content ?? '').trimEnd(), '', '</details>')
  }
  lines.push('', '### Artifacts', '')
  if (artifacts.length === 0) lines.push('- none')
  else for (const artifact of artifacts) lines.push(`- \`${singleLine(artifact)}\``)
  lines.push('')
  return lines.join('\n')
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

/**
 * Summary for the `scope` job.
 *
 * @param {{base: string, head: string, result: object, decision: object,
 *   reasons: {docsOnly: string, coreOnly: string},
 *   inputs?: Record<string, unknown>}} input Classification and decision.
 * @returns {string} Summary Markdown.
 */
export function renderScopeSummary({ base, head, result, decision, reasons, inputs = {} }) {
  const summaryInputs = [
    { label: 'event', value: inputs.eventName ?? 'local' },
    { label: 'base', value: shortSha(base) },
    { label: 'head', value: shortSha(head) },
    { label: 'changed paths', value: String(result.paths.length) },
  ]
  if (inputs.headRef !== undefined && inputs.headRef !== '') summaryInputs.push({ label: 'head_ref', value: inputs.headRef })
  if (inputs.sameRepo !== undefined) summaryInputs.push({ label: 'same_repo', value: String(inputs.sameRepo) })
  if (inputs.heavyAuto !== undefined) summaryInputs.push({ label: 'heavy_auto', value: inputs.heavyAuto === '' ? 'unset' : String(inputs.heavyAuto) })
  if (inputs.heavyLabel !== undefined) summaryInputs.push({ label: 'heavy_label', value: String(inputs.heavyLabel) })
  const paths = result.paths.length === 0
    ? 'no changed paths'
    : result.paths.map((path) => `- \`${path}\``).join('\n')
  const detail = detailsBlock(`Changed paths (${String(result.paths.length)})`, paths)
  return renderJobSummary({
    title: 'Scope the change',
    status: 'passed',
    conclusion: `heavy ${decision.heavy} (${decision.heavyReason}); heavy_run=${String(decision.heavyRun)} (${decision.heavyRunReason})`,
    inputs: summaryInputs,
    results: [
      { check: 'docs_only', result: String(result.docsOnly), time: '-', reason: reasons.docsOnly },
      { check: 'core_only', result: String(result.coreOnly), time: '-', reason: reasons.coreOnly },
      { check: 'heavy', result: decision.heavy, time: '-', reason: decision.heavyReason },
      { check: 'heavy_run', result: String(decision.heavyRun), time: '-', reason: decision.heavyRunReason },
    ],
    details: detail === null ? [] : [detail],
    artifacts: [],
  })
}

function gateRow(gate) {
  let reason = '-'
  if (gate.state === 'reused') reason = gate.reusedFrom === null ? 'reused' : `reused from ${String(gate.reusedFrom.runId)} at ${shortSha(gate.reusedFrom.headSha)}`
  else if (gate.state === 'skipped') reason = gate.skipReason ?? gate.state
  else if (gate.state === 'failed') {
    if (gate.skipReason !== null && gate.skipReason !== undefined) reason = gate.skipReason
    else if (gate.signal !== null && gate.signal !== undefined) {
      reason = `signal ${String(gate.signal)}; exit ${String(gate.command?.exitCode ?? 'null')}`
    } else reason = `exit ${String(gate.command?.exitCode ?? '?')}`
  }
  else if (gate.state === 'not-selected') reason = 'not selected'
  else if (gate.state === 'passed') reason = `exit ${String(gate.command?.exitCode ?? 0)}`
  return {
    check: gate.id,
    result: gate.state,
    time: formatDuration(gate.durationMs),
    reason,
  }
}

function ledgerStatus(ledger) {
  const verdict = ledger.summary?.verdict ?? 'failed'
  if (verdict === 'passed') return 'passed'
  if (verdict === 'incomplete') return 'degraded'
  return 'failed'
}

function ledgerConclusion(ledger) {
  const verdict = ledger.summary?.verdict ?? 'failed'
  if (verdict === 'passed') return `${ledger.mode} aggregate passed in ${formatDuration(ledger.summary?.totalMs)}`
  const failed = (ledger.gates ?? []).filter((gate) => gate.state === 'failed').map((gate) => gate.id)
  const skipped = (ledger.gates ?? []).filter((gate) => gate.state === 'skipped').map((gate) => gate.id)
  if (verdict === 'incomplete') return `${ledger.mode} aggregate incomplete; skipped: ${skipped.join(', ') || 'none'}`
  return `${ledger.mode} aggregate failed${failed.length > 0 ? `: ${failed.join(', ')}` : ''}${skipped.length > 0 ? `; skipped: ${skipped.join(', ')}` : ''}`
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
  return renderJobSummary({
    title: 'Run static checks',
    status: ledgerStatus(ledger),
    conclusion: ledgerConclusion(ledger),
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: shortSha(ledger.identity?.baseSha) },
      { label: 'head', value: shortSha(ledger.identity?.headSha) },
      { label: 'run', value: ledger.runId ?? '-' },
    ],
    results,
    artifacts: [],
  })
}

/** Generic gate-runner summary for aggregates that are not a CI job. */
export function renderGatesSummary({ ledger, title, event = 'local' }) {
  return renderJobSummary({
    title,
    status: ledgerStatus(ledger),
    conclusion: ledgerConclusion(ledger),
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: shortSha(ledger.identity?.baseSha) },
      { label: 'head', value: shortSha(ledger.identity?.headSha) },
      { label: 'run', value: ledger.runId ?? '-' },
    ],
    results: (ledger.gates ?? []).map(gateRow),
    artifacts: [],
  })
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

/**
 * Summary for the `unit` job, with unit coverage data and optional code-health results.
 *
 * @param {{unit?: object|null, codeHealth?: object|null, event?: string,
 *   base?: string|null, head?: string|null}} input Job results.
 * @returns {string} Summary Markdown.
 */
export function renderUnitSummary({ unit = null, codeHealth = null, event = 'local', base = null, head = null, title = 'Run unit tests with coverage', artifacts = ['unit-coverage'] } = {}) {
  const results = []
  const details = []
  let degraded = codeHealth?.degraded === true || unit?.degraded === true
  const inputs = [
    { label: 'event', value: event },
    { label: 'base', value: shortSha(base ?? unit?.base ?? codeHealth?.base) },
    { label: 'head', value: shortSha(head ?? unit?.head ?? codeHealth?.head) },
  ]
  const parts = []
  if (unit !== null) {
    if (unit.testFiles !== undefined) inputs.push({ label: 'test files', value: String(unit.testFiles) })
    if (unit.jobs !== undefined) inputs.push({ label: 'jobs', value: String(unit.jobs) })
    const unitOk = unit.ok !== false
    results.push({
      check: 'unit-coverage',
      result: unitOk ? 'passed' : 'failed',
      time: formatDuration(unit.durationMs),
      reason: unitOk
        ? `${String(unit.testFiles ?? 0)} test files on ${String(unit.jobs ?? 0)} worker(s)`
        : (unit.errors?.join('; ') || 'unit coverage failed'),
    })
    const owner = unit.owner ?? null
    const ownerOk = owner?.ok !== false && unitOk
    const ownerReason = owner === null
      ? 'owner map verdict unavailable'
      : `owner map ${String(owner.files)} files line ${percentage(owner.covered, owner.total)}% (${String(owner.covered)}/${String(owner.total)})`
        + (!ownerOk && owner.failures?.length > 0 ? `; ${String(owner.failures.length)} failure(s): ${owner.failures[0]}` : '')
    results.push({ check: 'owner map', result: ownerOk ? 'passed' : 'failed', time: '-', reason: ownerReason })
    const unitFailureReason = (unit.errors ?? []).join('; ') || ownerReason
    parts.push({ ok: unitOk && ownerOk, label: 'unit coverage', reason: unitOk && ownerOk ? `${String(unit.testFiles ?? 0)} test files, owner map ${owner ? percentage(owner.covered, owner.total) : '?'}%` : unitFailureReason })
    if (Array.isArray(unit.modules) && unit.modules.length > 0) {
      const detail = detailsBlock('Coverage by src module', formatModuleCoverageTable(unit.modules))
      if (detail !== null) details.push(detail)
    }
  }
  if (codeHealth?.fallowGate !== undefined) {
    const gate = codeHealth.fallowGate
    const ok = gate.ok !== false
    const gateDegraded = gate.degraded === true
    const reason = gateDegraded
      ? (gate.problems?.join('; ') || 'code-health degraded')
      : ok
        ? `${String(gate.introduced ?? 0)} introduced (${String(gate.exempted ?? 0)} tool-declared warnings), ${String(gate.worsened ?? 0)} worsened`
        : (gate.problems?.join('; ') || 'fallow gate failed')
    if (gateDegraded) degraded = true
    results.push({ check: 'fallow-gate', result: !ok ? 'failed' : gateDegraded ? 'degraded' : 'passed', time: '-', reason })
    parts.push({ ok, degraded: gateDegraded, label: 'fallow gate', reason })
  }
  if (codeHealth?.fallowHealth !== undefined) {
    const health = codeHealth.fallowHealth
    const ok = health.ok !== false
    const healthDegraded = health.degraded === true
    const reason = `${health.decisionLine ?? 'health verdict unavailable'}${health.score !== undefined ? `; health score ${String(health.score)}` : ''}`
    if (healthDegraded) degraded = true
    results.push({ check: 'fallow health', result: !ok ? 'failed' : healthDegraded ? 'degraded' : 'passed', time: '-', reason })
    if (health.report !== undefined && health.report !== '') {
      const detail = detailsBlock('Fallow health report', health.report)
      if (detail !== null) details.push(detail)
    }
    parts.push({ ok, degraded: healthDegraded, label: 'fallow health', reason })
  }
  const failed = results.some((row) => row.result === 'failed')
  const anyDegraded = !failed && (degraded || results.some((row) => row.result === 'degraded'))
  return renderJobSummary({
    title,
    status: failed ? 'failed' : anyDegraded ? 'degraded' : 'passed',
    conclusion: conclusionOf(parts, 'no unit or code-health results recorded'),
    inputs,
    results,
    details,
    artifacts,
  })
}

/**
 * Summary for the `heavy` job.
 *
 * @param {{result: object, ledger?: object|null, commands: object[],
 *   unitCoverage?: object|null, event?: string}} input Heavy result and gate records.
 * @returns {string} Summary Markdown.
 */
export function renderHeavySummary({ result, ledger = null, commands = [], unitCoverage = null, event = 'local' }) {
  const results = []
  const source = unitCoverage ?? result.unitCoverage
  if (source !== null && source !== undefined) {
    const reused = source.source === 'ci-run'
    const reasonParts = [source.reason ?? 'no reuse reason']
    if (source.runId !== null && source.runId !== undefined) reasonParts.push(`run ${String(source.runId)}`)
    results.push({
      check: 'unit-coverage source',
      result: reused ? 'reused' : 'local',
      time: '-',
      reason: reasonParts.join('; '),
    })
  }
  for (const command of commands) {
    const state = command.state ?? (command.exitCode === 0 ? 'passed' : command.exitCode === null ? 'missing' : 'failed')
    const reasonParts = [command.blocking ? 'blocking' : 'observational']
    if (command.reason !== undefined && command.reason !== null && command.reason !== '') reasonParts.push(command.reason)
    else if (command.signal !== null && command.signal !== undefined) reasonParts.push(`signal ${String(command.signal)}; exit ${String(command.exitCode)}`)
    else if (command.exitCode === null || command.exitCode === undefined) reasonParts.push('no exit code')
    else reasonParts.push(`exit ${String(command.exitCode)}`)
    if (command.detail !== undefined && command.detail !== null && command.detail !== '') reasonParts.push(command.detail)
    results.push({
      check: command.name,
      result: state,
      time: formatDuration(command.durationMs),
      reason: reasonParts.join('; '),
    })
  }
  const passed = result.result === 'pass'
  const reasons = Array.isArray(result.reasons) ? result.reasons : []
  results.push({
    check: 'heavy-result',
    result: result.result ?? 'fail',
    time: '-',
    reason: reasons.length > 0 ? reasons.join('; ') : 'no blocking reasons',
  })
  const gaps = result.coverageGaps ?? null
  let gapContent = 'unavailable'
  if (gaps !== null && gaps.available === true) {
    gapContent = `${gaps.text ?? ''}${gaps.truncated === true ? '\n\n(truncated)' : ''}`
  } else if (gaps !== null && gaps.reason !== undefined) {
    gapContent = String(gaps.reason)
  }
  const gapDetail = detailsBlock('Coverage gaps', gapContent)
  const blocking = commands.filter((command) => command.blocking)
  const blockingPassed = blocking.filter((command) => command.exitCode === 0).length
  return renderJobSummary({
    title: 'Run host checks on the heavy runner',
    status: passed ? 'passed' : 'failed',
    conclusion: passed
      ? `heavy result pass (${String(blockingPassed)}/${String(blocking.length)} blocking commands passed)`
      : `heavy result fail: ${reasons.join('; ') || 'blocking command failed'}`,
    inputs: [
      { label: 'event', value: event },
      { label: 'base', value: shortSha(result.base) },
      { label: 'head', value: shortSha(result.head) },
      { label: 'current main', value: shortSha(result.currentMain) },
      { label: 'run', value: ledger?.runId ?? '-' },
    ],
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
