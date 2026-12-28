/**
 * Mode-level job-summary assembly and fragment entry point.
 *
 * Every gate declares its summary fragment kind in the gate graph. This module
 * only joins those fragments into one job summary for a mode; the generic
 * Markdown format lives in `summary-format.mjs`, and each workflow's own
 * summary renderer lives beside that workflow's CI script.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJobFragments, renderTable, singleLine, writeJobSummary, writeSummaryFragment } from './summary-format.mjs'
import {
  budgetWarningRows,
  invariantDeltaRows,
  ledgerGateRows,
  renderLedgerSummaryDocument,
  renderUnitFragments,
} from './gate-summary-fragments.mjs'

export {
  MAX_SUMMARY_BYTES,
  formatDuration,
  readJobFragments,
  renderJobSummary,
  shortSha,
  truncateJobSummary,
  writeJobSummary,
  writeSummaryFragment,
} from './summary-format.mjs'

/** Summary title for each aggregate; CI job display names match their mode. */
const MODE_TITLES = Object.freeze({
  static: 'Run static checks',
  unit: 'Run unit tests with coverage',
  heavy: 'Run host checks on the heavy runner',
  quick: 'Quick aggregate',
  pr: 'PR aggregate',
  record: 'Record aggregate',
  nightly: 'Heavy Nightly',
  live: 'Live evaluation',
  release: 'Publish plugin',
})

/** Gate children write fragments. Standalone commands can write directly to a step summary. */
export function reportBudgetWarnings(job, warnings, { environment = process.env, log = console.warn } = {}) {
  const budgetWarnings = warnings.map(singleLine)
  for (const warning of budgetWarnings) log(`WARN ${warning}`)
  if (writeSummaryFragment(`${job}-budget-warnings`, { job, budgetWarnings }, { environment })) return
  if (budgetWarnings.length === 0) return
  const table = renderTable(['Budget warning'], budgetWarnings.map((warning) => [warning]))
  writeJobSummary(table, { environment })
}

/** Whether a mode's gate declarations include a gate with this summary kind. */
function modeHasSummaryKind(graph, mode, kind) {
  if (graph === null || graph === undefined) return true
  const ids = graph.modes?.[mode] ?? graph.gates?.map((gate) => gate.id) ?? []
  return ids.some((id) => graph.gates?.find((gate) => gate.id === id)?.summary === kind)
}

/**
 * Assemble one run's job summary from the fragments its gates provide.
 *
 * @param {{mode: string, ledger: object, graph?: object|null,
 *   fragments?: object[], environment?: Record<string, string|undefined>,
 *   invariantDelta?: object|null, event?: string, title?: string|null}} input Summary inputs.
 * @returns {string} Summary Markdown.
 */
export function renderModeSummary({
  mode,
  ledger,
  graph = null,
  fragments = [],
  environment = {},
  invariantDelta = null,
  event = 'local',
  title = null,
}) {
  if (mode === 'unit' && modeHasSummaryKind(graph, 'unit', 'unit')) {
    return renderUnitFragments(fragments, { environment })
  }
  const results = [...ledgerGateRows(ledger), ...budgetWarningRows(fragments)]
  if (invariantDelta !== null && typeof invariantDelta === 'object' && modeHasSummaryKind(graph, mode, 'invariant-delta')) {
    results.push(...invariantDeltaRows(invariantDelta))
  }
  const resolvedTitle = title ?? MODE_TITLES[mode] ?? `Gates (${String(mode)})`
  return renderLedgerSummaryDocument(ledger, resolvedTitle, event, results)
}

function cliMain() {
  const command = process.argv[2]
  if (command !== 'write-unit') {
    throw new Error('usage: node scripts/lib/job-summary.mjs write-unit (reads DSH_SUMMARY_DIR and GITHUB_STEP_SUMMARY)')
  }
  const fragments = readJobFragments('unit')
  const content = renderUnitFragments(fragments, { environment: process.env })
  if (!writeJobSummary(content, { environment: process.env })) {
    throw new Error('GITHUB_STEP_SUMMARY is not set')
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    cliMain()
  } catch (error) {
    process.stderr.write(`job-summary: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
