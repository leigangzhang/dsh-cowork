/**
 * Run ledgers and result reuse.
 *
 * The ledger is `.dsh-cowork/gates/<runId>.json`; PLAN-V0.4 §4.2 owns its
 * fields. A record run also keeps intermediate recorder inputs under
 * `.dsh-cowork/gates/<runId>/`. This module reads and writes those ledger
 * files and decides reuse from `record-lanes.mjs`; summaries live in
 * `summary.mjs`, finalization in `finalize.mjs`, and it never spawns a gate or
 * acquires a process lock.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { collectGateArtifact } from '../../scripts/review/gate-artifact.mjs'
import { buildArtifactSha256 } from '../../scripts/lib/lane-result.mjs'
import { isObject } from './graph-validation.mjs'
import { commandResultRow } from './host-floor.mjs'
import {
  createReuseContext,
  findReusedGate,
  repositoryFiles,
  reuseKeyOf,
  reuseVersions,
  writeReusedLane,
} from './record-lanes.mjs'

/** Skip reason recorded when a base-required gate has no change range. */
export const BASE_EQUALS_HEAD_SKIP_REASON = 'no change scope (base equals HEAD)'
/** Ledger directory relative to the repository root. */
export const LEDGER_HOME = ['.dsh-cowork', 'gates']

export const nowIso = () => new Date().toISOString()

/** Problems in each gate entry of a prior ledger. */
function gateEntryProblems(gates) {
  const problems = []
  for (const [index, gate] of gates.entries()) {
    const valid = isObject(gate) && typeof gate.id === 'string' && typeof gate.state === 'string'
    if (!valid) problems.push(`gates[${String(index)}] must have string id and state`)
  }
  return problems
}

/** Problems in the optional object and array fields of a prior ledger. */
function ledgerFieldProblems(ledger) {
  const checks = [['identity', isObject, 'an object'], ['summary', isObject, 'an object'], ['duplicates', Array.isArray, 'an array']]
  const problems = []
  for (const [field, valid, expected] of checks) {
    if (ledger[field] !== undefined && !valid(ledger[field])) problems.push(`${field} must be ${expected}`)
  }
  return problems
}

/**
 * Structural problems in one prior ledger, or an empty list.
 *
 * @param {any} ledger Candidate ledger.
 * @returns {string[]} Problems that make the ledger unusable as evidence.
 */
export function ledgerStructureProblems(ledger) {
  if (!isObject(ledger)) return ['ledger must be an object']
  const problems = []
  if (typeof ledger.runId !== 'string' || ledger.runId === '') problems.push('runId must be a non-empty string')
  if (!Array.isArray(ledger.gates)) problems.push('gates must be an array')
  else problems.push(...gateEntryProblems(ledger.gates))
  return [...problems, ...ledgerFieldProblems(ledger)]
}

/**
 * Read every ledger in one directory, skipping files that are not valid JSON
 * or whose structure cannot be used as evidence.
 *
 * A truncated or malformed ledger is not evidence; the run that owns it rewrites
 * it, and a later `report` must not fail because of it.
 *
 * @param {string} ledgerDir Absolute ledger directory.
 * @returns {object[]} Parsed ledgers, oldest file name first.
 */
export function readLedgers(ledgerDir) {
  let names
  try {
    names = readdirSync(ledgerDir).filter((name) => name.endsWith('.json')).sort()
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const ledgers = []
  for (const name of names) {
    try {
      const parsed = JSON.parse(readFileSync(join(ledgerDir, name), 'utf8'))
      if (ledgerStructureProblems(parsed).length === 0) ledgers.push(parsed)
    } catch {
      // A half-written ledger is skipped; the run that owns it rewrites it.
    }
  }
  return ledgers
}

/**
 * The artifact identity shared with `npm run dev:gate-artifact` and `change-scope`:
 * the same HEAD, base, binary diff SHA-256, and porcelain lines.
 *
 * @param {string} cwd Repository root.
 * @param {string} base Verified base ref.
 * @returns {{headSha: string, baseSha: string, diffSha256: string, porcelain: string[]}} Identity.
 */
export function collectIdentity(cwd, base) {
  const artifact = collectGateArtifact(['--base', base], cwd)
  return {
    headSha: artifact.resolved.headSha,
    baseSha: artifact.resolved.baseSha,
    diffSha256: artifact.diff.sha256,
    porcelain: artifact.porcelain,
  }
}

/**
 * Create the ledger id for one run: a sortable UTC stamp plus a short suffix.
 *
 * @param {Date} [now] Clock, for tests.
 * @returns {string} Run id.
 */
export function createRunId(now = new Date()) {
  const stamp = now.toISOString().replaceAll(':', '-').replace('.', '-')
  return `${stamp}-${randomUUID().slice(0, 8)}`
}

/**
 * Build the reuse context, or null when the run does not record reuse keys.
 *
 * Reuse is a record-mode decision: only that aggregate assembles evidence from
 * the lanes it produces, and only it may claim an unchanged channel. `pr` and
 * `heavy` still record the keys of the channels they run, so a later `record`
 * on the same HEAD reuses their passing results. A dirty tree records nothing.
 */
export function buildReuseContext(mode, selection, identity, run, graph, options) {
  const clean = identity.porcelain.length === 0
  const keysRequested = options.reuse ?? (mode === 'record' || mode === 'pr' || mode === 'heavy')
  if (!keysRequested || !clean || !selection.gates.some((gate) => gate.reuse === 'inputs')) return null
  const context = createReuseContext({
    cwd: run.cwd,
    headSha: identity.headSha,
    clean,
    artifactSha256: buildArtifactSha256(run.cwd),
    versions: options.versions ?? reuseVersions({ env: run.env }),
    ledgers: readLedgers(run.ledgerDir),
    graph,
  })
  context.fileList = repositoryFiles(run.cwd)
  return context
}

/** One fresh `pending` record per aggregate gate. */
export function initialRecords(modeGateIds) {
  return new Map(modeGateIds.map((id) => [id, {
    id,
    state: 'pending',
    exitCode: null,
    signal: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    queueMs: null,
    skipReason: null,
    reusedFrom: null,
    command: null,
    reuseKey: null,
    artifactSha256: null,
    attempts: 0,
  }]))
}

/**
 * The reuse key of one gate for this run, cached until the build artifact
 * changes. Null when the run does not reuse results.
 */
export function reuseKeyFor(ctx, gate) {
  if (ctx.reuseContext === null) return null
  const cached = ctx.reuseKeys.get(gate.id)
  if (cached !== undefined) return cached
  const artifactDependent = ctx.reuseContext.artifactDependent.has(gate.id)
  const key = reuseKeyOf({
    gate,
    cwd: ctx.cwd,
    artifactSha256: artifactDependent ? ctx.reuseContext.artifactSha256 : null,
    versions: ctx.reuseContext.versions,
    digestCache: ctx.reuseContext.digestCache,
    files: ctx.reuseContext.fileList,
  })
  ctx.reuseKeys.set(gate.id, key)
  return key
}

/**
 * Reuse one gate's result from an ancestor run, or return false and let the
 * gate run. The copied lane lands in this run's lane directory before the
 * ledger records the decision, so a lane-write failure reruns the gate.
 */
export function tryReuseGate(ctx, gate) {
  if (!ctx.reuseEnabled || ctx.reuseContext === null || gate.reuse !== 'inputs') return false
  const decision = findReusedGate({ gate, context: ctx.reuseContext, key: reuseKeyFor(ctx, gate) })
  if (!decision.reused) return false
  const finishedAt = nowIso()
  const artifactDependent = ctx.reuseContext.artifactDependent.has(gate.id)
  let lane = null
  try {
    lane = writeReusedLane({
      cwd: ctx.cwd,
      runId: ctx.runId,
      gateId: gate.id,
      reusedFrom: decision.reusedFrom,
      key: decision.key,
      lane: decision.lane,
      headSha: ctx.identity.headSha,
      diffSha256: ctx.identity.diffSha256,
    })
  } catch (error) {
    ctx.log(`WARN reuse ${gate.id} failed (${error.message}); rerunning`)
    return false
  }
  const record = ctx.records.get(gate.id)
  Object.assign(record, {
    state: 'reused',
    exitCode: 0,
    startedAt: finishedAt,
    finishedAt,
    durationMs: 0,
    queueMs: 0,
    reusedFrom: decision.reusedFrom,
    command: decision.command,
    reuseKey: decision.key.key,
    artifactSha256: artifactDependent ? ctx.reuseContext.artifactSha256 : null,
  })
  ctx.pending.splice(ctx.pending.indexOf(gate), 1)
  ctx.gateCommands.set(gate.id, { id: gate.id, ...decision.command, reusedFrom: decision.reusedFrom })
  ctx.commandResults.set(gate.id, 0)
  ctx.commandSignals.set(gate.id, null)
  writeCommandResults(ctx)
  ctx.log(`REUSE ${gate.id} (${decision.reusedFrom.runId} at ${decision.reusedFrom.headSha.slice(0, 8)})${lane === null ? '' : ` lane ${lane.gateId}`}`)
  return true
}

function exitCodeOf(result) {
  return Number.isInteger(result.code) ? result.code : 1
}

/** Record one finished gate command and its build-artifact side effects. */
export function recordGateCommand(ctx, entry, record) {
  record.exitCode = entry.result.code
  record.signal = entry.result.signal ?? null
  record.finishedAt = nowIso()
  record.durationMs = Date.now() - entry.startedAtMs
  record.command = {
    command: entry.commandLine,
    exitCode: entry.result.code,
    signal: entry.result.signal ?? null,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
  }
  ctx.gateCommands.set(entry.gate.id, {
    id: entry.gate.id,
    command: entry.commandLine,
    exitCode: entry.result.code,
    signal: entry.result.signal ?? null,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
  })
  recordBuildArtifact(ctx, entry, record)
  if (!entry.interrupted) {
    ctx.commandResults.set(entry.gate.id, exitCodeOf(entry.result))
    ctx.commandSignals.set(entry.gate.id, entry.result.signal ?? null)
    writeCommandResults(ctx)
  }
}

/**
 * After a passing `build` gate, record the new build artifact digest and re-key
 * the build itself with it, since every later lane's reuse key depends on it.
 */
function recordBuildArtifact(ctx, entry, record) {
  if (entry.result.code !== 0 || entry.gate.id !== 'build' || ctx.reuseContext === null) return
  ctx.reuseContext.artifactSha256 = buildArtifactSha256(ctx.cwd)
  ctx.reuseKeys.delete('build')
  record.reuseKey = reuseKeyFor(ctx, entry.gate)?.key ?? null
  record.artifactSha256 = ctx.reuseContext.artifactSha256
}

/** Rewrite `--commands-file` from the completed gates, in aggregate order. */
export function writeCommandResults(ctx) {
  if (ctx.commandsPath === null) return
  mkdirSync(dirname(ctx.commandsPath), { recursive: true })
  const rows = ctx.modeGateIds
    .filter((id) => ctx.commandResults.has(id))
    .map((id) => JSON.stringify(commandResultRow({
      id,
      exitCode: ctx.commandResults.get(id),
      signal: ctx.commandSignals.get(id) ?? null,
      record: ctx.records.get(id),
    })))
  writeFileSync(ctx.commandsPath, rows.length === 0 ? '' : `${rows.join('\n')}\n`)
}
