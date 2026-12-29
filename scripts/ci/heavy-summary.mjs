/**
 * Summary for the heavy job and its step/command rows.
 */
import { detailsBlock, formatDuration, renderJobSummary, shortSha } from '../lib/summary-format.mjs'
import { environmentInputs } from '../lib/heavy-environment.mjs'

function heavyUnitSourceRow(source) {
  if (source === null || source === undefined) return null
  const reasonParts = [source.reason ?? 'no reuse reason']
  if (source.runId !== null && source.runId !== undefined) reasonParts.push(`run ${String(source.runId)}`)
  return {
    check: 'test-unit source',
    result: source.source === 'ci-run' ? 'reused' : 'local',
    time: '-',
    reason: reasonParts.join('; '),
  }
}

function heavyCommandState(command) {
  if (command.state !== undefined) return command.state
  if (command.exitCode === 0) return 'passed'
  if (command.exitCode === null || command.exitCode === undefined) return 'missing'
  return 'failed'
}

function heavyCommandFallbackReason(command) {
  if (command.reason !== undefined && command.reason !== null && command.reason !== '') return command.reason
  if (command.signal !== null && command.signal !== undefined) return `signal ${String(command.signal)}; exit ${String(command.exitCode)}`
  if (command.exitCode === null || command.exitCode === undefined) return 'no exit code'
  return `exit ${String(command.exitCode)}`
}

function heavyCommandRow(command) {
  const reasonParts = [command.blocking ? 'blocking' : 'observational', heavyCommandFallbackReason(command)]
  if (command.detail !== undefined && command.detail !== null && command.detail !== '') reasonParts.push(command.detail)
  return {
    check: command.name,
    result: heavyCommandState(command),
    time: formatDuration(command.durationMs),
    reason: reasonParts.join('; '),
  }
}

function heavyResultRow(result) {
  const reasons = Array.isArray(result.reasons) ? result.reasons : []
  return {
    check: 'heavy-result',
    result: result.result ?? 'fail',
    time: '-',
    reason: reasons.length > 0 ? reasons.join('; ') : 'no blocking reasons',
  }
}

function coverageGapContent(gaps) {
  if (gaps === null) return 'unavailable'
  if (gaps.available === true) return `${gaps.text ?? ''}${gaps.truncated === true ? '\n\n(truncated)' : ''}`
  return gaps.reason === undefined ? 'unavailable' : String(gaps.reason)
}

function heavyInputs(result, ledger, event, environment) {
  return [
    { label: 'event', value: event },
    { label: 'base', value: shortSha(result.base) },
    { label: 'head', value: shortSha(result.head) },
    { label: 'current main', value: shortSha(result.currentMain) },
    { label: 'run', value: ledger?.runId ?? '-' },
    ...environmentInputs(environment),
  ]
}

/**
 * Summary for the `heavy` job.
 *
 * @param {{result: object, ledger?: object|null, commands: object[],
 *   unitCoverage?: object|null, event?: string, environment?: object|null}} input Heavy result and gate records.
 * @returns {string} Summary Markdown.
 */
export function renderHeavySummary({
  result,
  ledger = null,
  commands = [],
  unitCoverage = null,
  event = 'local',
  environment = null,
}) {
  const source = unitCoverage ?? result.unitCoverage
  const sourceRow = heavyUnitSourceRow(source)
  const commandRows = commands.map(heavyCommandRow)
  const results = [...(sourceRow === null ? [] : [sourceRow]), ...commandRows, heavyResultRow(result)]
  const reasons = Array.isArray(result.reasons) ? result.reasons : []
  const passed = result.result === 'pass'
  const blocking = commands.filter((command) => command.blocking)
  const blockingPassed = blocking.filter((command) => command.exitCode === 0).length
  const gapDetail = detailsBlock('Coverage gaps', coverageGapContent(result.coverageGaps ?? null))
  return renderJobSummary({
    title: 'Run host checks on the heavy runner',
    status: passed ? 'passed' : 'failed',
    conclusion: passed
      ? `heavy result pass (${String(blockingPassed)}/${String(blocking.length)} blocking commands passed)`
      : `heavy result fail: ${reasons.join('; ') || 'blocking command failed'}`,
    inputs: heavyInputs(result, ledger, event, environment),
    results,
    details: gapDetail === null ? [] : [gapDetail],
    artifacts: ['heavy-result'],
  })
}
