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
import { GRAPH } from '../../tools/gates/graph.mjs'
import { runScript } from '../cli-entry.mjs'
import { workflowStepLabels } from './workflow-steps.mjs'

/** Gate declarations by id for ledger records that omit allowFailure. */
const GRAPH_GATES_BY_ID = new Map(GRAPH.gates.map((gate) => [gate.id, gate]))

/** Author logins that the nightly token can create issues as. */
const BOT_AUTHOR_LOGINS = ['github-actions[bot]', 'app/github-actions']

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

/** Step id -> display name for the heavy-nightly job, read from its workflow YAML. */
export function heavyNightlyStepLabels(root) {
  const labels = workflowStepLabels({ workflow: 'heavy-nightly.yml', job: 'heavy-nightly', root })
  return Object.fromEntries(Object.entries(labels).filter(([id]) => !REPORTING_STEP_IDS.has(id)))
}

/** Default issue/summary step labels for one nightly workflow, read from YAML. */
export function workflowIssueStepLabels(workflow, root) {
  if (workflow === 'mutation-nightly') return workflowStepLabels({ workflow: 'mutation-nightly.yml', job: 'collect', root })
  return heavyNightlyStepLabels(root)
}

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
export function failedSteps(steps, labels = heavyNightlyStepLabels(), ignoredSteps = []) {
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

/** Parse one gh issue list JSON payload into issue records. */
function parseIssueList(raw) {
  const text = String(raw ?? '').trim()
  let parsed
  try {
    parsed = text === '' ? [] : JSON.parse(text)
  } catch (error) {
    throw new Error(`gh issue list returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed)) throw new Error('gh issue list did not return an array')
  const issues = parsed
    .filter((issue) => issue !== null && typeof issue === 'object' && Number.isInteger(issue.number))
    .map((issue) => ({
      number: issue.number,
      author: issueAuthorLogin(issue),
      createdAt: typeof issue.createdAt === 'string' ? issue.createdAt : '',
    }))
  return issues.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.number - left.number)
}

/** The author login of one issue record. */
function issueAuthorLogin(issue) {
  if (typeof issue.author === 'string') return issue.author
  return typeof issue.author?.login === 'string' ? issue.author.login : ''
}

/** List every open issue with the label, newest first. */
function openIssues(env, label) {
  const raw = checkedGh([
    'issue', 'list', '--label', label, '--state', 'open', '--limit', '1000',
    '--json', 'number,author,createdAt',
  ], env)
  return parseIssueList(raw)
}

/** Author logins the current token may close issues as. */
function tokenLogins(env) {
  const logins = new Set(BOT_AUTHOR_LOGINS)
  if (env.GITHUB_ACTIONS === 'true') return logins
  const login = checkedGh(['api', 'user', '--jq', '.login'], env).trim()
  if (login !== '') logins.add(login)
  return logins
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

/** Comment the recovery run and commit and close the bot-authored issues. */
function recoverIssue({ issues, env, log, workflow, runUrl, headSha }) {
  if (issues.length === 0) {
    log(`no open ${workflow} issue`)
    return 'clean'
  }
  const allowed = tokenLogins(env)
  const body = `Nightly \`${workflow}\` passed again on \`main\`.\n\nRun: ${runUrl}\nCommit: ${headSha}\nClosing; the next failure opens a new issue so an open issue always means main is red.`
  let closed = 0
  for (const issue of issues) {
    if (!allowed.has(issue.author)) {
      log(`::warning::leaving ${workflow} issue #${String(issue.number)} open: author ${issue.author || 'unknown'} is not the nightly bot`)
      continue
    }
    checkedGh(['issue', 'comment', String(issue.number), '--body', body], env)
    checkedGh(['issue', 'close', String(issue.number), '--reason', 'completed'], env)
    log(`commented and closed ${workflow} issue #${String(issue.number)}`)
    closed += 1
  }
  return closed > 0 ? 'recovered' : 'clean'
}

/** Open or update the issue for a red night. */
function publishIssue({ existing, options, workflow, env, log, body }) {
  const description = NIGHTLY_WORKFLOWS[workflow]?.description ?? `${workflow} failed on main`
  checkedGh(['label', 'create', options.label, '--force', '--description', description], env)
  if (existing !== null) {
    log(`updating ${options.label} issue #${String(existing.number)}`)
    checkedGh(['issue', 'edit', String(existing.number), '--title', options.title, '--body', body], env)
    checkedGh(['issue', 'comment', String(existing.number), '--body', body], env)
    return 'updated'
  }
  log(`creating the ${options.label} issue`)
  checkedGh(['issue', 'create', '--title', options.title, '--body', body, '--label', options.label], env)
  return 'created'
}

/** Return a defined value or its fallback. */
function optionOr(value, fallback) {
  return value === undefined || value === null ? fallback : value
}

/** The started timestamp from environment, caller, or ledger. */
function startedAtOf(inputs, startedAt, ledger) {
  return inputs.startedAt || startedAt || String(ledger?.summary?.startedAt ?? '') || 'unknown'
}

/** Log one warning per duplicate open issue, naming the newest target. */
function logDuplicateIssues(log, label, existing, duplicates) {
  for (const duplicate of duplicates) {
    const target = existing === null ? 'none' : String(existing.number)
    log(`::warning::duplicate open ${label} issue #${String(duplicate.number)}; using #${target}`)
  }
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
export function reportNightly(input) {
  const options = input.options
  const env = input.env
  const workflow = optionOr(input.workflow, optionOr(options.workflow, options.label))
  const ledger = optionOr(input.ledger, null)
  const ledgerStatus = optionOr(input.ledgerStatus, null)
  const gates = optionOr(input.gates, null)
  const diagnostics = optionOr(input.diagnostics, [])
  const labels = optionOr(input.labels, workflowIssueStepLabels(workflow))
  const ignoredSteps = optionOr(input.ignoredSteps, [])
  const extraInfrastructure = optionOr(input.extraInfrastructure, false)
  const startedAt = optionOr(input.startedAt, '')
  const log = optionOr(input.log, (line) => console.log(line))
  const inputs = issueInputsOf(env)
  const gateEntries = gates === null ? ledgerGates(ledger) : gates
  const allDiagnostics = [...ledgerDiagnostics(ledgerStatus), ...diagnostics]
  const decision = reportDecision({ steps: inputs.steps, labels, ignoredSteps, gates: gateEntries, diagnostics: allDiagnostics })
  const issues = openIssues(env, options.label)
  const existing = issues[0] ?? null
  const duplicates = issues.slice(1)
  logDuplicateIssues(log, options.label, existing, duplicates)
  if (!decision.red) {
    return recoverIssue({ issues, env, log, workflow, runUrl: inputs.runUrl, headSha: inputs.headSha })
  }
  const body = issueBody({
    workflow,
    headSha: inputs.headSha,
    runUrl: inputs.runUrl,
    trigger: inputs.trigger,
    startedAt: startedAtOf(inputs, startedAt, ledger),
    failures: decision.failures,
    gates: decision.gates,
    diagnostics: allDiagnostics,
    steps: inputs.steps,
    labels,
    repo: inputs.repo,
    ledgerStatus,
    duplicateIssues: duplicates.map((issue) => issue.number),
    extraInfrastructure,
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
