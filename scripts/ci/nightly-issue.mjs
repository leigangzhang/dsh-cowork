#!/usr/bin/env node
/**
 * Shared nightly issue template and lifecycle for Heavy Nightly and Mutation
 * Nightly.
 *
 * The issue reflects the recorded step outcomes and gate ledger only; it never
 * reads `job.status`, because the reporting step runs before the final failure
 * gate and `job.status` is still `success` there. A red run creates the single
 * open issue for its label or updates the existing one (body + comment with the
 * same template). A green run comments the recovery run and commit and closes
 * the open issue. Missing or unparseable ledger data still produces a body that
 * names what is missing and every step outcome.
 */

import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'

/** The key heavy-nightly steps and their display names in issue reports. */
export const HEAVY_NIGHTLY_STEPS = Object.freeze({
  checkout: 'Checkout main',
  runner_vars: 'Prepare runner variables',
  node_version: 'Prepare Node version',
  npm_cache: 'Prepare npm cache',
  install: 'Install dependencies',
  chromium: 'Install Chromium',
  visual_baselines: 'Prepare visual baselines',
  git_defaults: 'Prepare git defaults',
  heavy: 'Run nightly lane',
})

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

/** Steps that report the result itself and are never failure entries. */
const REPORTING_STEP_IDS = new Set(['report_issue', 'fail_job', 'summary', 'issue', 'fail'])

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

/**
 * Parse the issue reporter command line.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{label: string, title: string, workflow: string}} Parsed options.
 */
export function parseIssueArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      label: { type: 'string' },
      title: { type: 'string' },
      workflow: { type: 'string' },
    },
    strict: true,
  })
  const label = values.label ?? 'heavy-nightly'
  const fallback = NIGHTLY_WORKFLOWS[label] ?? NIGHTLY_WORKFLOWS['heavy-nightly']
  return {
    label,
    title: values.title ?? fallback.title,
    workflow: values.workflow ?? label,
  }
}

/** The effective result of one step from the GitHub steps context. */
function stepResult(step) {
  const outcome = typeof step?.outcome === 'string' ? step.outcome.trim() : ''
  const conclusion = typeof step?.conclusion === 'string' ? step.conclusion.trim() : ''
  if (outcome !== '') return outcome
  return conclusion
}

/** Whether a step result is a failure/cancellation rather than success/skip. */
function isFailedResult(result) {
  return result !== '' && result !== 'success' && result !== 'skipped' && result !== 'null'
}

/** One failed step row, or null when the step succeeded or was skipped. */
function failedStepOf(steps, id, label) {
  const outcome = stepResult(steps[id])
  return isFailedResult(outcome) ? { id, label, outcome } : null
}

/**
 * Collect every failed key step from the `steps` context.
 *
 * @param {unknown} steps Parsed `toJSON(steps)` value.
 * @param {Record<string, string>} [labels] Known step id to display name.
 * @param {string[]} [ignoredSteps] Step ids tolerated by the workflow.
 * @returns {Array<{id: string, label: string, outcome: string}>} Failed steps.
 */
export function failedSteps(steps, labels = HEAVY_NIGHTLY_STEPS, ignoredSteps = []) {
  if (typeof steps !== 'object' || steps === null || Array.isArray(steps)) return []
  const ignored = new Set(ignoredSteps)
  const known = Object.keys(labels)
  const mapped = known
    .filter((id) => !ignored.has(id))
    .map((id) => failedStepOf(steps, id, labels[id]))
    .filter((failure) => failure !== null)
  const extras = Object.keys(steps)
    .filter((id) => !known.includes(id) && !REPORTING_STEP_IDS.has(id) && !ignored.has(id))
    .map((id) => failedStepOf(steps, id, id))
    .filter((failure) => failure !== null)
  return [...mapped, ...extras]
}

/** Whether a gate entry belongs in the Gates section. */
export function isOperationalGate(gate) {
  return gate !== null && typeof gate === 'object' && OPERATIONAL_GATE_STATUSES.has(gate.status)
}

/** Whether a gate entry belongs in the Reused / skipped by design section. */
function isDesignGate(gate) {
  return gate !== null && typeof gate === 'object' && DESIGN_GATE_STATUSES.has(gate.status)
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
function skippedGateEntry(id, reason) {
  if (reason === 'user skip') return { id, status: 'skipped-by-design', reason }
  if (/fail-fast|signal|interrupted/u.test(reason)) return { id, status: 'interrupted', reason }
  return { id, status: 'skipped', reason }
}

/** Map one ledger gate record to an issue gate entry, or null when it passed. */
function gateEntryOf(gate) {
  if (!isGateRecord(gate)) return null
  const { id } = gate
  const state = typeof gate.state === 'string' ? gate.state : 'unknown'
  const reason = gateReasonOf(gate)
  if (state === 'failed') return { id, status: 'failed', reason, fault: ledgerGateFault(gate) }
  if (state === 'reused') return { id, status: 'reused', reason }
  if (state === 'skipped') return skippedGateEntry(id, reason)
  if (state === 'not-selected') return { id, status: 'skipped-by-design', reason: 'not selected' }
  return null
}

/**
 * Map a gate ledger's non-passing gates into issue entries.
 *
 * @param {object|null} ledger Parsed gate ledger, or null.
 * @returns {Array<{id: string, status: string, reason: string, fault?: boolean}>} Gate entries.
 */
export function ledgerGates(ledger) {
  if (ledger === null || typeof ledger !== 'object' || !Array.isArray(ledger.gates)) return []
  return ledger.gates.map(gateEntryOf).filter((entry) => entry !== null)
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
  labels = HEAVY_NIGHTLY_STEPS,
  ignoredSteps = [],
  gates = [],
  diagnostics = [],
}) {
  const failures = failedSteps(steps, labels, ignoredSteps)
  const operational = Array.isArray(gates) ? gates.filter(isOperationalGate) : []
  return {
    red: failures.length > 0 || operational.length > 0 || diagnostics.length > 0,
    failures,
    gates: Array.isArray(gates) ? gates : [],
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
  if (extraInfrastructure || failures.some((failure) => foundational.has(failure.id))) return 'infrastructure'
  if (Array.isArray(gates) && gates.some((gate) => isOperationalGate(gate) && gate.fault === true)) return 'gate fault'
  if (ledgerStatus !== null && ledgerStatus.state !== 'ok') return 'gate fault'
  return 'product'
}

/** Diagnostic lines for unavailable ledger data. */
function ledgerDiagnostics(ledgerStatus) {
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
 *   repo?: string, ledgerStatus?: {state: string, reason?: string}|null}} input Issue inputs.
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
  labels = HEAVY_NIGHTLY_STEPS,
  repo = '',
  ledgerStatus = null,
}) {
  const operational = gates.filter(isOperationalGate)
  const design = gates.filter(isDesignGate)
  const failureClass = classifyFailure({ workflow, failures, gates, ledgerStatus })
  const gateLines = [
    ...operational.map(gateLine),
    ...diagnostics.map((line) => `- ${line}`),
  ]
  const allSteps = stepResultsLine(steps, labels)
  if (diagnostics.length > 0 && allSteps !== null) gateLines.push(`- ${allSteps}`)
  const lines = [
    `## ${workflow} failed on main`,
    `**Result:** ❌ failed — ${failures.length} step(s) failed, ${operational.length} gate(s) failed`,
    `**Failure class:** ${failureClass}`,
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
    '',
    '### Reused / skipped by design',
    ...(design.length > 0 ? design.map(gateLine) : ['None.']),
    '',
    '### Reproduce',
    ...reproduceLines(workflow, repo),
  ]
  return `${lines.join('\n')}\n`
}

/** Run one gh command and fail with its stderr context. */
function checkedGh(args, env) {
  const result = spawnSync('gh', args, { encoding: 'utf8', env })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim()
    throw new Error(`gh ${args[0] ?? ''} failed${detail === '' ? ` (status ${String(result.status)})` : `: ${detail}`}`)
  }
  return String(result.stdout ?? '').trim()
}

/** Find the open issue with the given label, or the empty string. */
function openIssue(env, label) {
  return checkedGh([
    'issue', 'list', '--label', label, '--state', 'open', '--limit', '1',
    '--json', 'number', '--jq', '.[0].number // ""',
  ], env)
}

/** Parse the steps context JSON from the environment. */
function stepOutcomesOf(rawSteps) {
  const text = String(rawSteps ?? '').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`STEP_OUTCOMES is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Read one trimmed environment value with a fallback when empty. */
function envText(value, fallback = '') {
  const text = String(value ?? '').trim()
  return text === '' ? fallback : text
}

/** Read the required run URL from the environment. */
function requiredRunUrl(env) {
  const runUrl = envText(env.RUN_URL)
  if (runUrl === '') throw new Error('RUN_URL is required')
  return runUrl
}

/** Read and validate the issue reporter inputs. */
function issueInputsOf(env) {
  return {
    headSha: envText(env.HEAD_SHA ?? env.GITHUB_SHA, 'unknown'),
    runUrl: requiredRunUrl(env),
    trigger: envText(env.TRIGGER ?? env.GITHUB_EVENT_NAME, 'schedule'),
    startedAt: envText(env.STARTED_AT),
    steps: stepOutcomesOf(env.STEP_OUTCOMES),
    repo: envText(env.GH_REPO ?? env.GITHUB_REPOSITORY),
  }
}

/** Comment the recovery run and commit and close the open issue. */
function recoverIssue({ existing, env, log, workflow, runUrl, headSha }) {
  if (existing === '') {
    log(`no open ${workflow} issue`)
    return 'clean'
  }
  checkedGh([
    'issue', 'comment', existing,
    '--body', `Nightly \`${workflow}\` passed again on \`main\`.\n\nRun: ${runUrl}\nCommit: ${headSha}\nClosing; the next failure opens a new issue so an open issue always means main is red.`,
  ], env)
  checkedGh(['issue', 'close', existing, '--reason', 'completed'], env)
  log(`commented and closed ${workflow} issue #${existing}`)
  return 'recovered'
}

/** Open or update the issue for a red night. */
function publishIssue({ existing, options, workflow, env, log, body }) {
  const description = NIGHTLY_WORKFLOWS[workflow]?.description ?? `${workflow} failed on main`
  checkedGh(['label', 'create', options.label, '--force', '--description', description], env)
  if (existing !== '') {
    log(`updating ${options.label} issue #${existing}`)
    checkedGh(['issue', 'edit', existing, '--body', body], env)
    checkedGh(['issue', 'comment', existing, '--body', body], env)
    return 'updated'
  }
  log(`creating the ${options.label} issue`)
  checkedGh(['issue', 'create', '--title', options.title, '--body', body, '--label', options.label], env)
  return 'created'
}

/**
 * Apply the issue decision: create/update on red, comment recovery and close on green.
 *
 * @param {{options: {label: string, title: string, workflow?: string},
 *   env: Record<string, string | undefined>, ledger?: object|null,
 *   ledgerStatus?: {state: string, reason?: string}|null, gates?: object[]|null,
 *   diagnostics?: string[], workflow?: string, labels?: Record<string, string>,
 *   ignoredSteps?: string[], extraInfrastructure?: boolean, startedAt?: string,
 *   log?: (line: string) => void}} input Run inputs.
 * @returns {string} Outcome (`created`, `updated`, `recovered`, or `clean`).
 */
export function reportNightly({
  options,
  env,
  ledger = null,
  ledgerStatus = null,
  gates = null,
  diagnostics = [],
  workflow = options.workflow ?? options.label,
  labels = HEAVY_NIGHTLY_STEPS,
  ignoredSteps = [],
  extraInfrastructure = false,
  startedAt = '',
  log = (line) => console.log(line),
}) {
  const inputs = issueInputsOf(env)
  const gateEntries = gates === null ? ledgerGates(ledger) : gates
  const allDiagnostics = [...ledgerDiagnostics(ledgerStatus), ...diagnostics]
  const decision = reportDecision({ steps: inputs.steps, labels, ignoredSteps, gates: gateEntries, diagnostics: allDiagnostics })
  const existing = openIssue(env, options.label)
  if (!decision.red) {
    return recoverIssue({ existing, env, log, workflow, runUrl: inputs.runUrl, headSha: inputs.headSha })
  }
  const body = issueBody({
    workflow,
    headSha: inputs.headSha,
    runUrl: inputs.runUrl,
    trigger: inputs.trigger,
    startedAt: inputs.startedAt || startedAt || String(ledger?.summary?.startedAt ?? '') || 'unknown',
    failures: decision.failures,
    gates: decision.gates,
    diagnostics: allDiagnostics,
    steps: inputs.steps,
    labels,
    repo: inputs.repo,
    ledgerStatus,
  })
  return publishIssue({ existing, options, workflow, env, log, body })
}

/**
 * Run the issue reporter command.
 *
 * @param {string[]} [argv] Arguments after the script path.
 * @param {{env?: Record<string, string | undefined>, log?: (line: string) => void}} [io] Runtime seams.
 * @returns {number} Exit code.
 */
export function main(argv = process.argv.slice(2), io = {}) {
  const options = parseIssueArgs(argv)
  reportNightly({ options, env: io.env ?? process.env, log: io.log })
  return 0
}

runScript(import.meta.url, () => {
  main()
}, 'nightly-issue')
