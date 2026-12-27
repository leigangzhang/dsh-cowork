#!/usr/bin/env node
/**
 * Heavy Nightly runner commands.
 *
 * The workflow's inline checkout is the only pre-checkout bootstrap exception;
 * variable/Node checks, npm cache setup, git defaults, issue reporting, and the
 * final failure gate all run through this script so the YAML keeps only script
 * calls.
 *
 * Variables: HEAVY_REPO_PATH (repository fallback checkout),
 * DSH_COWORK_LOCAL_REPO_PATH and DSH_COWORK_LOCAL_DSH_BIN_PATH (runner `.env`
 * overrides), DSH_BIN_PATH (repository fallback dsh binary).
 * Token: github.token for the checkout fetch and issue API.
 */
import { accessSync, appendFileSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseIssueArgs, reportNightly } from './nightly-issue.mjs'
import { collectHeavyEnvironment } from '../lib/heavy-environment.mjs'
import { resolveDshBinary } from '../lib/runner-paths.mjs'
import { heavyNightlyStepLabels } from './nightly-issue-steps.mjs'
import { writeJobSummary } from '../lib/job-summary.mjs'
import { renderHeavyNightlySummary } from './heavy-nightly-summary.mjs'
import {
  configureGitDefaults,
  configureNpmCache,
  parseStepOutcomes,
} from './nightly-common.mjs'
import { runCli, verifyNodeVersion } from '../lib/nightly-support.mjs'

/**
 * Resolve the dsh binary and export it to later steps through `GITHUB_ENV`.
 *
 * @param {{environment?: NodeJS.ProcessEnv, access?: typeof accessSync}} [input] Environment seam.
 * @returns {{value: string, variable: string, source: string}} Resolved binary.
 */
export function requireRunnerVariables({ environment = process.env, access = accessSync } = {}) {
  const dsh = resolveDshBinary({ environment, access })
  const githubEnv = String(environment.GITHUB_ENV ?? '').trim()
  if (githubEnv === '') throw new Error('GITHUB_ENV is not set; require-vars must run inside the nightly job')
  appendFileSync(githubEnv, `DSH_BIN_PATH=${dsh.value}\nDSH_BIN_LATEST=${dsh.value}\nDSH_BIN_FLOOR=${dsh.value}\nDSH_BIN=${dsh.value}\n`)
  return dsh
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

/** Read the gate ledger directory path and its JSON file names, or null when absent. */
function gateLedgerNames(cwd) {
  const directory = join(cwd, '.dsh-cowork', 'gates')
  try {
    return { directory, names: readdirSync(directory).filter((name) => name.endsWith('.json')).sort() }
  } catch {
    return { directory, names: null }
  }
}

/** The newest gate ledger with mode `nightly`, or null. */
export function latestNightlyLedger(cwd = process.cwd()) {
  const { directory, names } = gateLedgerNames(cwd)
  if (names === null) return null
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
    labels: heavyNightlyStepLabels(),
    ledger: latestNightlyLedger(cwd),
    environment: collectHeavyEnvironment({ environment, workspace: cwd }),
  })
  return writeJobSummary(document, { environment })
}

/**
 * Read the newest nightly ledger and report whether usable data exists.
 *
 * A missing or unparseable ledger still produces a diagnostic issue, so the
 * reporter needs the reason rather than only a null ledger.
 */
function nightlyLedgerReport(cwd) {
  const { directory, names } = gateLedgerNames(cwd)
  if (names === null) {
    return { ledger: null, ledgerStatus: { state: 'missing', reason: `no gate ledger directory at ${directory}` } }
  }
  let invalid = null
  for (const name of [...names].reverse()) {
    try {
      const ledger = JSON.parse(readFileSync(join(directory, name), 'utf8'))
      if (ledger !== null && typeof ledger === 'object' && ledger.mode === 'nightly') {
        return { ledger, ledgerStatus: { state: 'ok' } }
      }
    } catch {
      invalid ??= name
    }
  }
  if (invalid !== null) {
    return { ledger: null, ledgerStatus: { state: 'invalid', reason: `${join(directory, invalid)} is not valid JSON` } }
  }
  return { ledger: null, ledgerStatus: { state: 'missing', reason: `no nightly ledger under ${directory}` } }
}

/** The nightly ledger data of the Actions workspace, when the step set one. */
function nightlyLedgerForIssue(environment) {
  const workspace = String(environment.GITHUB_WORKSPACE ?? '').trim()
  if (workspace === '') return { ledger: null, ledgerStatus: { state: 'missing', reason: 'GITHUB_WORKSPACE is not set' } }
  return nightlyLedgerReport(workspace)
}

const COMMAND_HANDLERS = Object.freeze({
  'require-vars': ({ environment }) => requireRunnerVariables({ environment }),
  'verify-node': ({ cwd }) => verifyNodeVersion({ cwd }),
  'configure-npm-cache': ({ environment, cwd, spawn }) => configureNpmCache({ cwd, env: environment, spawn }),
  'configure-git': ({ environment, cwd, spawn }) => configureGitDefaults({ cwd, env: environment, spawn }),
  'report-issue': ({ argv, environment }) => {
    const { ledger, ledgerStatus } = nightlyLedgerForIssue(environment)
    return reportNightly({
      options: parseIssueArgs(argv.slice(1)),
      env: environment,
      ledger,
      ledgerStatus,
    })
  },
  'fail-if-failed': ({ environment }) => requireNightlyGreen({ jobStatus: environment.JOB_STATUS, heavyOutcome: environment.HEAVY_OUTCOME }),
  'write-summary': ({ environment }) => writeNightlySummary({ environment }),
})

/**
 * Dispatch one heavy-nightly command.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {{environment?: NodeJS.ProcessEnv, cwd?: string, spawn?: typeof import('node:child_process').spawnSync}} [input] Runtime seams.
 * @returns {void}
 */
export function main(argv = process.argv.slice(2), input = {}) {
  const environment = input.environment ?? process.env
  const handler = COMMAND_HANDLERS[argv[0]]
  if (typeof handler !== 'function') {
    throw new Error(`unknown command ${String(argv[0])}; expected require-vars, verify-node, configure-npm-cache, configure-git, report-issue, write-summary, or fail-if-failed`)
  }
  handler({ argv, environment, cwd: input.cwd ?? process.cwd(), spawn: input.spawn })
}

runCli(import.meta.url, () => {
  main()
})
