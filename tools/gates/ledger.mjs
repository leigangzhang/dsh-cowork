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
import { linkSync, lstatSync, mkdirSync, mkdtempSync, renameSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { acceptCoverage, readCoverage, laneSnapshot, verifyLaneCoverage, UNIT, BROWSER } from './coverage-bundle.mjs'
import { collectGateArtifact } from '../../scripts/review/gate-artifact.mjs'
import { artifactIdentity, buildDirectory, checkDeadline, outputPath, readBuildReceipt, readRegular, verifyBuildRecord, withBuildLock, writeBuildReceipt } from '../../scripts/lib/build-record.mjs'
import { gitDiffSha256 } from '../../scripts/lib/identity.mjs'
import { laneResultPath, readLaneResults } from '../../scripts/lib/lane-result.mjs'
import { isObject } from './graph-validation.mjs'
import {
  createReuseContext,
  findReusedGate,
  repositoryFiles,
  reuseKeyOf,
  reuseVersions,
  writeReusedLane,
} from './record-lanes.mjs'

/** Skip reason recorded when a base-required gate has no change range. */
export { BASE_EQUALS_HEAD_SKIP_REASON } from '../../scripts/lib/evidence-publication.mjs'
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
      const parsed = JSON.parse(readRegular(join(ledgerDir, name), 64 * 1024 * 1024))
      if (name === parsed.runId + '.json' && ledgerStructureProblems(parsed).length === 0) ledgers.push(parsed)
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
    artifactSha256: null,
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
    buildIdentity: artifactDependent ? ctx.reuseContext.buildIdentity : null,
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
export async function tryReuseGate(ctx, gate) {
  if (!ctx.reuseEnabled || ctx.reuseContext === null || gate.reuse !== 'inputs') return false
  if (ctx.reuseDeadlines.has(gate.id)) return false
  const deadline = gate.timeoutMs == null ? Infinity : performance.now() + gate.timeoutMs
  ctx.reuseDeadlines.set(gate.id, deadline)
  if (!ctx.reuseContext.artifactDependent.has(gate.id)) return applyReuse(ctx, gate)
  return withBuildLock(ctx.cwd, () => {
    if (gate.id === 'build') {
      let build
      try {
        build = verifyBuildRecord(ctx.cwd, 'measurement')
      } catch (error) {
        ctx.log(`REUSE build rejected: ${error.message}`)
        return false
      }
      bindBuild(ctx, gate.id, build)
    } else {
      verifyGateBuild(ctx, gate)
    }
    checkDeadline(deadline, ctx.buildAbort.signal)
    return applyReuse(ctx, gate)
  }, { deadline, signal: ctx.buildAbort.signal })
}

function applyReuse(ctx, gate) {
  if (!ctx.reuseEnabled || ctx.reuseContext === null || gate.reuse !== 'inputs') return false
  const decision = findReusedGate({ gate, context: ctx.reuseContext, key: reuseKeyFor(ctx, gate) })
  if (!decision.reused) return false
  const limits = { deadline: ctx.reuseDeadlines.get(gate.id), signal: ctx.buildAbort.signal }
  checkDeadline(limits.deadline, limits.signal)
  if (gate.id === 'build') writeBuildReceipt(ctx.cwd, ctx.runId, gate.id, ctx.builds.get('build'), limits)
  const candidate = copyReuse(ctx, gate, decision, limits)
  if (candidate === undefined) return false
  checkDeadline(limits.deadline, limits.signal)
  settleReuse(ctx, gate, decision, candidate, limits)
  return true
}

function verifyRestoredCoverage(ctx, decision, candidate, limits, root) {
  const ref = candidate.results.coverageRef
  const actual = laneSnapshot(root, ref)
  if (!actual.content.equals(Buffer.from(JSON.stringify(candidate, null, 2) + '\n'))) throw new Error('target lane changed before reuse')
  const build = ref.gateId === BROWSER ? verifyBuildRecord(ctx.cwd, 'measurement', null, ctx.builds.get('build').record.generation) : null
  const target = verifyLaneCoverage(ctx.cwd, actual.lane, ref, build)
  readCoverage(ctx.cwd, target.manifest.origin, false)
  const source = laneSnapshot(ctx.cwd, decision.coverageRef)
  if (source.digest !== decision.coverageLaneSha256) throw new Error('source lane changed before reuse')
  checkDeadline(limits.deadline, limits.signal)
  return { lane: actual.lane, digest: actual.digest }
}

function sameFile(path, owner) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  return stat && stat.isFile() && stat.dev === owner.dev && stat.ino === owner.ino
}

function publishReusedLane(ctx, decision, lane, staging, limits) {
  const { gateId, runId } = lane
  const staged = laneResultPath(staging, runId, gateId)
  const target = join(buildDirectory(ctx.cwd, ['lanes', runId], true), gateId + '.json')
  const owner = lstatSync(staged, { bigint: true })
  verifyRestoredCoverage(ctx, decision, lane, limits, staging)
  linkSync(staged, target)
  try {
    if (!sameFile(target, owner) || !sameFile(staged, owner)) throw new Error('reused lane ownership changed')
    unlinkSync(staged)
    return verifyRestoredCoverage(ctx, decision, lane, limits, ctx.cwd)
  } catch (error) {
    if (sameFile(target, owner)) unlinkSync(target)
    else if (lstatSync(target, { throwIfNoEntry: false })) throw new Error('unsafe reused lane replacement', { cause: error })
    throw error
  }
}

function copyReuse(ctx, gate, decision, limits) {
  const coverage = gate.id === UNIT || gate.id === BROWSER
  try {
    const staging = coverage ? mkdtempSync(join(buildDirectory(ctx.cwd, ['gates', ctx.runId]), 'reuse-')) : undefined
    const lane = writeReusedLane({
      staging,
      cwd: ctx.cwd,
      runId: ctx.runId,
      gateId: gate.id,
      reusedFrom: decision.reusedFrom,
      key: decision.key,
      lane: decision.lane,
      coverageRef: decision.coverageRef,
      coverageLaneSha256: decision.coverageLaneSha256,
      generation: ctx.builds.get('build')?.record.generation,
      build: ctx.builds.get('build'),
      headSha: ctx.identity.headSha,
      diffSha256: gitDiffSha256(ctx.cwd),
    })
    if (!coverage) return { lane }
    return publishReusedLane(ctx, decision, lane, staging, limits)
  } catch (error) {
    checkDeadline(limits.deadline, limits.signal)
    if (coverage && lstatSync(laneResultPath(ctx.cwd, ctx.runId, gate.id), { throwIfNoEntry: false })) throw error
    ctx.log(`WARN reuse ${gate.id} failed (${error.message}); rerunning`)
    return undefined
  }
}

function settleReuse(ctx, gate, decision, { lane, digest }, limits) {
  const finishedAt = nowIso()
  const artifactDependent = ctx.reuseContext.artifactDependent.has(gate.id)
  const record = ctx.records.get(gate.id)
  Object.assign(record, {
    state: 'reused',
    exitCode: 0,
    startedAt: finishedAt,
    finishedAt,
    durationMs: 0,
    queueMs: 0,
    reusedFrom: decision.reusedFrom,
    coverageRef: lane?.results?.coverageRef,
    coverageLaneSha256: digest,
    command: decision.command,
    reuseKey: decision.key.key,
    artifactSha256: artifactDependent ? ctx.reuseContext.artifactSha256 : null,
    buildIdentity: artifactDependent ? ctx.reuseContext.buildIdentity : null,
  })
  if (gate.id === 'check-transcripts') writeBuildReceipt(ctx.cwd, ctx.runId, gate.id, verifyGateBuild(ctx, gate), limits)
  checkDeadline(limits.deadline, limits.signal)
  ctx.pending.splice(ctx.pending.indexOf(gate), 1)
  ctx.gateCommands.set(gate.id, { id: gate.id, ...decision.command, reusedFrom: decision.reusedFrom })
  ctx.commandResults.set(gate.id, 0)
  ctx.commandSignals.set(gate.id, null)
  writeCommandResults(ctx, limits)
  checkDeadline(limits.deadline, limits.signal)
  ctx.log(`REUSE ${gate.id} (${decision.reusedFrom.runId} at ${decision.reusedFrom.headSha.slice(0, 8)})${lane === null ? '' : ` lane ${lane.gateId}`}`)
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
  if (!entry.interrupted) {
    ctx.commandResults.set(entry.gate.id, exitCodeOf(entry.result))
    ctx.commandSignals.set(entry.gate.id, entry.result.signal ?? null)
    writeCommandResults(ctx)
  }
}

function bindBuild(ctx, gateId, build) {
  ctx.builds.set(gateId, build)
  const record = ctx.records.get(gateId)
  record.artifactSha256 = build.record.artifactSha256
  record.buildIdentity = artifactIdentity(build.record)
  if (gateId !== 'build' || ctx.reuseContext === null) return
  ctx.reuseContext.artifactSha256 = record.artifactSha256
  ctx.reuseContext.buildIdentity = { ...record.buildIdentity, inputsSha256: build.record.inputsSha256 }
  ctx.reuseKeys.clear()
  record.reuseKey = reuseKeyFor(ctx, ctx.graph.gates.find(gate => gate.id === gateId))?.key ?? null
}

export function verifyGateBuild(ctx, gate) {
  const producer = gate.needs.includes('release-build') && gate.hostRole ? 'release-build' : 'build'
  const bound = ctx.builds.get(producer)
  if (!bound) throw new Error(`missing build binding for ${gate.id}`)
  return verifyBuildRecord(ctx.cwd, bound.record.mode, bound.runId, bound.record.generation)
}

function acceptProducer(ctx, gate) {
  const build = readBuildReceipt(ctx.cwd, ctx.runId, gate.id)
  const mode = gate.id === 'release-build' || ctx.mode === 'release' ? 'release' : 'measurement'
  if (build.record.mode !== mode) throw new Error('unexpected build mode')
  bindBuild(ctx, gate.id, build)
}

function acceptConsumer(ctx, gate) {
  const build = verifyGateBuild(ctx, gate)
  const lane = readLaneResults({ cwd: ctx.cwd, runId: ctx.runId }).get(gate.id)
  if (lane && (lane.identity.generation !== build.record.generation || lane.identity.artifactSha256 !== build.record.artifactSha256)) {
    throw new Error(`stale lane identity for ${gate.id}`)
  }
  const record = ctx.records.get(gate.id)
  record.buildIdentity = artifactIdentity(build.record)
  record.artifactSha256 = build.record.artifactSha256
}

export function acceptBuildResult(ctx, gate, deadline) {
  if (gate.id === 'build' || gate.id === 'release-build') acceptProducer(ctx, gate)
  else if (gate.requiresBuild && ctx.builds.size > 0) acceptConsumer(ctx, gate)
  acceptCoverage(ctx, gate.id)
  if (gate.id === 'check-transcripts' || gate.id === 'test-budget') {
    writeBuildReceipt(ctx.cwd, ctx.runId, gate.id, verifyGateBuild(ctx, gate), { deadline, signal: ctx.buildAbort.signal })
  }
  checkDeadline(deadline, ctx.buildAbort.signal)
}

/**
 * One command-result row, keeping reuse state, reason, and provenance when the
 * gate was reused.
 *
 * @param {{id: string, exitCode: number, signal: string|null, record: object|undefined}} input Row inputs.
 * @returns {object} JSON-serializable row.
 */
function commandResultRow({ id, exitCode, signal, record }) {
  const row = { name: id, exitCode, signal }
  if (record?.state !== 'reused') return row
  const reason = typeof record.skipReason === 'string' && record.skipReason !== '' ? record.skipReason : 'reused'
  return {
    ...row,
    state: 'reused',
    reason,
    ...(record.reusedFrom == null ? {} : { reusedFrom: record.reusedFrom }),
  }
}

/** Rewrite `--commands-file` from the completed gates, in aggregate order. */
export function writeCommandResults(ctx, limits = {}) {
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
  const temporary = ctx.commandsPath + '.' + ctx.runId
  if (ctx.mode === 'record') outputPath(ctx.cwd, temporary)
  writeFileSync(temporary, rows.length === 0 ? '' : `${rows.join('\n')}\n`, { flag: 'wx' })
  checkDeadline(limits.deadline, limits.signal)
  renameSync(temporary, ctx.commandsPath)
}
