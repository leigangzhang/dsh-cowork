/**
 * Same-version floor host reuse for the gate graph.
 *
 * A floor host gate proves the declared `engines.dsh` minimum. When the runner
 * has only one host version (`floor` equals `latest` by version or realpath) and
 * the matching latest gate has already passed on that version in this run, the
 * floor gate adds no new version evidence. The runner asks this module before
 * starting a floor gate, records the decision as `reused` (never `passed`), and
 * writes a floor lane that copies the latest lane with a `reusedFrom` record so
 * record-mode `hosts[]` carries the reuse annotation.
 *
 * A failed preflight, a failed or missing latest gate, a missing lane, or
 * different host versions all refuse reuse so the floor gate runs under the
 * normal host-matrix rules.
 */
import { readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { compareHostVersions, hostMatrixPreflight } from '../../scripts/lib/dsh-host-session.mjs'
import { laneResultPath, writeLaneResult } from '../../scripts/lib/lane-result.mjs'
import { withBuildLock } from '../../scripts/lib/build-record.mjs'
import { verifyGateBuild } from './ledger.mjs'
import { HOST_FLOOR_COVERING_GATE } from './graph.mjs'

const REUSABLE_STATES = new Set(['passed'])

/** Both binaries resolve to one real file, or their reported versions match. */
function sameHostKind({ floor, latest, cwd }) {
  if (compareHostVersions(floor.parsed ?? floor.version, latest.parsed ?? latest.version) === 0) return 'version'
  const floorReal = realHostPath(floor.binary, cwd)
  const latestReal = realHostPath(latest.binary, cwd)
  if (floorReal !== null && latestReal !== null && floorReal === latestReal) return 'path'
  return null
}

/** The real path of one configured binary, or null when it cannot be resolved. */
function realHostPath(binary, cwd) {
  if (typeof binary !== 'string' || binary.trim() === '') return null
  try {
    return realpathSync(resolve(cwd, binary))
  } catch {
    return null
  }
}

/** The human-readable reason recorded in the ledger and summaries. */
function reuseReason({ kind, floor, latest, latestGateId }) {
  if (kind === 'version') return `floor == latest (dsh ${latest.version}); covered by ${latestGateId}`
  return `floor binary == latest binary (dsh ${floor.version} -> ${latest.version}); covered by ${latestGateId}`
}

/** Read one completed latest-gate lane from the current run, or null. */
function latestLaneOf({ cwd, runId, latestGateId }) {
  try {
    return JSON.parse(readFileSync(laneResultPath(cwd, runId, latestGateId), 'utf8'))
  } catch {
    return null
  }
}

/** Whether the latest gate's ledger record counts as passing. */
function reusableLatestRecord(latestRecord) {
  return latestRecord !== null && REUSABLE_STATES.has(latestRecord.state)
}

/** Resolve the host matrix through the preflight seam, or null on failure. */
function resolvedMatrix(preflight, environment, cwd) {
  try {
    return preflight({ environment, packageRoot: cwd })
  } catch {
    return null
  }
}

/** Read and validate the latest lane from this run against the probed version. */
function latestLaneMatching({ cwd, runId, latestGateId, latestVersion }) {
  const lane = latestLaneOf({ cwd, runId, latestGateId })
  if (lane === null || lane.gateId !== latestGateId || lane.runId !== runId || lane.reusedFrom) return null
  if (lane.host?.role !== 'latest' || lane.host?.version !== latestVersion) return null
  return lane
}

/**
 * Whether a floor gate may reuse its matching latest gate from this run.
 *
 * Returns null when the floor gate must run normally: wrong role, latest gate
 * not passing, preflight failure (so the floor gate owns the existing failure),
 * different versions and binaries, or a missing/mismatched latest lane result.
 *
 * @param {object} input Decision inputs.
 * @param {object} input.gate Floor gate declaration.
 * @param {string} input.latestGateId Gate id that covers this floor gate.
 * @param {object|null} [input.latestRecord] Current-run ledger record of the latest gate.
 * @param {{environment: Record<string, string|undefined>, cwd: string, runId: string, headSha: string}} input.context Run context.
 * @param {typeof hostMatrixPreflight} [input.preflight] Host preflight seam.
 * @returns {{reason: string, reusedFrom: {runId: string, headSha: string, gateId: string}, lane: object, latestVersion: string}|null} Reuse decision.
 */
export function hostFloorReuse({ gate, latestGateId, latestRecord = null, context, preflight = hostMatrixPreflight }) {
  if (gate?.hostRole !== 'floor' || !reusableLatestRecord(latestRecord)) return null
  const { environment = process.env, cwd = process.cwd(), runId, headSha } = context
  const matrix = resolvedMatrix(preflight, environment, cwd)
  if (matrix === null) return null
  const kind = sameHostKind({ floor: matrix.floor, latest: matrix.latest, cwd })
  if (kind === null) return null
  const lane = latestLaneMatching({ cwd, runId, latestGateId, latestVersion: matrix.latest.version })
  if (lane === null || lane.identity.headSha !== headSha) return null
  return {
    reason: reuseReason({ kind, floor: matrix.floor, latest: matrix.latest, latestGateId }),
    reusedFrom: { runId, headSha, gateId: latestGateId },
    lane,
    latestVersion: matrix.latest.version,
  }
}

/**
 * Write the floor gate's lane result by copying the latest lane it covers.
 *
 * The floor lane keeps the measured command and results, changes the host role
 * to `floor` with the same version/binary hash, and carries `reusedFrom` so
 * `evidence:compose` can annotate the floor row in `release.json` `hosts[]`.
 *
 * @param {object} input Lane inputs.
 * @param {string} input.cwd Repository root.
 * @param {string} input.runId Current run id.
 * @param {string} input.gateId Floor gate id.
 * @param {object} input.latestLane Completed latest-gate lane payload.
 * @param {{runId: string, headSha: string, gateId: string}} input.reusedFrom Provenance record.
 * @returns {object} Written floor lane payload.
 */
export function writeHostFloorLane({ cwd, runId, gateId, latestLane, reusedFrom }) {
  if (latestLane?.host === undefined || latestLane.host === null) {
    throw new Error(`${gateId}: the latest lane carries no host block to reuse`)
  }
  return writeLaneResult({
    cwd,
    gateId,
    runId,
    identity: latestLane.identity,
    command: latestLane.command,
    results: latestLane.results,
    inputsSha256: latestLane.inputsSha256 ?? {},
    reusedFrom,
    host: {
      role: 'floor',
      version: latestLane.host.version,
      binarySha256: latestLane.host.binarySha256,
    },
  }).result
}

/**
 * Settle every ready floor gate the runner may reuse, mutating the run context
 * exactly like a reused channel: state `reused`, a reason, the source record,
 * the floor lane, and the command-result row.
 *
 * @param {object} ctx Runner scheduling context.
 * @param {{ready: (gate: object) => boolean, participates: (id: string) => boolean,
 *   now: () => string, flushCommands: (ctx: object) => void}} hooks Runner seams.
 * @returns {void}
 */
export async function reuseHostFloorGates(ctx, { ready, participates, now, flushCommands }) {
  const floors = ctx.pending.filter(gate => gate.hostRole === 'floor')
  if (floors.length === 0 || !floors.every(ready)) return
  if (floors.length !== ctx.selection.gates.filter(gate => gate.hostRole === 'floor').length) return
  const context = { environment: ctx.env, cwd: ctx.cwd, runId: ctx.runId, headSha: ctx.identity.headSha }
  const matrix = resolvedMatrix(hostMatrixPreflight, ctx.env, ctx.cwd)
  if (!matrix) return
  const pairs = floors.map(gate => {
    const latestGateId = HOST_FLOOR_COVERING_GATE[gate.id]
    const latestRecord = participates(latestGateId) ? ctx.records.get(latestGateId) : null
    const decision = hostFloorReuse({ gate, latestGateId, latestRecord, context, preflight: () => matrix })
    return { gate, latestRecord, decision }
  })
  if (pairs.some(pair => !pair.decision)) return
  await withBuildLock(ctx.cwd, () => {
    for (const { gate, decision } of pairs) {
      if (ctx.builds.size === 0) continue
      const build = verifyGateBuild(ctx, gate)
      if (decision.lane.identity.generation !== build.record.generation
          || decision.lane.host.binarySha256 !== matrix.latest.binarySha256) throw new Error('stale latest host result')
    }
    for (const { gate, latestRecord, decision } of pairs) {
      writeHostFloorLane({ cwd: ctx.cwd, runId: ctx.runId, gateId: gate.id, latestLane: decision.lane, reusedFrom: decision.reusedFrom })
      settleHostFloorReuse(ctx, gate, latestRecord, decision, now, flushCommands)
    }
  }, { signal: ctx.buildAbort.signal })
}

/** Apply one floor reuse decision to the ledger, commands, and command file. */
function settleHostFloorReuse(ctx, gate, latestRecord, decision, now, flushCommands) {
  const record = ctx.records.get(gate.id)
  const finishedAt = now()
  const command = commandRecordForReuse(latestRecord, finishedAt)
  Object.assign(record, {
    state: 'reused',
    exitCode: 0,
    startedAt: finishedAt,
    finishedAt,
    durationMs: 0,
    queueMs: 0,
    skipReason: decision.reason,
    reusedFrom: decision.reusedFrom,
    command,
    reuseKey: null,
    artifactSha256: latestRecord?.artifactSha256 ?? null,
    buildIdentity: latestRecord?.buildIdentity ?? null,
  })
  ctx.pending.splice(ctx.pending.indexOf(gate), 1)
  ctx.gateCommands.set(gate.id, { id: gate.id, ...command, reusedFrom: decision.reusedFrom })
  ctx.commandResults.set(gate.id, 0)
  ctx.commandSignals.set(gate.id, null)
  flushCommands(ctx)
  ctx.log(`REUSE ${gate.id} (${decision.reason})`)
}

/** The command record a same-run floor reuse reports from its latest gate. */
function commandRecordForReuse(latestRecord, finishedAt) {
  const command = latestRecord?.command
  if (command !== null && command !== undefined && typeof command.command === 'string') {
    return {
      command: command.command,
      exitCode: 0,
      signal: null,
      startedAt: command.startedAt,
      finishedAt: command.finishedAt,
    }
  }
  return { command: 'reused host gate', exitCode: 0, signal: null, startedAt: finishedAt, finishedAt }
}
