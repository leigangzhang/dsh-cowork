/**
 * Shared step-outcome helpers for GitHub job summaries and nightly reports.
 */
import { detailsBlock, formatDuration, renderTable } from './summary-format.mjs'
import { gateReason } from './gate-summary-fragments.mjs'

const FAILED_STEP_OUTCOMES = new Set(['failure', 'cancelled', 'timed_out'])

export function nonEmptyString(value) {
  return typeof value === 'string' && value !== '' ? value : ''
}

export function stepOutcomeOf(steps, id) {
  const entry = steps?.[id]
  return nonEmptyString(entry?.outcome) || nonEmptyString(entry?.conclusion) || 'unknown'
}

export function stepRowsOf(steps, labels) {
  return Object.entries(labels).map(([id, label]) => {
    const result = stepOutcomeOf(steps, id)
    return { check: label, result, time: '-', reason: result === 'success' ? '-' : result }
  })
}

export function stepFailuresOf(steps, labels, ignored = []) {
  const ignoredIds = new Set(ignored)
  return Object.entries(labels)
    .filter(([id]) => !ignoredIds.has(id))
    .filter(([id]) => FAILED_STEP_OUTCOMES.has(stepOutcomeOf(steps, id)))
    .map(([id, label]) => ({ id, label, outcome: stepOutcomeOf(steps, id) }))
}

export function toleratedFailuresOf(steps, labels, ignored) {
  return stepFailuresOf(steps, labels, []).filter((failure) => ignored.includes(failure.id))
}

export function describeFailures(failures) {
  return failures.map((failure) => `${failure.label} (${failure.outcome})`).join('; ')
}

export function ledgerGateDetail(ledger) {
  if (ledger === null || typeof ledger !== 'object' || !Array.isArray(ledger.gates)) return null
  const rows = ledger.gates.map((gate) => [gate.id, gate.state, formatDuration(gate.durationMs), gateReason(gate)])
  return detailsBlock(`Gates (${String(ledger.gates.length)})`, renderTable(['gate', 'result', 'time', 'reason'], rows))
}

export function dashed(value) {
  return value ?? '-'
}
