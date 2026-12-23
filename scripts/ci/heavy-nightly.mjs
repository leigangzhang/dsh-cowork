#!/usr/bin/env node
/**
 * Heavy Nightly runner commands.
 *
 * The workflow's inline checkout is the only pre-checkout bootstrap exception;
 * variable/Node checks, npm cache setup, git defaults, issue reporting, and the
 * final failure gate all run through this script so the YAML keeps only script
 * calls.
 *
 * Variables: HEAVY_REPO_PATH (local checkout), DSH_BIN_PATH (dsh binary).
 * Token: github.token for the checkout fetch and issue API.
 */
import { accessSync, constants, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseIssueArgs, reportNightly } from './nightly-issue.mjs'
import { renderHeavyNightlySummary, writeJobSummary } from './job-summary.mjs'
import {
  configureGitDefaults,
  configureNpmCache,
  runCli,
  verifyNodeVersion,
} from './nightly-common.mjs'

/**
 * Require the dsh binary variable and an executable binary.
 *
 * @param {{environment?: NodeJS.ProcessEnv, access?: typeof accessSync}} [input] Environment seam.
 * @returns {void}
 */
export function requireRunnerVariables({ environment = process.env, access = accessSync } = {}) {
  const dshBin = String(environment.DSH_BIN_PATH ?? '').trim()
  if (dshBin === '') throw new Error("repository variable DSH_BIN_PATH is not set (the runner's dsh binary path)")
  try {
    access(dshBin, constants.X_OK)
  } catch {
    throw new Error(`DSH_BIN_PATH is not executable: ${dshBin}`)
  }
}

/**
 * Check the final job state, failing when any key step or the aggregate failed.
 *
 * @param {{jobStatus?: string, heavyOutcome?: string}} input Step outcomes.
 * @returns {void}
 */
export function requireNightlyGreen({ jobStatus = '', heavyOutcome = '' } = {}) {
  if (jobStatus === 'success' && heavyOutcome === 'success') return
  throw new Error('the nightly heavy workflow failed on main; see the heavy-nightly issue and the run log')
}

/**
 * Parse the GitHub `steps` context JSON passed as STEP_OUTCOMES.
 *
 * @param {string|undefined} raw Serialized steps context.
 * @returns {Record<string, object>} Step entries, or an empty object when invalid.
 */
export function parseStepOutcomes(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    console.error('::warning::STEP_OUTCOMES is not valid JSON; the summary lists no step results')
    return {}
  }
}

/** The newest gate ledger with mode `nightly`, or null. */
export function latestNightlyLedger(cwd = process.cwd()) {
  const directory = join(cwd, '.dsh-cowork', 'gates')
  let names
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return null
  }
  for (const name of [...names].reverse()) {
    try {
      const ledger = JSON.parse(readFileSync(join(directory, name), 'utf8'))
      if (ledger !== null && typeof ledger === 'object' && ledger.mode === 'nightly') return ledger
    } catch {
      // A half-written ledger is not evidence; keep looking for the newest valid one.
    }
  }
  return null
}

/**
 * Write the unified Heavy Nightly job summary when Actions configured one.
 *
 * @param {{environment?: NodeJS.ProcessEnv, cwd?: string}} [input] Runtime seams.
 * @returns {boolean} Whether a summary file was written.
 */
export function writeNightlySummary({ environment = process.env, cwd = environment.GITHUB_WORKSPACE ?? process.cwd() } = {}) {
  const document = renderHeavyNightlySummary({
    event: environment.GITHUB_EVENT_NAME ?? 'schedule',
    head: environment.HEAD_SHA ?? environment.GITHUB_SHA ?? null,
    base: 'origin/main',
    runId: environment.RUN_ID ?? environment.GITHUB_RUN_ID ?? null,
    jobStatus: environment.JOB_STATUS ?? 'unknown',
    heavyOutcome: environment.HEAVY_OUTCOME ?? '',
    steps: parseStepOutcomes(environment.STEP_OUTCOMES),
    ledger: latestNightlyLedger(cwd),
  })
  return writeJobSummary(document, { environment })
}

/**
 * Dispatch one heavy-nightly command.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {{environment?: NodeJS.ProcessEnv, cwd?: string, spawn?: typeof import('node:child_process').spawnSync}} [input] Runtime seams.
 * @returns {void}
 */
export function main(argv = process.argv.slice(2), input = {}) {
  const environment = input.environment ?? process.env
  const cwd = input.cwd ?? process.cwd()
  const command = argv[0]
  if (command === 'require-vars') {
    requireRunnerVariables({ environment })
    return
  }
  if (command === 'verify-node') {
    verifyNodeVersion({ cwd })
    return
  }
  if (command === 'configure-npm-cache') {
    configureNpmCache({ cwd, env: environment, spawn: input.spawn })
    return
  }
  if (command === 'configure-git') {
    configureGitDefaults({ cwd, env: environment, spawn: input.spawn })
    return
  }
  if (command === 'report-issue') {
    reportNightly({ options: parseIssueArgs(argv.slice(1)), env: environment })
    return
  }
  if (command === 'fail-if-failed') {
    requireNightlyGreen({ jobStatus: environment.JOB_STATUS, heavyOutcome: environment.HEAVY_OUTCOME })
    return
  }
  if (command === 'write-summary') {
    writeNightlySummary({ environment })
    return
  }
  throw new Error(`unknown command ${String(command)}; expected require-vars, verify-node, configure-npm-cache, configure-git, report-issue, write-summary, or fail-if-failed`)
}

runCli(import.meta.url, () => {
  main()
})
