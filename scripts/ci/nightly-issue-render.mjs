/**
 * Nightly issue rendering: gate entries, failure classification, and the
 * unified issue body template.
 */
import { GRAPH } from '../../tools/gates/modes.mjs'
import { failedSteps, heavyNightlyStepLabels, stepResult } from './nightly-issue-steps.mjs'

/** Gate declarations by id for ledger records that omit allowFailure. */
const GRAPH_GATES_BY_ID = new Map(GRAPH.gates.map((gate) => [gate.id, gate]))

/** Per-workflow issue metadata, reproduction commands, and documentation links. */
export const NIGHTLY_WORKFLOWS = Object.freeze({
  'heavy-nightly': Object.freeze({
    label: 'heavy-nightly',
    title: 'heavy-nightly: main is red',
    description: 'Nightly heavy failed on main',
    commands: [
      'npm run gates -- nightly --base origin/main',
      'gh workflow run heavy-nightly.yml --ref main',
    ],
    docs: ['docs/heavy-run.md', 'docs/development.md'],
  }),
  'mutation-nightly': Object.freeze({
    label: 'mutation-nightly',
    title: 'mutation-nightly: main is red',
    description: 'Mutation nightly did not finish green',
    commands: [
      'gh workflow run mutation-nightly.yml --ref main',
      'npm run test:mutation -- --shards 6',
    ],
    docs: ['tests/mutation.md', 'docs/development.md'],
  }),
})


/**
 * Foundational steps whose failure is runner or environment infrastructure,
 * not a product regression. The mapping is explicit per workflow so a new
 * step stays a product failure until someone classifies it.
 */
const INFRASTRUCTURE_STEPS = Object.freeze({
  'heavy-nightly': new Set([
    'checkout', 'runner_vars', 'node_version', 'npm_cache', 'install',
    'chromium', 'visual_baselines', 'git_defaults',
  ]),
  'mutation-nightly': new Set(['bootstrap', 'copy', 'node', 'npm_cache', 'install', 'paths', 'stage', 'deadline', 'snapshot', 'plan']),
})

const OPERATIONAL_GATE_STATUSES = new Set(['failed', 'interrupted', 'skipped'])
const DESIGN_GATE_STATUSES = new Set(['reused', 'skipped-by-design'])

/** Whether a gate entry belongs in the Gates section. */
export function isOperationalGate(gate) {
  return gate !== null && typeof gate === 'object' && OPERATIONAL_GATE_STATUSES.has(gate.status)
}

/** Whether a gate entry belongs in the Reused / skipped by design section. */
function isDesignGate(gate) {
  return gate !== null && typeof gate === 'object' && DESIGN_GATE_STATUSES.has(gate.status)
}

/** Whether a gate entry can fail the run. */
function isBlockingGate(gate) {
  return isOperationalGate(gate) && gate.blocking !== false
}

/** Whether a ledger gate is observational, using its record or the gate graph. */
function gateAllowFailure(gate) {
  if (typeof gate.allowFailure === 'boolean') return gate.allowFailure
  return GRAPH_GATES_BY_ID.get(gate.id)?.allowFailure === true
}

/** Whether the ledger's own verdict says the run passed. */
function ledgerVerdictPassed(ledger) {
  return ledger?.summary?.verdict === 'passed'
}

/**
 * Whether a failed ledger gate is a recognizable gate fault.
 *
 * Recognizable rules: the gate timed out (`skipReason` starts with
 * "timeout after Nms"), the gate process died by signal, the runner could not
 * launch the process (ENOENT/EACCES/spawn), or the process exited 2 (the hub's
 * gate-fault/usage exit semantics). Anything else stays conservative product
 * until the gate contracts expose a reliable failure class.
 *
 * @param {object} gate One ledger gate record.
 * @returns {boolean} True when the failure is a recognized gate fault.
 */
export function ledgerGateFault(gate) {
  if (gate?.state !== 'failed') return false
  const reason = String(gate.skipReason ?? '')
  if (/^timeout after \d+ms$/u.test(reason)) return true
  if (hasSignal(gate.signal) || hasSignal(gate.command?.signal)) return true
  if (/ENOENT|EACCES|\bspawn\b/u.test(reason)) return true
  return gateExitCode(gate) === 2
}

/** Whether a signal field carries a value. */
function hasSignal(value) {
  return value !== null && value !== undefined && String(value).trim() !== ''
}

/** The recorded exit code of a gate record or its command block. */
function gateExitCode(gate) {
  const code = gate.exitCode ?? gate.command?.exitCode
  return typeof code === 'number' ? code : null
}

/** The human-readable reason of a ledger gate record. */
function gateReasonOf(gate) {
  const skipReason = typeof gate.skipReason === 'string' ? gate.skipReason.trim() : ''
  if (skipReason !== '') return skipReason
  const signal = gate.signal ?? gate.command?.signal
  if (hasSignal(signal)) return `signal ${String(signal)}`
  const code = gateExitCode(gate)
  return code === null ? 'no reason recorded' : `exit ${String(code)}`
}

/** Whether a ledger gate record has an id. */
function isGateRecord(gate) {
  return gate !== null && typeof gate === 'object' && typeof gate.id === 'string'
}

/** Map one skipped gate record to its issue status. */
function skippedGateEntry(id, reason, ledgerPassed) {
  if (reason === 'user skip') return { id, status: 'skipped-by-design', reason }
  const status = /fail-fast|signal|interrupted/u.test(reason) ? 'interrupted' : 'skipped'
  return { id, status, reason, blocking: !ledgerPassed }
}

/** Map one ledger gate record to an issue gate entry, or null when it passed. */
function gateEntryOf(gate, ledgerPassed) {
  if (!isGateRecord(gate)) return null
  const { id } = gate
  const state = typeof gate.state === 'string' ? gate.state : 'unknown'
  const reason = gateReasonOf(gate)
  if (state === 'failed') {
    const blocking = !(ledgerPassed || gateAllowFailure(gate))
    return { id, status: 'failed', reason, fault: ledgerGateFault(gate), blocking }
  }
  if (state === 'reused') return { id, status: 'reused', reason }
  if (state === 'skipped') return skippedGateEntry(id, reason, ledgerPassed)
  if (state === 'not-selected') return { id, status: 'skipped-by-design', reason: 'not selected' }
  return null
}

/**
 * Map a gate ledger's non-passing gates into issue entries.
 *
 * A passed ledger verdict or a gate's allowFailure (from the record or the
 * graph) marks the failure non-blocking, so observational failures do not
 * open an issue on their own.
 *
 * @param {object|null} ledger Parsed gate ledger, or null.
 * @returns {Array<{id: string, status: string, reason: string, fault?: boolean, blocking?: boolean}>} Gate entries.
 */
export function ledgerGates(ledger) {
  if (ledger === null || typeof ledger !== 'object' || !Array.isArray(ledger.gates)) return []
  const ledgerPassed = ledgerVerdictPassed(ledger)
  return ledger.gates.map((gate) => gateEntryOf(gate, ledgerPassed)).filter((entry) => entry !== null)
}

/**
 * Judge the run from step outcomes, gate entries, and data diagnostics only.
 * `job.status` is deliberately absent: the reporting step runs before the
 * final failure gate, so it still reads `success` on a failed run.
 *
 * @param {{steps: unknown, labels?: Record<string, string>, ignoredSteps?: string[],
 *   gates?: object[], diagnostics?: string[]}} input Decision inputs.
 * @returns {{red: boolean, failures: Array<{id: string, label: string, outcome: string}>, gates: object[]}} Decision.
 */
export function reportDecision({
  steps,
  labels = heavyNightlyStepLabels(),
  ignoredSteps = [],
  gates = [],
  diagnostics = [],
}) {
  const failures = failedSteps(steps, labels, ignoredSteps)
  const gateList = Array.isArray(gates) ? gates : []
  return {
    red: failures.length > 0 || gateList.some(isBlockingGate) || diagnostics.length > 0,
    failures,
    gates: gateList,
  }
}

/**
 * Classify the failure for the issue header.
 *
 * Order matters: a foundational step failure is infrastructure even when the
 * missing ledger that follows would otherwise look like a gate fault. A
 * recognized gate fault or missing ledger is gate fault; everything else is
 * product.
 *
 * @param {{workflow?: string, failures?: Array<{id: string}>, gates?: object[],
 *   ledgerStatus?: {state: string, reason?: string}|null, extraInfrastructure?: boolean}} input Facts.
 * @returns {'product'|'gate fault'|'infrastructure'} Failure class.
 */
export function classifyFailure({
  workflow = 'heavy-nightly',
  failures = [],
  gates = [],
  ledgerStatus = null,
  extraInfrastructure = false,
}) {
  const foundational = INFRASTRUCTURE_STEPS[workflow] ?? new Set()
  const blocking = Array.isArray(gates) ? gates.filter(isBlockingGate) : []
  if (extraInfrastructure || failures.some((failure) => foundational.has(failure.id)) || blocking.some((gate) => gate.infrastructure === true)) {
    return 'infrastructure'
  }
  if (blocking.some((gate) => gate.fault === true)) return 'gate fault'
  if (ledgerStatus !== null && ledgerStatus.state !== 'ok') return 'gate fault'
  return 'product'
}

/** Diagnostic lines for unavailable ledger data. */
export function ledgerDiagnostics(ledgerStatus) {
  if (ledgerStatus === null || ledgerStatus === undefined || ledgerStatus.state === 'ok') return []
  const reason = String(ledgerStatus.reason ?? '').trim()
  const detail = reason === '' ? '' : `: ${reason}`
  const kind = ledgerStatus.state === 'invalid' ? 'ledger unparseable' : 'ledger missing'
  return [`${kind}${detail}`]
}

/** Escape one Markdown table cell. */
function tableCell(value) {
  return String(value).replaceAll('|', '\\|').replace(/\s+/gu, ' ').trim()
}

/** Render a documentation link, using the repository blob URL when known. */
function docLink(path, repo) {
  if (repo !== '') return `[${path}](https://github.com/${repo}/blob/main/${path})`
  return `\`${path}\``
}

/** The reproduce commands and documentation links for one workflow. */
function reproduceLines(workflow, repo) {
  const meta = NIGHTLY_WORKFLOWS[workflow] ?? NIGHTLY_WORKFLOWS['heavy-nightly']
  return [
    ...meta.commands.map((command) => `- Run: \`${command}\``),
    `- Docs: ${meta.docs.map((path) => docLink(path, repo)).join(', ')}`,
  ]
}

/** All step outcomes as one diagnostic line, or null without steps. */
function stepResultsLine(steps, labels) {
  if (typeof steps !== 'object' || steps === null || Array.isArray(steps)) return null
  const entries = Object.entries(labels).map(([id, label]) => `${label}=${stepResult(steps[id]) || 'not-run'}`)
  return entries.length === 0 ? null : `Step results: ${entries.join('; ')}`
}

/** Render one gate entry line. */
function gateLine(gate) {
  return `- ${gate.id} (${gate.status}): ${gate.reason ?? 'no reason recorded'}`
}

/**
 * Compose the issue body for a red night.
 *
 * @param {{workflow?: string, headSha?: string, runUrl?: string, trigger?: string,
 *   startedAt?: string, failures?: Array<{id?: string, label: string, outcome: string}>,
 *   gates?: object[], diagnostics?: string[], steps?: unknown, labels?: Record<string, string>,
 *   repo?: string, ledgerStatus?: {state: string, reason?: string}|null, duplicateIssues?: number[],
 *   extraInfrastructure?: boolean}} input Issue inputs.
 * @returns {string} Markdown issue body.
 */
export function issueBody({
  workflow = 'heavy-nightly',
  headSha = 'unknown',
  runUrl = 'unknown',
  trigger = 'schedule',
  startedAt = 'unknown',
  failures = [],
  gates = [],
  diagnostics = [],
  steps = null,
  labels = heavyNightlyStepLabels(),
  repo = '',
  ledgerStatus = null,
  duplicateIssues = [],
  extraInfrastructure = false,
}) {
  const operational = gates.filter(isOperationalGate)
  const blocking = operational.filter(isBlockingGate)
  const nonBlocking = operational.filter((gate) => !isBlockingGate(gate))
  const design = gates.filter(isDesignGate)
  const failureClass = classifyFailure({ workflow, failures, gates, ledgerStatus, extraInfrastructure })
  const gateLines = [
    ...blocking.map(gateLine),
    ...diagnostics.map((line) => `- ${line}`),
  ]
  const allSteps = stepResultsLine(steps, labels)
  if (diagnostics.length > 0 && allSteps !== null) gateLines.push(`- ${allSteps}`)
  const duplicateLine = duplicateIssues.length > 0
    ? [`**Duplicate open issues:** ${duplicateIssues.map((number) => `#${String(number)}`).join(', ')}`]
    : []
  const lines = [
    `## ${workflow} failed on main`,
    `**Result:** ❌ failed — ${failures.length} step(s) failed, ${blocking.length} gate(s) failed`,
    `**Failure class:** ${failureClass}`,
    ...duplicateLine,
    '',
    '| Commit | Run | Trigger | Started |',
    '|---|---|---|---|',
    `| ${tableCell(headSha)} | ${tableCell(runUrl)} | ${tableCell(trigger)} | ${tableCell(startedAt)} |`,
    '',
    '### Failed steps',
    ...(failures.length > 0 ? failures.map((failure) => `- ${failure.label} (${failure.outcome})`) : ['None.']),
    '',
    '### Gates',
    ...(gateLines.length > 0 ? gateLines : ['None.']),
    ...(nonBlocking.length > 0
      ? ['', '#### Non-blocking', ...nonBlocking.map((gate) => `${gateLine(gate)} (non-blocking)`)]
      : []),
    '',
    '### Reused / skipped by design',
    ...(design.length > 0 ? design.map(gateLine) : ['None.']),
    '',
    '### Reproduce',
    ...reproduceLines(workflow, repo),
  ]
  return `${lines.join('\n')}\n`
}
