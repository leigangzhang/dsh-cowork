/**
 * Ledger finalization and verdict: write the run ledger, compute its summary,
 * and write the job summary through the summary module.
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { buildDirectory, durableWrite } from '../../scripts/lib/build-record.mjs'
import { acceptedCoverage, publishIndex, verifyAccepted, publishHandoff, unitExport, UNIT } from './coverage-bundle.mjs'
import { sha256 } from '../../scripts/lib/identity.mjs'
import { assertRecordLedger, ledgerBytes, publishEvidence } from '../../scripts/lib/evidence-publication.mjs'
import { join } from 'node:path'
import { BASE_EQUALS_HEAD_SKIP_REASON, readLedgers } from './ledger.mjs'
import { writeJobSummaryForRun } from './summary.mjs'

/** Ledger format version; bump on an incompatible field change. */
const FORMAT_VERSION = 1

/** Build the ledger record for the current scheduler context. */
export function buildRunLedger(ctx) {
  const ledgerGates = ctx.modeGateIds.map((id) => {
    const record = ctx.records.get(id)
    const coverageRef = acceptedCoverage(record)
    return {
      id,
      state: record.state,
      exitCode: record.exitCode,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      durationMs: record.durationMs,
      queueMs: record.queueMs,
      skipReason: record.skipReason,
      signal: record.signal ?? null,
      reusedFrom: record.reusedFrom,
      command: record.command,
      reuseKey: record.reuseKey,
      artifactSha256: record.artifactSha256,
      buildIdentity: record.buildIdentity ?? null,
      attempts: record.attempts,
      ...(coverageRef ? { coverageRef, coverageLaneSha256: record.coverageLaneSha256 } : {}),
      ...(id === UNIT && ctx.mode === 'unit' && record.state === 'passed' && coverageRef && ctx.env.GITHUB_RUN_ID
        ? { coverageExport: unitExport(ctx.cwd, coverageRef, ctx.env.GITHUB_RUN_ID) } : {}),
    }
  })
  const summary = summarizeRun(ctx, ledgerGates)
  return {
    formatVersion: FORMAT_VERSION,
    runId: ctx.runId,
    mode: ctx.mode,
    argv: ctx.argv,
    failFast: ctx.failFast,
    identity: ctx.identity,
    ...(typeof ctx.abortReason === 'string' && ctx.abortReason !== '' ? { abortReason: ctx.abortReason } : {}),
    gates: ledgerGates,
    summary,
    duplicates: duplicatesOf(ctx.ledgerDir, ctx.identity, ctx.runId, ledgerGates),
  }
}

/** Build, write, and summarize the run ledger, then return it with the exit code. */
export function writeRunLedger(ctx, ledger = buildRunLedger(ctx)) {
  mkdirSync(ctx.ledgerDir, { recursive: true })
  const ledgerPath = join(ctx.ledgerDir, `${ctx.runId}.json`)
  const content = ledgerBytes(ledger)
  durableWrite(ledgerPath, content)
  if (ctx.coverageIndex && ctx.ledgerDir !== join(ctx.cwd, '.dsh-cowork', 'gates')) {
    const dir = buildDirectory(ctx.cwd, ['gates', ctx.runId])
    durableWrite(join(dir, 'coverage-ledger.json'), content)
  }
  writeJobSummaryForRun(ctx, ledger)
  const signal = typeof ctx.signalReceived === 'string' && ctx.signalReceived !== ''
  const result = {
    ledger,
    ledgerPath,
    exitCode: ledger.summary.verdict === 'passed' && !signal ? 0 : 1,
  }
  return result
}

/** Build and write the run ledger, then return it with the verdict exit code. */
export function finalizeRun(ctx) {
  const result = writeRunLedger(ctx)
  if (result.exitCode === 0 && ['unit', 'run'].includes(ctx.mode)) {
    const refs = result.ledger.gates.filter(row => row.state === 'passed' && row.coverageRef).map(row => row.coverageRef)
    if (ctx.env.DSH_COVERAGE_HANDOFF && ctx.mode === 'unit' && refs.length) {
      const row = result.ledger.gates.find(gate => gate.id === UNIT)
      const proof = { ledgerSha256: sha256(ledgerBytes(result.ledger)), laneSha256: row.coverageLaneSha256 }
      const digest = publishHandoff(ctx.cwd, ctx.env.DSH_COVERAGE_HANDOFF, ctx.env.GITHUB_RUN_ID, refs[0], 'local', proof)
      appendFileSync(ctx.env.GITHUB_ENV, `DSH_COVERAGE_HANDOFF_SHA256=${digest}\n`)
    } else if (refs.length) publishIndex(ctx.cwd, refs, sha256(ledgerBytes(result.ledger)))
  }
  return result
}

export async function finalizeRecord(ctx, verifyEvidence) {
  const ledger = buildRunLedger(ctx)
  if (ledger.summary.verdict !== 'passed' || !ctx.selectedIds.has('evidence-compose')) {
    return writeRunLedger(ctx, ledger)
  }
  if (ctx.selectedIds.size !== ctx.modeGateIds.length || ctx.pending.length || ctx.running.size || ctx.abortError) {
    throw new Error('record needs a complete selection and settled gates')
  }
  assertRecordLedger(ctx.cwd, ledger)
  const staged = verifyEvidence()
  const ledgerPath = join(ctx.ledgerDir, ctx.runId + '.json')
  await publishEvidence({
    cwd: ctx.cwd, ledger, ledgerPath, staged, previous: ctx.evidenceSnapshot,
    signal: ctx.buildAbort.signal, persist: value => writeRunLedger(ctx, value),
    recheck: () => {
      if (ctx.abortError || ctx.abortReason || ctx.signalReceived) throw new Error('record cancelled')
      verifyAccepted(ctx)
      if (!verifyEvidence().bytes.equals(staged.bytes)) throw new Error('staged evidence changed')
    },
    committed: () => { ctx.committed = { ledger, ledgerPath, exitCode: 0 } },
  })
  ctx.log(`RECORDED ${staged.files.target}`)
  return ctx.committed
}

/**
 * Report a persistence failure to stderr with the abort cause and every gate
 * state, so a run whose ledger could not be written still leaves diagnostics.
 *
 * @param {object} ctx Scheduler context.
 * @param {Error} cause Original abort cause.
 * @param {Error} persistError Why the ledger write failed.
 * @returns {void}
 */
export function reportPersistenceFailure(ctx, cause, persistError) {
  const errorLog = ctx.errorLog ?? ((line) => process.stderr.write(`${line}\n`))
  const causeMessage = cause instanceof Error ? cause.message : String(cause)
  const persistMessage = persistError instanceof Error ? persistError.message : String(persistError)
  errorLog(`gates: cannot persist the ledger for run ${ctx.runId}: ${persistMessage}`)
  errorLog(`gates: abort reason: ${causeMessage}`)
  errorLog(`gates: gate states (${ctx.mode}):`)
  for (const id of ctx.modeGateIds) {
    const record = ctx.records?.get(id)
    if (record === undefined) continue
    errorLog(`  ${record.state} ${id}${record.skipReason === null || record.skipReason === undefined ? '' : ` (${record.skipReason})`}`)
  }
}

/**
 * Compute the run verdict and the summary the ledger records: verdict, timing,
 * queue/lock time, critical path, resource busy time, and the per-state ids.
 */
function summarizeRun(ctx, ledgerGates) {
  const byId = new Map(ctx.graph.gates.map((gate) => [gate.id, gate]))
  const verdict = runVerdict(byId, ledgerGates, ctx.abortReason, ctx.signalReceived)
  const finishedMs = Date.now()
  const durations = new Map(ledgerGates.filter((gate) => gate.durationMs !== null).map((gate) => [gate.id, gate.durationMs]))
  const stateIds = ledgerStateIds(ledgerGates)
  return {
    verdict,
    startedAt: ctx.startedAt,
    finishedAt: new Date(finishedMs).toISOString(),
    totalMs: finishedMs - ctx.startedMs,
    queueMs: ctx.lock.queueMs,
    criticalPath: criticalPathOf(ctx.selection.gates, durations),
    resources: resourceBusyMs(ctx.graph, ctx.selection.gates, durations),
    passed: stateIds.passed,
    reused: stateIds.reused,
    failed: stateIds.failed,
    skipped: stateIds.skipped,
    notSelected: stateIds['not-selected'],
  }
}

/** The verdict: failed on a blocking failure or skip, else incomplete or passed. */
function runVerdict(byId, ledgerGates, abortReason = null, signalReceived = null) {
  if (typeof abortReason === 'string' && abortReason !== '') return 'failed'
  if (typeof signalReceived === 'string' && signalReceived !== '') return 'failed'
  const blocking = (gate) => !byId.get(gate.id).allowFailure
  const failedBlocking = ledgerGates.filter((gate) => gate.state === 'failed' && blocking(gate))
  const skippedBlocking = ledgerGates.filter((gate) => gate.state === 'skipped' && blocking(gate)
    && gate.skipReason !== 'user skip' && gate.skipReason !== BASE_EQUALS_HEAD_SKIP_REASON)
  const userSkippedBlocking = ledgerGates.filter((gate) => gate.state === 'skipped' && blocking(gate) && gate.skipReason === 'user skip')
  if (failedBlocking.length + skippedBlocking.length > 0) return 'failed'
  return userSkippedBlocking.length > 0 ? 'incomplete' : 'passed'
}

/** The ledger gate ids grouped by terminal state, in aggregate order. */
function ledgerStateIds(ledgerGates) {
  const ids = { passed: [], reused: [], failed: [], skipped: [], 'not-selected': [] }
  for (const gate of ledgerGates) {
    if (ids[gate.state] !== undefined) ids[gate.state].push(gate.id)
  }
  return ids
}

/**
 * The dependency chain with the largest summed measured duration.
 *
 * @param {object[]} gates Selected gates.
 * @param {Map<string, number>} durations Measured gate durations.
 * @returns {string[]} Gate ids along the critical path, empty when nothing ran.
 */
function criticalPathOf(gates, durations) {
  const byId = new Map(gates.map((gate) => [gate.id, gate]))
  const memo = new Map()
  const best = (id) => {
    if (memo.has(id)) return memo.get(id)
    const upstream = [...byId.get(id).needs, ...byId.get(id).after].filter((ref) => byId.has(ref) && durations.has(ref))
    let tail = { ids: [], ms: 0 }
    for (const ref of upstream) {
      const candidate = best(ref)
      if (candidate.ms > tail.ms) tail = candidate
    }
    const path = { ids: [...tail.ids, id], ms: tail.ms + durations.get(id) }
    memo.set(id, path)
    return path
  }
  let longest = { ids: [], ms: 0 }
  for (const gate of gates) {
    const candidate = best(gate.id)
    if (candidate.ms > longest.ms) longest = candidate
  }
  return longest.ids
}

/**
 * Measured busy time per shared resource.
 *
 * @param {object} graph Gate graph.
 * @param {object[]} gates Selected gates.
 * @param {Map<string, number>} durations Measured gate durations.
 * @returns {Record<string, number>} Milliseconds per resource name.
 */
function resourceBusyMs(graph, gates, durations) {
  const busy = {}
  for (const name of Object.keys(graph.resources)) {
    busy[name] = gates
      .filter((gate) => gate.resource === name && durations.has(gate.id))
      .reduce((total, gate) => total + durations.get(gate.id), 0)
  }
  return busy
}

/**
 * Gates this run passed that an earlier run of the same identity already passed.
 *
 * Reported only; a duplicate is a signal that a run was repeated, not a failure.
 *
 * @param {string} ledgerDir Ledger directory.
 * @param {object} identity Current artifact identity.
 * @param {string} runId Current run id.
 * @param {object[]} gates Current ledger gates.
 * @returns {Array<{id: string, runId: string}>} Previously passing gates.
 */
function duplicatesOf(ledgerDir, identity, runId, gates) {
  const duplicates = []
  const seen = new Set()
  const passingIds = new Set(gates.filter((gate) => gate.state === 'passed').map((gate) => gate.id))
  for (const previous of readLedgers(ledgerDir)) {
    if (previous.runId === runId || !sameIdentity(previous, identity)) continue
    for (const gate of previous.gates ?? []) {
      if (gate.state !== 'passed' || seen.has(gate.id) || !passingIds.has(gate.id)) continue
      seen.add(gate.id)
      duplicates.push({ id: gate.id, runId: previous.runId })
    }
  }
  return duplicates
}

/** Whether a previous ledger has the same artifact identity as the current run. */
function sameIdentity(previous, identity) {
  return previous.identity?.headSha === identity.headSha && previous.identity?.diffSha256 === identity.diffSha256
}
