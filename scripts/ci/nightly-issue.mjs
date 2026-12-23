#!/usr/bin/env node
/**
 * Report the Heavy Nightly job result as one labeled issue.
 *
 * The workflow runs this step with `if: always()` and passes the whole `steps`
 * context as JSON plus `job.status`. Every failing key step (checkout, install,
 * aggregate, ...) therefore reaches the issue, not only the aggregate step. A
 * green job comments the recovery and closes the open issue so an open issue
 * still means the current `main` is red.
 *
 * GitHub Actions runs the workflow's fallback shell when checkout failed before
 * this repository script existed; the normal path exercises this script.
 */

import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'

/** The key heavy-nightly steps and their display names in issue reports. */
export const HEAVY_NIGHTLY_STEPS = Object.freeze({
  checkout: 'Checkout main',
  runner_vars: 'Verify nightly runner variables',
  node_version: 'Verify the runner Node version',
  npm_cache: 'Configure npm cache',
  install: 'Install dependencies',
  chromium: 'Install Chromium',
  git_defaults: 'Configure git defaults for temporary test repositories',
  unit_coverage: 'Run unit coverage for the layered merge',
  heavy: 'Run the nightly aggregate',
})

/** Step ids that report the result itself and are never failure entries. */
const REPORTING_STEP_IDS = new Set(['report_issue', 'fail_job'])

/**
 * Parse the issue reporter command line.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{label: string, title: string}} Parsed options.
 */
export function parseIssueArgs(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      label: { type: 'string' },
      title: { type: 'string' },
    },
    strict: true,
  })
  return {
    label: values.label ?? 'heavy-nightly',
    title: values.title ?? 'heavy-nightly: main is red',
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

/**
 * Collect every failed key step from the `steps` context.
 *
 * @param {unknown} steps Parsed `toJSON(steps)` value.
 * @param {Record<string, string>} [labels] Known step id to display name.
 * @returns {Array<{id: string, label: string, outcome: string}>} Failed steps.
 */
export function failedSteps(steps, labels = HEAVY_NIGHTLY_STEPS) {
  if (typeof steps !== 'object' || steps === null || Array.isArray(steps)) return []
  const failures = []
  const seen = new Set()
  for (const [id, label] of Object.entries(labels)) {
    seen.add(id)
    const outcome = stepResult(steps[id])
    if (isFailedResult(outcome)) failures.push({ id, label, outcome })
  }
  for (const [id, step] of Object.entries(steps)) {
    if (seen.has(id) || REPORTING_STEP_IDS.has(id)) continue
    const outcome = stepResult(step)
    if (isFailedResult(outcome)) failures.push({ id, label: id, outcome })
  }
  return failures
}

/**
 * Whether the job is red and which steps explain it.
 *
 * @param {{jobStatus: string, steps: unknown, labels?: Record<string, string>}} input Job inputs.
 * @returns {{red: boolean, failures: Array<{id: string, label: string, outcome: string}>}} Decision.
 */
export function reportDecision({ jobStatus, steps, labels = HEAVY_NIGHTLY_STEPS }) {
  const failures = failedSteps(steps, labels)
  return { red: jobStatus !== 'success' || failures.length > 0, failures }
}

/**
 * Compose the issue body for a red night, naming every failed step.
 *
 * @param {{headSha: string, runUrl: string, jobStatus: string, failures: Array<{label: string, outcome: string}>}} input Issue inputs.
 * @returns {string} Markdown issue body.
 */
export function issueBody({ headSha, runUrl, jobStatus, failures }) {
  const lines = [
    'Nightly `gates nightly` failed on `main`.',
    '',
    `Commit: ${headSha}`,
    `Run: ${runUrl}`,
    `Job status: ${jobStatus}`,
    '',
    'Failed step(s):',
  ]
  if (failures.length === 0) {
    lines.push(`- job (${jobStatus})`)
  } else {
    for (const failure of failures) lines.push(`- ${failure.label} (${failure.outcome})`)
  }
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

/**
 * Apply the issue decision: open/update on red, comment recovery and close on green.
 *
 * @param {{options: {label: string, title: string}, env: Record<string, string | undefined>,
 *   log?: (line: string) => void}} input Run inputs.
 * @returns {string} Outcome (`created`, `updated`, `recovered`, or `clean`).
 */
export function reportNightly({ options, env, log = (line) => console.log(line) }) {
  const headSha = String(env.HEAD_SHA ?? '').trim()
  const runUrl = String(env.RUN_URL ?? '').trim()
  const jobStatus = String(env.JOB_STATUS ?? '').trim() || 'unknown'
  if (headSha === '') throw new Error('HEAD_SHA is required')
  if (runUrl === '') throw new Error('RUN_URL is required')
  let steps = {}
  const rawSteps = String(env.STEP_OUTCOMES ?? '').trim()
  if (rawSteps !== '') {
    try {
      steps = JSON.parse(rawSteps)
    } catch (error) {
      throw new Error(`STEP_OUTCOMES is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const { red, failures } = reportDecision({ jobStatus, steps })
  const existing = openIssue(env, options.label)
  if (!red) {
    if (existing === '') {
      log('no open heavy-nightly issue')
      return 'clean'
    }
    checkedGh([
      'issue', 'comment', existing,
      '--body', `Nightly \`gates nightly\` passed again on \`main\`.\n\nRun: ${runUrl}\nClosing; the next failure opens a new issue so an open issue always means main is red.`,
    ], env)
    checkedGh(['issue', 'close', existing, '--reason', 'completed'], env)
    log(`commented and closed heavy-nightly issue #${existing}`)
    return 'recovered'
  }
  checkedGh(['label', 'create', options.label, '--force', '--description', 'Nightly heavy failed on main'], env)
  const body = issueBody({ headSha, runUrl, jobStatus, failures })
  if (existing !== '') {
    log(`updating heavy-nightly issue #${existing}`)
    checkedGh(['issue', 'comment', existing, '--body', body], env)
    return 'updated'
  }
  log('creating the heavy-nightly issue')
  checkedGh(['issue', 'create', '--title', options.title, '--body', body, '--label', options.label], env)
  return 'created'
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
