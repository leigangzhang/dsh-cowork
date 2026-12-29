#!/usr/bin/env node
/**
 * Derive the record-mode lanes that the gate scripts do not write themselves.
 *
 * `npm run gates -- record` runs each channel once; three lanes the release
 * evidence requires have no lane-writing script of their own:
 *
 * - `build`: composed from the measurement `build` gate and the `release-build`
 *   gate command records. The scheduler prepares its `evidence-compose` gate in-process
 *   with its completed gate records, so this module reads the two builds instead
 *   of re-running one.
 * - `unit`: derived from the `test-unit` lane's measured `results.testFiles`
 *   map, so no cited test runs twice. The command rows name the `node --test`
 *   entry point each file was measured through, carrying the coverage gate's
 *   window; the lane also records the coverage command as `results.derivedFrom`.
 * - `test-budget`: built from the `test-budget` gate's `--json` report, because
 *   `budget.mjs` writes a report but no lane.
 *
 * Derived lanes bind the verified measurement receipt for this run. The unit
 * source supplies test statuses and its Git identity, without a build digest.
 * The isolated release build leaves the measurement artifact available.
 *
 * The CLI derives lanes from DSH_GATE_COMMANDS for a completed run.
 *
 * This module also owns the record aggregate's channel-result reuse (PLAN-V0.4
 * §7 E6): the reuse key (gate id + input content hashes + build artifact hash +
 * DSH/Node/model versions), the ancestry and freshness checks a prior ledger
 * must pass, and the lane copy a reused channel contributes to the current run.
 * A reused coverage lane also re-points its `coverage/` sidecar at the current
 * HEAD so the merge-only `coverage-layered` gate merges instead of rerunning both lanes.
 * `tools/gates/scheduler.mjs` owns when the decision is attempted; the data rules
 * live here so the guard tests can exercise them without a scheduler.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { patternMatches } from '../doc-gate-engine.mjs'
import { gitListedFiles } from '../../scripts/lib/file-walk.mjs'
import { isEvidenceOnlyPath } from '../invariant-evidence.mjs'
import { runScript } from '../../scripts/cli-entry.mjs'
import { dshVersion, REQUIRED_LANES, requiredLanes } from '../../scripts/evidence/evidence-compose.mjs'
import { sha256 } from '../../scripts/lib/identity.mjs'
import { assertBrowserBuild, atomicJson, readBuildReceipt, sameArtifact } from '../../scripts/lib/build-record.mjs'
import { hashInputs, laneIdentity, laneResultProblems, readLaneResults, reusedFromProblems, writeLaneResult } from '../../scripts/lib/lane-result.mjs'

/** Lanes this module writes; every other required lane has its own writer. */
export const DERIVED_LANES = Object.freeze(['build', 'unit', 'budget'])

/**
 * Lane id to the record-mode gate whose script writes that lane. `check-transcripts`
 * is conditional: it appears only when the catalog cites a transcript check.
 */
export const LANE_GATES = Object.freeze({
  'test-e2e': 'test-e2e',
  'test-e2e-floor': 'test-e2e-floor',
  'test-host-smoke': 'test-host-smoke',
  'test-host-smoke-floor': 'test-host-smoke-floor',
  'test-browser': 'test-browser',
  'test-e2e-live': 'test-e2e-live',
  'test-negative-controls': 'test-negative-controls',
  'test-reproductions': 'test-reproductions',
  'check-transcripts': 'check-transcripts',
})

/**
 * The `--json` destination the budget gate writes and this module reads.
 *
 * @param {string} runId Run id.
 * @returns {string} Repo-relative POSIX path.
 */
export function budgetReportPath(runId) {
  return join('.dsh-cowork', 'gates', runId, 'budget.raw.json')
}

/**
 * Read and validate the scheduler's completed-gate command records.
 *
 * @param {string|undefined} raw Serialized `DSH_GATE_COMMANDS`.
 * @returns {Map<string, object>} Command records by gate id.
 * @throws {Error} When the payload is absent or a record is incomplete.
 */
export function parseGateCommands(raw) {
  const parsed = parseCommandsPayload(raw)
  if (!Array.isArray(parsed)) throw new Error('record lanes: DSH_GATE_COMMANDS must be a JSON array')
  const commands = new Map()
  for (const entry of parsed) commands.set(validCommandRecord(entry).id, entry)
  return commands
}

/**
 * Parse the `DSH_GATE_COMMANDS` JSON payload.
 *
 * @param {string|undefined} raw Serialized payload.
 * @returns {any} Parsed JSON.
 * @throws {Error} When the payload is absent or not JSON.
 */
function parseCommandsPayload(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new Error('record lanes: DSH_GATE_COMMANDS is missing; run the graph through npm run gates -- record')
  }
  try {
    return JSON.parse(raw)
  } catch (error) {
    throw new Error(`record lanes: DSH_GATE_COMMANDS is not valid JSON: ${error.message}`)
  }
}

/**
 * Validate one command record and return it.
 *
 * @param {any} entry Candidate record.
 * @returns {object} The validated record.
 * @throws {Error} When the entry has no gate id, is incomplete, or names an invalid origin.
 */
function validCommandRecord(entry) {
  if (entry === null || typeof entry !== 'object' || typeof entry.id !== 'string' || entry.id === '') {
    throw new Error('record lanes: every DSH_GATE_COMMANDS entry needs a gate id')
  }
  if (!hasCompleteCommandFields(entry)) {
    throw new Error(`record lanes: gate "${entry.id}" has an incomplete command record`)
  }
  assertReusedFrom(entry)
  return entry
}

/**
 * Whether a record carries the fields the lane derivations read.
 *
 * @param {object} entry Candidate record.
 * @returns {boolean} True when the command, exit code, and both timestamps are present.
 */
function hasCompleteCommandFields(entry) {
  return typeof entry.command === 'string' && entry.command.trim() !== ''
    && Number.isInteger(entry.exitCode)
    && typeof entry.startedAt === 'string' && typeof entry.finishedAt === 'string'
}

/**
 * Validate an optional reuse provenance.
 *
 * @param {object} entry Candidate record.
 * @returns {void}
 * @throws {Error} When the provenance names an invalid origin.
 */
function assertReusedFrom(entry) {
  if (entry.reusedFrom === undefined) return
  const problems = reusedFromProblems(entry.reusedFrom)
  if (problems.length > 0) throw new Error(`record lanes: gate "${entry.id}": ${problems.join('; ')}`)
}

/**
 * One passing gate's command record, in the lane-result shape.
 *
 * @param {Map<string, object>} commands Command records by gate id.
 * @param {string} gateId Gate id.
 * @returns {{command: string, exitCode: number, startedAt: string, finishedAt: string}} Command record.
 * @throws {Error} When the gate is missing or did not pass.
 */
function passingCommand(commands, gateId) {
  const entry = commands.get(gateId)
  if (entry === undefined) throw new Error(`record lanes: gate "${gateId}" has no command record in DSH_GATE_COMMANDS`)
  if (entry.exitCode !== 0) throw new Error(`record lanes: gate "${gateId}" exited ${String(entry.exitCode)}; lanes are only derived from passing gates`)
  return {
    command: entry.command,
    exitCode: entry.exitCode,
    startedAt: entry.startedAt,
    finishedAt: entry.finishedAt,
    ...(entry.reusedFrom === undefined ? {} : { reusedFrom: entry.reusedFrom }),
  }
}

export function measurementIdentity(cwd, runId) {
  return laneIdentity(cwd, readBuildReceipt(cwd, runId, 'build').record)
}

/**
 * Read one JSON file, naming the path and purpose in the error.
 *
 * @param {string} path Absolute path.
 * @param {string} label What the file is.
 * @returns {any} Parsed JSON.
 * @throws {Error} When the file is absent or not JSON.
 */
function readJsonFile(path, label) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`record lanes: cannot read the ${label} ${path}: ${error.message}`)
  }
}

/**
 * The lanes this repository's catalog requires from one run.
 *
 * @param {string} cwd Repository root.
 * @returns {string[]} Required lane ids, in compose's order.
 */
export function requiredRecordLanes(cwd) {
  const catalog = readJsonFile(resolve(cwd, 'tests/acceptance/invariants.json'), 'invariant catalog')
  return requiredLanes(catalog)
}

/**
 * Derive the `unit` lane from the coverage lane's measured statuses.
 *
 * @param {{cwd: string, runId: string, lanes: Map<string, object>, commands: Map<string, object>}} input Inputs.
 * @returns {object} Written lane result.
 */
export function deriveUnitLane({ cwd, runId, lanes, commands }) {
  const source = lanes.get('test-unit')
  if (source === undefined) throw new Error('record lanes: the test-unit lane is missing, so the unit lane cannot be derived')
  const testFiles = source.results?.testFiles
  if (testFiles === null || typeof testFiles !== 'object' || Array.isArray(testFiles) || Object.keys(testFiles).length === 0) {
    throw new Error('record lanes: the test-unit lane recorded no test statuses')
  }
  const coverage = passingCommand(commands, 'test-unit')
  const rows = Object.keys(testFiles).sort().map((file) => ({
    command: `node --test ${file}`,
    exitCode: 0,
    startedAt: coverage.startedAt,
    finishedAt: coverage.finishedAt,
    ...(coverage.reusedFrom === undefined ? {} : { reusedFrom: coverage.reusedFrom }),
  }))
  return writeLaneResult({
    cwd,
    gateId: 'unit',
    runId,
    identity: measurementIdentity(cwd, runId),
    command: coverage,
    results: {
      tests: testFiles,
      commands: rows,
      derivedFrom: { lane: 'test-unit', command: coverage.command, note: 'per-file node --test entry point of the coverage run' },
    },
    inputsSha256: hashInputs(cwd, [join('.dsh-cowork', 'lanes', runId, 'test-unit.json')]),
    reusedFrom: coverage.reusedFrom === undefined ? null : coverage.reusedFrom,
  }).result
}

/**
 * Build the `test-budget` lane from the budget gate's `--json` report.
 *
 * @param {{cwd: string, runId: string, lanes: Map<string, object>, commands: Map<string, object>, budgetReport: string}} input Inputs.
 * @returns {object} Written lane result.
 */
export function deriveBudgetLane({ cwd, runId, lanes, commands, budgetReport }) {
  const budgets = readJsonFile(resolve(cwd, budgetReport), 'budget report')
  const gate = passingCommand(commands, 'test-budget')
  const command = {
    command: `node scripts/lanes/budget.mjs --json ${budgetReport}`,
    exitCode: 0,
    startedAt: gate.startedAt,
    finishedAt: gate.finishedAt,
  }
  return writeLaneResult({
    cwd,
    gateId: 'budget',
    runId,
    identity: measurementIdentity(cwd, runId),
    command,
    results: { budgets, commands: [command] },
    inputsSha256: hashInputs(cwd, ['package.json', 'tests/acceptance/invariants.json']),
  }).result
}

/**
 * Build the `build` lane from the two build gate command records.
 *
 * @param {{cwd: string, runId: string, lanes: Map<string, object>, commands: Map<string, object>}} input Inputs.
 * @returns {object} Written lane result.
 */
export function deriveBuildLane({ cwd, runId, lanes, commands }) {
  const build = passingCommand(commands, 'build')
  const release = passingCommand(commands, 'release-build')
  return writeLaneResult({
    cwd,
    gateId: 'build',
    runId,
    identity: measurementIdentity(cwd, runId),
    command: release,
    results: { commands: [build, release] },
    inputsSha256: hashInputs(cwd, ['package.json', 'package-lock.json']),
  }).result
}

/**
 * Refuse to continue unless every required lane exists for the run.
 *
 * @param {{cwd: string, runId: string, required: string[]}} input Inputs.
 * @returns {string[]} The required lane ids.
 * @throws {Error} When a required lane is missing.
 */
export function assertRequiredLanes({ cwd, runId, required }) {
  const lanes = readLaneResults({ cwd, runId })
  const missing = required.filter((gateId) => !lanes.has(gateId))
  if (missing.length > 0) {
    throw new Error(`record lanes: run ${runId} is missing required lane(s) under .dsh-cowork/lanes/${runId}: ${missing.join(', ')}`)
  }
  return required
}

function hasEmptyArtifact(identity) {
  const fields = ['artifactSha256', 'artifactFileCount', 'artifactDigestVersion', 'artifactMode', 'generation']
  return fields.every(key => identity[key] === null) && !Object.hasOwn(identity, 'originalGeneration')
}

function assertUnitSource(unit, runId, identity) {
  if (!unit || laneResultProblems(unit, { runId, gateId: 'test-unit' }).length > 0 || unit.command.exitCode !== 0) {
    throw new Error('record lanes: invalid test-unit source identity')
  }
  if (unit.identity.headSha !== identity.headSha || unit.identity.diffSha256 !== identity.diffSha256 || !hasEmptyArtifact(unit.identity)) {
    throw new Error('record lanes: invalid test-unit source identity')
  }
}

/**
 * Derive every missing record lane and prove the run is composable.
 *
 * @param {object} input
 * @param {string} input.cwd Repository root.
 * @param {string} input.runId Run id.
 * @param {Map<string, object>} input.commands Completed gate command records by gate id.
 * @param {string} [input.budgetReport] Budget report path; defaults to the record graph's.
 * @param {string[]} [input.required] Required lanes; defaults to the catalog's.
 * @returns {{runId: string, lanes: string[], identity: object}} Derived run facts.
 */
export function deriveRecordLanes({ cwd, runId, commands, budgetReport = budgetReportPath(runId), required }) {
  const lanes = readLaneResults({ cwd, runId })
  passingCommand(commands, 'build')
  passingCommand(commands, 'release-build')
  const identity = measurementIdentity(cwd, runId)
  assertUnitSource(lanes.get('test-unit'), runId, identity)
  deriveBuildLane({ cwd, runId, lanes, commands })
  deriveUnitLane({ cwd, runId, lanes, commands })
  deriveBudgetLane({ cwd, runId, lanes, commands, budgetReport })
  const needed = required ?? requiredRecordLanes(cwd)
  assertRequiredLanes({ cwd, runId, required: needed })
  return { runId, lanes: needed, identity }
}

// ---------------------------------------------------------------------------
// Channel-result reuse (PLAN-V0.4 §7 E6)
// ---------------------------------------------------------------------------

/** Upper bound for one git read while checking reuse ancestry. */
const MAX_GIT_BUFFER = 64 * 1024 * 1024

/** A full commit SHA. */
const COMMIT_SHA = /^[0-9a-f]{40}$/u

/** A run id that is also a safe directory name. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u

/**
 * Top-level directories that never contribute gate inputs: version-control
 * metadata, the recorder's own state, dependencies, and build outputs.
 * Only top-level names are skipped so `scripts/build/**` stays hashable.
 */
const INPUT_SKIPPED_DIRECTORIES = Object.freeze(new Set([
  '.git', '.dsh-cowork', 'node_modules', 'lib', 'coverage', 'dist', '.cache',
]))

/**
 * Gate id to the lane result file a direct channel write contributes.
 *
 * The derived `unit`, `build`, and `test-budget` lanes are rebuilt by this module
 * from the run's command records, so a reused channel only needs its own lane
 * copied; `test-unit` writes its lane directly and is listed for that
 * reason, while `test-reproductions` writes the `reproduction` lane.
 */
const GATE_LANES = Object.freeze({
  'test-unit': 'test-unit',
  ...Object.fromEntries(Object.entries(LANE_GATES).map(([lane, gate]) => [gate, lane])),
})

/**
 * Coverage sidecars the merge-only `coverage-layered` gate reads, keyed by the gate that
 * measured them.
 *
 * `coverage/unit.json` keeps the worktree identity in `artifact` and the bound
 * layered artifact in a top-level `gateArtifact`; `coverage/client.json` nests
 * the bound artifact under `artifact.gateArtifact`.
 */
const COVERAGE_SIDECARS = Object.freeze({
  'test-unit': Object.freeze({ path: 'coverage/unit.json', nested: false }),
  'test-browser': Object.freeze({ path: 'coverage/client.json', nested: true }),
})

function bindBrowserSidecar({ gateId, build, artifact, rebound, sourceGeneration }) {
  if (gateId === 'test-browser' && build) {
    assertBrowserBuild(artifact, build, sourceGeneration)
    rebound.originalGeneration = artifact.originalGeneration ?? sourceGeneration
    rebound.build = { ...artifact.build, generation: build.record.generation }
  }
}

/**
 * Re-point a reused coverage lane's sidecar at the current run.
 *
 * The `coverage-layered` gate runs merge-only: it refuses a lane measured on another
 * worktree and a sidecar already bound to another layered identity. A reused
 * `test-unit` or `test-browser` lane was measured on an ancestor HEAD (and after
 * a previous record may already be bound), but its data is exactly what the
 * reuse key approved, so only the worktree identity needs to change and the old
 * binding needs to go. A missing sidecar is left alone; the merge-only gate then
 * reports the missing report itself instead of this function guessing.
 *
 * @param {{cwd: string, gateId: string, headSha: string}} input Reused channel.
 * @returns {boolean} Whether a sidecar was rebound.
 */
export function rebindReusedCoverageSidecar({ cwd, gateId, headSha, build, sourceGeneration }) {
  const spec = COVERAGE_SIDECARS[gateId]
  if (spec === undefined) return false
  const path = resolve(cwd, spec.path)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return false
  }
  const artifact = parsed?.artifact
  if (artifact === null || typeof artifact !== 'object') return false
  const rebound = { ...artifact, head: headSha, dirty: false, gitStatus: [] }
  bindBrowserSidecar({ gateId, build, artifact, rebound, sourceGeneration })
  if (spec.nested) delete rebound.gateArtifact
  parsed.artifact = rebound
  if (!spec.nested) delete parsed.gateArtifact
  atomicJson(path, parsed)
  return true
}

/**
 * Every regular file under the repository root, as sorted repo-relative POSIX
 * paths, skipping build outputs and dependency directories.
 *
 * @param {string} cwd Repository root.
 * @returns {string[]} Sorted paths.
 */
export function repositoryFiles(cwd) {
  const listed = gitListedFiles(cwd)
  if (listed !== null) {
    return listed.filter((path) => {
      if (INPUT_SKIPPED_DIRECTORIES.has(path.split('/')[0])) return false
      try {
        return lstatSync(resolve(cwd, path)).isFile()
      } catch (error) {
        // A tracked path deleted from the worktree stays in the inventory so
        // the digest fails with its path instead of silently skipping it.
        if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return true
        throw error
      }
    })
  }
  const files = []
  const visit = (relativeDir) => {
    const directory = relativeDir === '' ? cwd : join(cwd, relativeDir)
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (relativeDir === '' && INPUT_SKIPPED_DIRECTORIES.has(entry.name)) continue
      const path = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  visit('')
  return files.sort()
}

/**
 * One gate's input content digest: SHA-256 over the sorted `path\0digest`
 * lines of every repository file matching one of its `inputs` globs.
 *
 * File contents, not mtimes, decide the digest, so touching a file does not
 * invalidate a result and rewriting it does. Evidence-only paths are skipped:
 * the release evidence is committed right after the run that wrote it, and it
 * never enters a channel's measured result, so counting it would make the next
 * record unable to reuse any gate whose inputs cover `tests/`.
 *
 * @param {{gate: object, cwd: string, digestCache?: Map<string, string>, files?: string[]|null}} input Inputs.
 * @returns {{aggregate: string, files: number}} Digest and matched file count.
 */
function inputDigestOf({ gate, cwd, digestCache = new Map(), files = null }) {
  const all = files ?? repositoryFiles(cwd)
  const matched = all.filter((path) => !isEvidenceOnlyPath(path) && gate.inputs.some((pattern) => patternMatches(pattern, path)))
  const hash = createHash('sha256')
  for (const path of matched) {
    let digest = digestCache.get(path)
    if (digest === undefined) {
      let bytes
      try {
        bytes = readFileSync(resolve(cwd, path))
      } catch (error) {
        const failure = new Error(`gate "${gate.id}" input "${path}" is missing or unreadable: ${error.message}`)
        failure.gateId = gate.id
        failure.inputPath = path
        throw failure
      }
      digest = sha256(bytes)
      digestCache.set(path, digest)
    }
    hash.update(path)
    hash.update('\0')
    hash.update(digest)
    hash.update('\n')
  }
  return { aggregate: hash.digest('hex'), files: matched.length }
}

/**
 * The reuse key of one channel: gate id, input content digest, build artifact
 * digest, DSH and Node versions, and — for `test-e2e-live` only — the model version.
 *
 * A missing version is stored as null rather than dropped: two runs with the
 * same unknown version do not match, because `findReusedGate` refuses a key
 * whose version could not be read.
 *
 * @param {{gate: object, cwd: string, artifactSha256?: string|null, versions?: object, digestCache?: Map<string, string>, files?: string[]|null}} input Inputs.
 * @returns {{key: string, files: number, inputs: string}} Key digest, input file count, input digest.
 */
export function reuseKeyOf({ gate, cwd, artifactSha256 = null, buildIdentity = null, versions = {}, digestCache = new Map(), files = null }) {
  const inputs = inputDigestOf({ gate, cwd, digestCache, files })
  const modelVersion = gate.id === 'test-e2e-live' ? versions.modelVersion ?? null : null
  const keyParts = {
    gate: gate.id,
    inputs: inputs.aggregate,
    artifactSha256: artifactSha256 ?? null,
    buildRecordVersion: 1,
    buildIdentity,
    dshVersion: versions.dshVersion ?? null,
    nodeVersion: versions.nodeVersion ?? null,
    modelVersion,
  }
  // Only floor gates key on the floor binary; adding the field to every gate
  // would invalidate every ancestor result for a host the gate never boots.
  if (gate.hostRole === 'floor') keyParts.dshFloorVersion = versions.dshFloorVersion ?? null
  const key = sha256(JSON.stringify(keyParts))
  return { key, files: inputs.files, inputs: inputs.aggregate }
}

/**
 * The live evaluation's model identity from the environment.
 *
 * `scripts/lanes/e2e.mjs` reads the same two variables to declare the model
 * a live result was produced with; a key that omitted them would reuse a result
 * measured on a different model. The provider is the one that file hardcodes.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment to read.
 * @returns {string|null} `provider/model@effort`, or null when either variable is unset.
 */
function liveModelVersion(env = process.env) {
  const model = typeof env.DEEPSEEK_MODE === 'string' ? env.DEEPSEEK_MODE.trim() : ''
  const effort = typeof env.DEEPSEEK_MODE_LEVEL === 'string' ? env.DEEPSEEK_MODE_LEVEL.trim() : ''
  if (model === '' || effort === '') return null
  return `deepseek-official/${model}@${effort}`
}

/**
 * The floor host's reported version, or null when `DSH_BIN_FLOOR` is unset or
 * does not answer. A floor gate keys its result on this version, so an unavailable
 * floor never reuses a lane measured against a different binary.
 *
 * @param {NodeJS.ProcessEnv} [env] Environment to read.
 * @returns {string|null} Trimmed version, or null.
 */
function floorDshVersion(env = process.env) {
  const binary = env.DSH_BIN_FLOOR
  if (typeof binary !== 'string' || binary.trim() === '') return null
  const result = spawnSync(binary.trim(), ['--version'], { encoding: 'utf8', timeout: 15_000, env })
  if (result.status !== 0) return null
  return String(result.stdout).trim()
}

/**
 * The toolchain versions a reuse key binds.
 *
 * `hostVersion` is `dsh --version` (`DSH_BIN_LATEST`, then `DSH_BIN`, exactly as
 * `evidence-compose` reads it). When the host is unavailable the version stays
 * null and every reusable gate reruns instead of silently matching. The floor
 * host's version joins the key only for the floor gates, so a changed floor
 * binary invalidates exactly the lanes it measured.
 *
 * @param {{env?: NodeJS.ProcessEnv, nodeVersion?: string, hostVersion?: () => string, floorVersion?: (env: NodeJS.ProcessEnv) => string|null}} [input] Injectable edges.
 * @returns {{nodeVersion: string, dshVersion: string|null, dshFloorVersion: string|null, modelVersion: string|null}} Versions.
 */
export function reuseVersions({ env = process.env, nodeVersion = process.version, hostVersion = dshVersion, floorVersion = floorDshVersion } = {}) {
  let host = null
  try {
    host = hostVersion()
  } catch {
    host = null
  }
  return {
    nodeVersion,
    dshVersion: typeof host === 'string' && host.trim() !== '' ? host.trim() : null,
    dshFloorVersion: floorVersion(env),
    modelVersion: liveModelVersion(env),
  }
}

/**
 * The gates whose result depends on the built `lib/` artifact.
 *
 * A gate is artifact-dependent when it is `build` itself or when `build` is
 * reachable through its `needs`/`after` chain; `release-build` does not make its
 * dependents artifact-dependent because it runs last in `record`.
 *
 * @param {object} graph Gate graph.
 * @returns {Set<string>} Gate ids.
 */
function artifactDependentGates(graph) {
  const byId = new Map(graph.gates.map((gate) => [gate.id, gate]))
  const dependsOnBuild = (gate, seen) => {
    if (gate.id === 'build') return true
    for (const ref of [...gate.needs, ...gate.after]) {
      if (ref === 'build') return true
      if (seen.has(ref)) continue
      seen.add(ref)
      const upstream = byId.get(ref)
      if (upstream !== undefined && dependsOnBuild(upstream, seen)) return true
    }
    return false
  }
  return new Set(graph.gates.filter((gate) => gate.id !== 'test-unit' && dependsOnBuild(gate, new Set())).map((gate) => gate.id))
}

/**
 * The reuse state one gate decision reads.
 *
 * `artifactSha256` is mutable: the runner recomputes it after the `build` gate
 * finishes, so dependents are keyed by the artifact they will actually measure.
 *
 * @param {object} input
 * @param {string} input.cwd Repository root.
 * @param {string} input.headSha Current HEAD.
 * @param {boolean} input.clean Whether the worktree has no porcelain entries.
 * @param {string|null} input.artifactSha256 Current `lib/` digest.
 * @param {object} input.versions Toolchain versions from {@link reuseVersions}.
 * @param {object[]} input.ledgers Prior run ledgers, oldest first.
 * @param {object} input.graph Gate graph.
 * @returns {object} Reuse context.
 */
export function createReuseContext({ cwd, headSha, clean, artifactSha256, versions, ledgers, graph }) {
  return {
    cwd,
    headSha,
    clean,
    artifactSha256,
    versions,
    ledgers,
    artifactDependent: artifactDependentGates(graph),
    digestCache: new Map(),
    fileList: null,
    changedCache: new Map(),
    ancestorCache: new Map(),
  }
}

/**
 * Whether `ancestor` is HEAD or an ancestor of `head`.
 *
 * @param {{cwd: string, ancestor: string, head: string}} input Refs.
 * @returns {boolean} True when the ref is equal or an ancestor.
 */
function isAncestorHead({ cwd, ancestor, head }) {
  if (ancestor === head) return true
  const result = spawnSync('git', ['-C', cwd, 'merge-base', '--is-ancestor', ancestor, head])
  return result.status === 0
}

/**
 * The paths a commit range changed, or null when git cannot answer.
 *
 * @param {{cwd: string, from: string, to: string}} input Range.
 * @returns {string[]|null} Paths, empty for an identical range, null on error.
 */
function changedPathsBetween({ cwd, from, to }) {
  if (from === to) return []
  const result = spawnSync(
    'git',
    ['-C', cwd, 'diff', '--name-only', '--no-renames', `${from}..${to}`],
    { encoding: 'utf8', maxBuffer: MAX_GIT_BUFFER },
  )
  if (result.status !== 0) return null
  return result.stdout.split('\n').filter((path) => path !== '')
}

/**
 * The changed paths that fall inside one gate's declared inputs.
 *
 * @param {{paths: string[], inputs: string[]}} input Paths and globs.
 * @returns {string[]} The intersecting paths.
 */
function pathsInInputs({ paths, inputs }) {
  return paths.filter((path) => inputs.some((pattern) => patternMatches(pattern, path)))
}

/** Whether a value is a `{command, exitCode, startedAt, finishedAt}` record. */
function isCommandRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  if (!isNonEmptyText(value.command) || !Number.isInteger(value.exitCode)) return false
  return isTimestampText(value.startedAt) && isTimestampText(value.finishedAt)
}

/**
 * Whether a value is a string with non-whitespace content.
 *
 * @param {any} value Candidate.
 * @returns {boolean} True for a non-empty string.
 */
function isNonEmptyText(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * Whether a value is a string that parses as a date.
 *
 * @param {any} value Candidate.
 * @returns {boolean} True for a parseable timestamp string.
 */
function isTimestampText(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/** The repository files of a context, walked once. */
function filesOf(context) {
  context.fileList ??= repositoryFiles(context.cwd)
  return context.fileList
}

/** Cached ancestry of one prior HEAD. */
function headIsAncestor(context, head) {
  if (!context.ancestorCache.has(head)) {
    context.ancestorCache.set(head, isAncestorHead({ cwd: context.cwd, ancestor: head, head: context.headSha }))
  }
  return context.ancestorCache.get(head)
}

/** Cached changed-path list from one prior HEAD to the current HEAD. */
function changedSince(context, from) {
  if (!context.changedCache.has(from)) {
    context.changedCache.set(from, changedPathsBetween({ cwd: context.cwd, from, to: context.headSha }))
  }
  return context.changedCache.get(from)
}

/** The prior lane a reused channel contributes, or null when it is missing or malformed. */
function priorLaneOf({ context, runId, laneId }) {
  try {
    const path = resolve(context.cwd, '.dsh-cowork', 'lanes', runId, `${laneId}.json`)
    const lane = JSON.parse(readFileSync(path, 'utf8'))
    if (laneResultProblems(lane, { gateId: laneId, runId }).length > 0) return null
    return lane
  } catch {
    return null
  }
}

/**
 * The HEAD of a prior ledger that may be a reuse source: a safe run id, a clean
 * prior tree, and a full commit SHA.
 *
 * @param {any} prior Prior run ledger.
 * @returns {string|null} Full commit SHA, or null when the ledger is unusable.
 */
function reusablePriorHead(prior) {
  if (prior === null || typeof prior !== 'object' || typeof prior.runId !== 'string') return null
  if (!RUN_ID.test(prior.runId)) return null
  if (!hasCleanIdentity(prior.identity)) return null
  return fullCommitSha(prior.identity?.headSha)
}

/**
 * Whether a prior ledger identity records a clean tree.
 *
 * @param {any} identity Prior identity.
 * @returns {boolean} True when its porcelain list is present and empty.
 */
function hasCleanIdentity(identity) {
  if (!Array.isArray(identity?.porcelain)) return false
  return identity.porcelain.length === 0
}

/**
 * A full 40-character commit SHA, or null.
 *
 * @param {any} value Candidate.
 * @returns {string|null} The SHA when valid.
 */
function fullCommitSha(value) {
  if (typeof value !== 'string' || !COMMIT_SHA.test(value)) return null
  return value
}

/**
 * The passed record for one gate, when its reuse key matches.
 *
 * @param {{prior: object, gate: object, key: object}} input Candidate ledger, gate, and key.
 * @returns {object|null} Gate record, or null when it cannot back a reuse.
 */
function priorPassedRecord({ prior, gate, key }) {
  if (!Array.isArray(prior.gates)) return null
  const record = prior.gates.find((entry) => entry?.id === gate.id)
  if (record === undefined || record.state !== 'passed') return null
  if (typeof record.reuseKey !== 'string' || record.reuseKey !== key.key) return null
  if (!isCommandRecord(record.command)) return null
  return record
}

/**
 * Whether the prior HEAD is an ancestor and no input under the gate's globs
 * changed since it; `test-negative-controls` also rejects any test-file change.
 *
 * @param {{gate: object, context: object, priorHead: string}} input Candidate inputs.
 * @returns {boolean} True when the measured inputs are unchanged.
 */
function unchangedSincePrior({ gate, context, priorHead }) {
  if (!headIsAncestor(context, priorHead)) return false
  const changed = changedSince(context, priorHead)
  if (changed === null) return false
  // Evidence-only paths cannot change a measured result; the evidence commit
  // lands right after the run (PLAN-V0.3 evidence-only rule), so counting it
  // would block the normal record → commit evidence → re-record flow.
  const relevant = changed.filter((path) => !isEvidenceOnlyPath(path))
  if (pathsInInputs({ paths: relevant, inputs: gate.inputs }).length > 0) return false
  // A test-file change anywhere can change what a mutation control proves, so
  // the negative lane is stricter than its own input globs (PLAN-V0.4 §7 E6).
  if (gate.id === 'test-negative-controls' && relevant.some((path) => path.startsWith('tests/'))) return false
  return true
}

function laneMatchesBuild(identity, context) {
  if (!identity?.generation || !context.buildIdentity) return false
  return sameArtifact({
    mode: identity.artifactMode, digestVersion: identity.artifactDigestVersion,
    fileCount: identity.artifactFileCount, sha256: identity.artifactSha256,
  }, context.buildIdentity)
}

function recordMatchesBuild(record, context) {
  return record.artifactSha256 === context.artifactSha256 && sameArtifact(record.buildIdentity, context.buildIdentity)
}

/**
 * The prior lane a reused channel copies, or undefined when a required lane is
 * missing or malformed.
 *
 * @param {{context: object, prior: object, laneId: string|undefined, artifactDependent: boolean}} input Candidate inputs.
 * @returns {{lane: object|null}|undefined} Selected lane, or undefined to reject the candidate.
 */
function candidateLane({ context, prior, laneId, artifactDependent }) {
  if (laneId === undefined) return { lane: null }
  const lane = priorLaneOf({ context, runId: prior.runId, laneId })
  if (lane === null) return undefined
  if (!isCommandRecord(lane.command) || lane.command.exitCode !== 0) return undefined
  if (artifactDependent && !laneMatchesBuild(lane.identity, context)) return undefined
  return { lane }
}

/**
 * The command record a reuse decision reports from a copied lane.
 *
 * @param {object} lane Prior lane payload.
 * @returns {{command: string, exitCode: number, startedAt: string, finishedAt: string}} Command record.
 */
function commandOfLane(lane) {
  return {
    command: lane.command.command,
    exitCode: lane.command.exitCode,
    startedAt: lane.command.startedAt,
    finishedAt: lane.command.finishedAt,
  }
}

/**
 * One prior run's claim to a gate's result, or null when the claim fails any
 * rule: passed result, matching reuse key, ancestor HEAD, clean prior tree,
 * unchanged inputs, the `test-negative-controls` test-file rule, and a matching lane.
 *
 * @param {{gate: object, context: object, key: object, laneId: string|undefined, prior: object}} input Candidate inputs.
 * @returns {object|null} Reuse decision, or null.
 */
function reuseCandidate({ gate, context, key, laneId, prior }) {
  const priorHead = reusablePriorHead(prior)
  if (priorHead === null) return null
  const record = priorPassedRecord({ prior, gate, key })
  if (record === null) return null
  const artifactDependent = context.artifactDependent.has(gate.id)
  if (artifactDependent && !recordMatchesBuild(record, context)) return null
  if (!unchangedSincePrior({ gate, context, priorHead })) return null
  const laneSelection = candidateLane({ context, prior, laneId, artifactDependent })
  if (laneSelection === undefined) return null
  const { lane } = laneSelection
  return {
    reused: true,
    key,
    reusedFrom: { runId: prior.runId, headSha: priorHead, gateId: gate.id },
    command: lane === null ? record.command : commandOfLane(lane),
    lane,
  }
}

/**
 * A refused reuse decision.
 *
 * @param {string} reason Why the gate reruns.
 * @returns {{reused: false, reason: string}} Decision.
 */
function denied(reason) {
  return { reused: false, reason }
}

/**
 * Why a gate may not reuse its result before any prior run is read.
 *
 * @param {object} gate Gate declaration.
 * @param {object} context Reuse context.
 * @returns {string|null} Refusal reason, or null when the static checks pass.
 */
function reuseRefusalReason(gate, context) {
  const declaredRefusal = declaredReuseRefusal(gate)
  if (declaredRefusal !== null) return declaredRefusal
  if (!context.clean) return 'the worktree is dirty'
  if (gate.inputs.length === 0) return 'the gate declares no inputs'
  const toolchainRefusal = toolchainRefusalReason(gate, context.versions ?? {})
  if (toolchainRefusal !== null) return toolchainRefusal
  return artifactRefusalReason(gate, context)
}

/**
 * Why a gate's own declaration refuses reuse.
 *
 * @param {object} gate Gate declaration.
 * @returns {string|null} Refusal reason, or null when reuse is declared.
 */
function declaredReuseRefusal(gate) {
  if (gate.reuse !== 'inputs') return 'the gate declares reuse: never'
  // Defense in depth for the machine-measuring channels: `validateGraph`
  // already rejects an exclusive reusable gate, and the decision refuses one
  // too, so `test-budget` cannot be reused even from a mutated graph object.
  if (gate.exclusive === true) return 'an exclusive gate always reruns'
  return null
}

/**
 * Why the toolchain versions refuse reuse.
 *
 * @param {object} gate Gate declaration.
 * @param {object} versions Toolchain versions.
 * @returns {string|null} Refusal reason, or null when every required version is known.
 */
function toolchainRefusalReason(gate, versions) {
  if (versionMissing(versions.nodeVersion)) return 'the Node version is unavailable'
  if (versionMissing(versions.dshVersion)) return 'the DSH version is unavailable'
  if (gate.hostRole === 'floor' && versionMissing(versions.dshFloorVersion)) return 'the floor DSH version is unavailable'
  if (gate.id === 'test-e2e-live' && versionMissing(versions.modelVersion)) return 'the live model version is unavailable'
  return null
}

/** Whether a reuse-key version field is absent or empty. */
function versionMissing(value) {
  return typeof value !== 'string' || value === ''
}

/**
 * Why a build-artifact-dependent gate refuses reuse without the artifact digest.
 *
 * @param {object} gate Gate declaration.
 * @param {object} context Reuse context.
 * @returns {string|null} Refusal reason, or null when the digest is present or unneeded.
 */
function artifactRefusalReason(gate, context) {
  if (!context.artifactDependent.has(gate.id)) return null
  if (typeof context.artifactSha256 !== 'string' || context.artifactSha256 === '') {
    return 'the build artifact hash is missing'
  }
  return null
}

/**
 * Whether the current record run may reuse one gate's passing result.
 *
 * Candidates are prior ledgers, newest first. A gate with `reuse: 'never'`, an
 * empty input set, a dirty worktree, an unreadable version, a missing build
 * artifact, or no matching prior run reruns.
 *
 * @param {{gate: object, context: object, key?: object|null}} input Decision inputs; `key` lets a caller reuse an already computed key.
 * @returns {{reused: boolean, reason?: string, key?: object, reusedFrom?: object, command?: object, lane?: object|null}} Decision.
 */
export function findReusedGate({ gate, context, key = null }) {
  const refusal = reuseRefusalReason(gate, context)
  if (refusal !== null) return denied(refusal)
  const artifactDependent = context.artifactDependent.has(gate.id)
  const decisionKey = key ?? reuseKeyOf({
    gate,
    cwd: context.cwd,
    artifactSha256: artifactDependent ? context.artifactSha256 : null,
    buildIdentity: artifactDependent ? context.buildIdentity : null,
    versions: context.versions ?? {},
    digestCache: context.digestCache,
    files: filesOf(context),
  })
  if (decisionKey.files === 0) return denied('no file matches the gate inputs')
  const laneId = GATE_LANES[gate.id]
  for (const prior of [...context.ledgers].reverse()) {
    const decision = reuseCandidate({ gate, context, key: decisionKey, laneId, prior })
    if (decision !== null) return decision
  }
  return denied('no prior passing run matches the reuse key')
}

function prepareReusedSidecar({ cwd, gateId, headSha, build, lane }) {
  if (gateId !== 'test-browser' || !build) return false
  const rebound = rebindReusedCoverageSidecar({ cwd, gateId, headSha, build, sourceGeneration: lane.identity.generation })
  if (!rebound) throw new Error('missing browser coverage sidecar')
  return true
}

function reusedIdentity({ lane, headSha, diffSha256, generation, gateId }) {
  const identity = { ...lane.identity, headSha, diffSha256 }
  if (!generation || gateId === 'test-unit') return identity
  return { ...identity, generation, originalGeneration: lane.identity.generation }
}

/**
 * Write a reused channel's lane into the current run.
 *
 * The copied lane names the current HEAD and diff as the tree the result is
 * claimed for (`evidence-compose` requires every lane to agree with it) and
 * keeps the measurement provenance in `reusedFrom`; the command window and
 * results stay the measured ones. A `test-unit` or `test-browser` lane also
 * re-points its coverage sidecar at the current HEAD, so the merge-only
 * `coverage-layered` gate can read it without rerunning the lane.
 *
 * @param {object} input
 * @param {string} input.cwd Repository root.
 * @param {string} input.runId Current run id.
 * @param {string} input.gateId Gate id.
 * @param {{runId: string, headSha: string, gateId: string}} input.reusedFrom Provenance.
 * @param {{key: string, files: number}} input.key Reuse key digest.
 * @param {object} input.lane Prior lane payload.
 * @param {string} input.headSha Current HEAD.
 * @param {string} input.diffSha256 Current worktree diff digest.
 * @returns {object|null} Written lane payload, or null for a gate with no lane.
 */
export function writeReusedLane({ cwd, runId, gateId, reusedFrom, key, lane, headSha, diffSha256, generation, build }) {
  const laneId = GATE_LANES[gateId]
  if (laneId === undefined) return null
  if (lane === null || lane === undefined) throw new Error(`record reuse: gate "${gateId}" has no lane to copy`)
  const bound = prepareReusedSidecar({ cwd, gateId, headSha, build, lane })
  const written = writeLaneResult({
    cwd,
    gateId: laneId,
    runId,
    identity: reusedIdentity({ lane, headSha, diffSha256, generation, gateId }),
    command: lane.command,
    results: lane.results,
    inputsSha256: lane.inputsSha256 ?? {},
    reusedFrom,
    reuse: { key: key.key, files: key.files },
    host: lane.host ?? null,
  }).result
  if (!bound) rebindReusedCoverageSidecar({ cwd, gateId, headSha })
  return written
}

/** Print usage. */
function usage() {
  console.log('usage: node tools/gates/record-lanes.mjs --run <runId> [--budget-report <path>]')
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      run: { type: 'string' },
      'budget-report': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    usage()
    return
  }
  if (values.run === undefined || values.run.trim() === '') throw new Error('missing required --run <runId>')
  const result = deriveRecordLanes({
    cwd: process.cwd(),
    runId: values.run,
    commands: parseGateCommands(process.env.DSH_GATE_COMMANDS),
    ...(values['budget-report'] === undefined ? {} : { budgetReport: values['budget-report'] }),
  })
  console.log(`PASS record-lanes: ${String(result.lanes.length)} required lanes for ${result.runId} (${REQUIRED_LANES.join(', ')})`)
}

runScript(import.meta.url, main, 'record-lanes')
