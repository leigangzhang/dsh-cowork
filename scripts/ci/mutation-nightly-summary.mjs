/**
 * Summaries for the Mutation Nightly plan, shard, and collect jobs.
 */
import { detailsBlock, formatDuration, renderJobSummary, renderTable, shortSha } from '../lib/summary-format.mjs'
import { dashed, describeFailures, stepFailuresOf, stepRowsOf, toleratedFailuresOf } from '../lib/summary-steps.mjs'

function planDetails(shardPlan, runsOn) {
  const details = []
  if (shardPlan !== null && typeof shardPlan === 'object' && Array.isArray(shardPlan.shards)) {
    const rows = shardPlan.shards.map((shard) => [
      `shard ${String(shard.index + 1)}/${String(shardPlan.shards.length)}`,
      Array.isArray(shard.files) ? shard.files.length : 0,
      Array.isArray(shard.mutants) ? shard.mutants.length : 0,
      formatDuration(shard.estimatedDurationMs),
    ])
    details.push(detailsBlock(
      `Shard plan (${String(shardPlan.shards.length)} shards)`,
      renderTable(['shard', 'files', 'mutants', 'estimate'], rows),
    ))
  }
  if (typeof runsOn === 'string' && runsOn !== '') {
    details.push(detailsBlock('Shard placement', `runs-on: \`${runsOn}\``))
  }
  return details.filter((detail) => detail !== null)
}

function planStatusOf(failures, degradedSteps, jobStatus) {
  if (failures.length > 0 || jobStatus !== 'success') return 'failed'
  return degradedSteps.length > 0 ? 'degraded' : 'passed'
}

function planDegradedReason(degradedSteps) {
  return degradedSteps.map((step) => `${step.label} ${step.outcome}`).join('; ')
}

function planConclusionOf(status, failures, degradedSteps, jobStatus, head) {
  if (status === 'failed') return describeFailures(failures) || `job status ${jobStatus}`
  if (status === 'degraded') return `peer not ready for shards (${planDegradedReason(degradedSteps)})`
  return `plan built and delivered for ${shortSha(head)}`
}

function planInputsOf({ event, head, runId, shards, deadline, peerHost, localRepo }) {
  return [
    { label: 'event', value: event },
    { label: 'head', value: shortSha(head) },
    { label: 'run', value: dashed(runId) },
    { label: 'shards', value: dashed(shards) },
    { label: 'deadline', value: dashed(deadline) },
    { label: 'peer', value: dashed(peerHost) },
    { label: 'local checkout', value: dashed(localRepo) },
  ]
}

/**
 * Summary for the mutation plan job.
 *
 * @param {{event?: string, head?: string|null, runId?: string|null, deadline?: string|null,
 *   peerHost?: string|null, localRepo?: string|null, shards?: string|null,
 *   steps?: object, labels?: Record<string, string>, tolerated?: string[],
 *   runsOn?: string|null, shardPlan?: object|null, jobStatus?: string, artifacts?: string[]}} input Plan job facts.
 * @returns {string} Summary Markdown.
 */
export function renderMutationPlanSummary({
  event = 'schedule',
  head = null,
  runId = null,
  deadline = null,
  peerHost = null,
  localRepo = null,
  shards = null,
  steps = {},
  labels = {},
  tolerated = [],
  runsOn = null,
  shardPlan = null,
  jobStatus = 'success',
  artifacts = [],
}) {
  const failures = stepFailuresOf(steps, labels, tolerated)
  const degradedSteps = toleratedFailuresOf(steps, labels, tolerated)
  const status = planStatusOf(failures, degradedSteps, jobStatus)
  return renderJobSummary({
    title: 'Plan the mutation shards',
    status,
    conclusion: planConclusionOf(status, failures, degradedSteps, jobStatus, head),
    inputs: planInputsOf({ event, head, runId, shards, deadline, peerHost, localRepo }),
    results: stepRowsOf(steps, labels),
    details: planDetails(shardPlan, runsOn),
    artifacts,
  })
}

function ledgerStateOf(meta) {
  if (meta === null || typeof meta !== 'object') return { result: 'missing', reason: 'the shard wrote no metadata' }
  const code = Number(meta.exitCode)
  if (code === 0) return { result: 'complete', reason: `exit 0 on ${String(meta.runner ?? 'unknown')}` }
  if (code === 3) return { result: 'partial', reason: `partial ledger at deadline on ${String(meta.runner ?? 'unknown')}` }
  const reason = typeof meta.reason === 'string' && meta.reason !== '' ? meta.reason : `exit ${String(meta.exitCode)}`
  return { result: 'failed', reason }
}

function shardStatusOf(steps, labels, meta) {
  const failures = stepFailuresOf(steps, labels)
  const ledger = ledgerStateOf(meta)
  if (failures.length > 0 && meta === null) return { status: 'failed', reason: describeFailures(failures), ledger }
  if (ledger.result === 'failed') return { status: 'failed', reason: ledger.reason, ledger }
  if (ledger.result === 'partial' || (ledger.result === 'complete' && failures.length > 0)) {
    return { status: 'degraded', reason: failures.length > 0 ? describeFailures(failures) : ledger.reason, ledger }
  }
  return { status: 'passed', reason: ledger.reason, ledger }
}

function shardLogDetail(logTail) {
  if (typeof logTail !== 'string' || logTail.trim() === '') return null
  return detailsBlock('Shard log tail', `\`\`\`\n${logTail.trimEnd()}\n\`\`\``)
}

/**
 * Summary for one mutation shard matrix job.
 *
 * @param {{shard: string|number, shards: string|number, head?: string|null, deadline?: string|null,
 *   runner?: string|null, planDelivery?: string|null, steps?: object,
 *   labels?: Record<string, string>, meta?: object|null, logTail?: string, artifacts?: string[]}} input Shard facts.
 * @returns {string} Summary Markdown.
 */
export function renderMutationShardSummary({
  shard,
  shards,
  head = null,
  deadline = null,
  runner = null,
  planDelivery = null,
  steps = {},
  labels = {},
  meta = null,
  logTail = '',
  artifacts = [],
}) {
  const verdict = shardStatusOf(steps, labels, meta)
  const rows = stepRowsOf(steps, labels)
  rows.push({
    check: 'shard ledger',
    result: verdict.ledger.result,
    time: '-',
    reason: verdict.ledger.reason,
  })
  const detail = shardLogDetail(logTail)
  return renderJobSummary({
    title: `Run mutation shard ${String(shard)} of ${String(shards)}`,
    status: verdict.status,
    conclusion: verdict.reason,
    inputs: [
      { label: 'shard', value: `${String(shard)}/${String(shards)}` },
      { label: 'head', value: shortSha(head) },
      { label: 'deadline', value: dashed(deadline) },
      { label: 'runner', value: dashed(runner) },
      { label: 'plan delivery', value: dashed(planDelivery) },
    ],
    results: rows,
    details: detail === null ? [] : [detail],
    artifacts,
  })
}

function shardStatusRow(status, total) {
  const minutes = status.minutes === null || status.minutes === undefined ? '-' : `${String(status.minutes)}m`
  return {
    check: `shard ${String(status.shard)}/${String(total)}`,
    result: status.ledger,
    time: minutes,
    reason: status.failure ?? `${String(status.runner ?? 'unknown')} exit ${String(status.exitCode ?? '?')}`,
  }
}

function collectRow(check, result, reason) {
  return { check, result: result ?? 'unknown', time: '-', reason }
}

function collectMergeRow(mergeExit) {
  return collectRow('merge', mergeExit === '0' ? 'passed' : 'failed', `exit ${mergeExit || 'none'}`)
}

function collectOutcomeRow(check, outcome, describe) {
  const result = outcome ?? 'unknown'
  return collectRow(check, result, result === 'success' ? '-' : describe(result))
}

function collectDriftRow(outcome, count) {
  const reason = count === null || count === undefined ? 'no drift report' : `drift ${String(count)}`
  return collectRow('cache check', outcome ?? 'unknown', reason)
}

function collectResultRows({ statuses, shards, planResult, planPeer, shardResult, syncOutcome, mergeExit, floorsOutcome, driftOutcome, driftCount, publishOutcome }) {
  return [
    collectRow('plan job', planResult, `peer plan delivery: ${planPeer ?? 'unknown'}`),
    collectRow('shard jobs', shardResult, '-'),
    ...statuses.map((status) => shardStatusRow(status, shards)),
    collectMergeRow(mergeExit),
    collectOutcomeRow('floors', floorsOutcome, (result) => `outcome ${result}`),
    collectDriftRow(driftOutcome, driftCount),
    collectRow('baseline publish', publishOutcome, '-'),
    collectOutcomeRow('peer cache sync', syncOutcome, (result) => `outcome ${result}`),
  ]
}

function collectDetails({ shardMarkdown, logs = {}, runDropFiles = [] }) {
  const details = []
  if (typeof shardMarkdown === 'string' && shardMarkdown.trim() !== '') {
    details.push(detailsBlock('Shard status', shardMarkdown.trimEnd()))
  }
  for (const name of ['merge', 'floors', 'drift']) {
    const text = logs[name]
    if (typeof text !== 'string' || text.trim() === '') continue
    details.push(detailsBlock(`${name} log`, `\`\`\`\n${text.trimEnd()}\n\`\`\``))
  }
  if (Array.isArray(runDropFiles) && runDropFiles.length > 0) {
    details.push(detailsBlock(`Run drop files (${String(runDropFiles.length)})`, runDropFiles.map((name) => `- \`${name}\``).join('\n')))
  }
  return details.filter((detail) => detail !== null)
}

function collectDegradedReasons(syncOutcome, planPeer) {
  const reasons = []
  if (syncOutcome !== 'success') reasons.push(`peer cache sync: ${syncOutcome}`)
  if (planPeer !== 'success') reasons.push(`peer plan delivery: ${planPeer}`)
  return reasons
}

function collectStatusOf(failures, degraded) {
  if (failures.length > 0) return 'failed'
  return degraded.length > 0 ? 'degraded' : 'passed'
}

function collectConclusionOf(failures, degraded) {
  if (failures.length > 0) {
    const shown = failures.slice(0, 3).join('; ')
    const more = failures.length > 3 ? `; +${String(failures.length - 3)} more` : ''
    return `${String(failures.length)} failure(s): ${shown}${more}`
  }
  if (degraded.length > 0) return `night is green with a degraded peer (${degraded.join('; ')})`
  return 'every shard completed, the merged ledger meets the floors, and the cache check found no drift'
}

function collectInputsOf({ event, head, runUrl, peer, shards, planPeer }) {
  return [
    { label: 'event', value: event },
    { label: 'head', value: shortSha(head) },
    { label: 'run', value: dashed(runUrl) },
    { label: 'peer', value: dashed(peer) },
    { label: 'shards', value: String(shards) },
    { label: 'plan peer delivery', value: planPeer },
  ]
}

/**
 * Summary for the mutation collect job.
 *
 * @param {{event?: string, head?: string|null, runUrl?: string|null, peer?: string|null,
 *   shards?: string, planResult?: string, planPeer?: string, shardResult?: string,
 *   syncOutcome?: string, mergeExit?: string, floorsOutcome?: string, driftOutcome?: string,
 *   driftCount?: number|null, publishOutcome?: string, statuses?: object[], failures?: string[],
 *   shardMarkdown?: string, logs?: Record<string, string>, runDropFiles?: string[],
 *   artifacts?: string[]}} input Collect job facts.
 * @returns {string} Summary Markdown.
 */
export function renderMutationCollectSummary({
  event = 'schedule',
  head = null,
  runUrl = null,
  peer = null,
  shards = '6',
  planResult = 'unknown',
  planPeer = 'unknown',
  shardResult = 'unknown',
  syncOutcome = 'unknown',
  mergeExit = '',
  floorsOutcome = 'unknown',
  driftOutcome = 'unknown',
  driftCount = null,
  publishOutcome = 'unknown',
  statuses = [],
  failures = [],
  shardMarkdown = '',
  logs = {},
  runDropFiles = [],
  artifacts = [],
}) {
  const degraded = collectDegradedReasons(syncOutcome, planPeer)
  return renderJobSummary({
    title: 'Collect and publish the mutation results',
    status: collectStatusOf(failures, degraded),
    conclusion: collectConclusionOf(failures, degraded),
    inputs: collectInputsOf({ event, head, runUrl, peer, shards, planPeer }),
    results: collectResultRows({
      statuses, shards, planResult, planPeer, shardResult, syncOutcome,
      mergeExit, floorsOutcome, driftOutcome, driftCount, publishOutcome,
    }),
    details: collectDetails({ shardMarkdown, logs, runDropFiles }),
    artifacts,
  })
}
