/**
 * Summary for the Heavy Nightly job.
 */
import { renderJobSummary, shortSha } from '../lib/summary-format.mjs'
import { environmentInputs } from '../lib/heavy-environment.mjs'
import { dashed, describeFailures, ledgerGateDetail, stepFailuresOf, stepRowsOf } from '../lib/summary-steps.mjs'

export function heavyNightlyStatus(jobStatus, heavyOutcome, failures) {
  const badOutcome = heavyOutcome !== '' && heavyOutcome !== 'success'
  return jobStatus !== 'success' || badOutcome || failures.length > 0 ? 'failed' : 'passed'
}

export function heavyNightlyReason(failures, jobStatus, heavyOutcome) {
  if (failures.length > 0) return describeFailures(failures)
  return `job status ${jobStatus}${heavyOutcome === '' ? '' : `; aggregate ${heavyOutcome}`}`
}

/**
 * Summary for the Heavy Nightly job.
 *
 * @param {{event?: string, head?: string|null, base?: string, runId?: string|null,
 *   jobStatus?: string, heavyOutcome?: string, steps?: object, labels?: Record<string, string>,
 *   ledger?: object|null, artifacts?: string[], environment?: object|null}} input Nightly job facts.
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
  environment = null,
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
      ...environmentInputs(environment),
    ],
    results: stepRowsOf(steps, labels),
    details: detail === null ? [] : [detail],
    artifacts,
  })
}
