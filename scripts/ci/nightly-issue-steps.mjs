/**
 * Nightly step-outcome parsing and workflow YAML step-label lookup.
 */
import { workflowStepLabels } from './workflow-steps.mjs'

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


/** The effective result of one step from the GitHub steps context. */
export function stepResult(step) {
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
