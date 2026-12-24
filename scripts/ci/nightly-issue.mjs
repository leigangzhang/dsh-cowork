#!/usr/bin/env node
/**
 * Shared nightly issue orchestration for Heavy Nightly and Mutation Nightly.
 *
 * Step parsing lives in `nightly-issue-steps.mjs`, rendering and failure
 * classification in `nightly-issue-render.mjs`, and the GitHub issue lifecycle
 * in `nightly-issue-lifecycle.mjs`. This module parses the command line and
 * applies the red/green decision to the ledger and step outcomes.
 */
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'
import { heavyNightlyStepLabels, workflowIssueStepLabels } from './nightly-issue-steps.mjs'
import { NIGHTLY_WORKFLOWS, issueBody, ledgerDiagnostics, ledgerGates, reportDecision } from './nightly-issue-render.mjs'
import { openIssues, publishIssue, recoverIssue } from './nightly-issue-lifecycle.mjs'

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
