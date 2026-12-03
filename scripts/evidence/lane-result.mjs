#!/usr/bin/env node
/**
 * Lane result files: the machine-readable record one gate channel writes for
 * one run.
 *
 * A successful channel writes `.dsh-cowork/lanes/<runId>/<gateId>.json`; a
 * failed channel writes nothing. `runId` comes from `DSH_GATE_RUN` (the recorder
 * exports it to every child) and is generated for a standalone run. The
 * identity binds the result to the HEAD, the binary worktree diff, and the
 * built `lib/` artifact the channel measured, so `evidence:compose` can refuse
 * results from different trees. The file carries the command's exit code and
 * timing, the channel's own machine-readable summary, and the digests of the
 * inputs that decide the result. It never carries secrets or environment dumps.
 *
 * Writes go through a temporary file plus rename, so a reader never sees a
 * partial result; rewriting the same payload is idempotent.
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { filesIn } from './file-walk.mjs'
import { gitDiffSha256, gitHeadSha, sha256 } from './git-state.mjs'

/** The lane result format this module reads and writes. */
export const LANE_FORMAT_VERSION = 1

/** Gitignored home of every lane result. */
const LANES_HOME = '.dsh-cowork/lanes'

/** A full commit SHA. */
const COMMIT_SHA = /^[0-9a-f]{40}$/

/** A SHA-256 hex digest. */
const SHA256 = /^[0-9a-f]{64}$/

/** A gate id that is also a safe file name. */
const GATE_ID = /^[a-z0-9][a-z0-9-]*$/

/** A run id that is also a safe directory name. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Reject a run id that would escape the lane directory.
 *
 * @param {unknown} runId Candidate run id.
 * @returns {string} The validated run id.
 * @throws {Error} when the id is not a safe directory name.
 */
function assertRunId(runId) {
  if (typeof runId !== 'string' || !RUN_ID.test(runId)) {
    throw new Error(`lane run id must be a safe directory name, got ${JSON.stringify(runId)}`)
  }
  return runId
}

/**
 * The run id for this process: `DSH_GATE_RUN` when the recorder set it,
 * otherwise a fresh id that also works as a directory name.
 *
 * @param {Record<string, string|undefined>} [environment] Environment to read.
 * @returns {string} Run id.
 */
export function resolveRunId(environment = process.env) {
  const configured = environment.DSH_GATE_RUN
  if (typeof configured === 'string' && configured.trim() !== '') return assertRunId(configured.trim())
  const seconds = Math.floor(Date.now() / 1000)
  return `run-${String(seconds)}-${randomUUID().slice(0, 8)}`
}

/**
 * The directory holding one run's lane results.
 *
 * @param {string} cwd Repository root.
 * @param {string} runId Run id.
 * @returns {string} Absolute directory.
 * @throws {Error} when the run id is not a safe directory name.
 */
export function laneDirectory(cwd, runId) {
  return resolve(cwd, LANES_HOME, assertRunId(runId))
}

/**
 * The result file for one gate in one run.
 *
 * @param {string} cwd Repository root.
 * @param {string} runId Run id.
 * @param {string} gateId Gate id, e.g. `unit` or `unit-coverage`.
 * @returns {string} Absolute path.
 */
export function laneResultPath(cwd, runId, gateId) {
  return join(laneDirectory(cwd, runId), `${gateId}.json`)
}

/**
 * SHA-256 over the current `lib/` build output, walking files in path order.
 * Returns null when the artifact has not been built.
 *
 * @param {string} cwd Repository root.
 * @returns {string|null} Hex digest of the artifact tree.
 */
export function buildArtifactSha256(cwd) {
  const libDirectory = resolve(cwd, 'lib')
  if (!existsSync(libDirectory)) return null
  const hash = createHash('sha256')
  for (const file of filesIn(libDirectory, () => true)) {
    hash.update(relative(cwd, file).split(sep).join('/'))
    hash.update('\0')
    hash.update(readFileSync(file))
    hash.update('\0')
  }
  return hash.digest('hex')
}

/**
 * Top-level test statuses from a TAP stream.
 *
 * Only unindented `ok`/`not ok` lines are top-level tests; a nested subtest is
 * indented and cannot stand in for a cited test name.
 *
 * @param {string} output TAP stream.
 * @returns {Map<string, boolean>} Test name to pass/fail.
 */
export function tapStatuses(output) {
  const status = new Map()
  for (const line of String(output).split('\n')) {
    const match = /^(not ok|ok) \d+ - (.+)$/.exec(line)
    if (match !== null) status.set(match[2], match[1] === 'ok')
  }
  return status
}

/**
 * The identity every lane in one run must agree on.
 *
 * @param {string} cwd Repository root.
 * @returns {{headSha: string, artifactSha256: string|null, diffSha256: string}} Identity.
 */
export function laneIdentity(cwd) {
  return {
    headSha: gitHeadSha(cwd),
    artifactSha256: buildArtifactSha256(cwd),
    diffSha256: gitDiffSha256(cwd),
  }
}

/**
 * The command line of this process, in the same shape the acceptance `run()`
 * helper records: `node <repo-relative script> <args>`, temporary directories
 * collapsed to `<tmp>`.
 *
 * @param {object} [options]
 * @param {string} [options.cwd] Repository root.
 * @param {string[]} [options.argv] Process argv; defaults to `process.argv`.
 * @param {string[]} [options.envPrefix] Explicit `KEY=value` prefixes.
 * @param {string} [options.startedAt] Process start, when the caller knows it.
 * @param {string} [options.finishedAt] Process end, when the caller knows it.
 * @param {number} [options.exitCode] Recorded exit code.
 * @returns {{command: string, exitCode: number, startedAt: string, finishedAt: string}} Command record.
 */
export function commandRecord({ cwd = process.cwd(), argv = process.argv, envPrefix = [], startedAt, finishedAt, exitCode = 0 } = {}) {
  const script = repoRelative(argv[1] ?? '', cwd)
  const command = [...envPrefix, 'node', script, ...argv.slice(2)].join(' ').split(tmpdir()).join('<tmp>')
  return {
    command,
    exitCode,
    startedAt: startedAt ?? new Date().toISOString(),
    finishedAt: finishedAt ?? new Date().toISOString(),
  }
}

/**
 * A path as the repository sees it; absolute paths below the root lose the
 * prefix, everything else is kept.
 *
 * @param {string} path Absolute or relative path.
 * @param {string} cwd Repository root.
 * @returns {string} Repo-relative POSIX path when possible.
 */
function repoRelative(path, cwd) {
  const absolute = resolve(cwd, path)
  if (absolute === resolve(cwd) || !absolute.startsWith(`${resolve(cwd)}${sep}`)) return path
  return relative(cwd, absolute).split(sep).join('/')
}

/**
 * Digests of the input files that decide one channel's result.
 *
 * @param {string} cwd Repository root.
 * @param {string[]} paths Repo-relative input paths.
 * @returns {Record<string, string>} Path to SHA-256.
 * @throws {Error} when a declared input is missing; a silent skip would make a
 *   stale result look reusable.
 */
export function hashInputs(cwd, paths) {
  const digests = {}
  for (const path of paths) {
    const absolute = resolve(cwd, path)
    let bytes
    try {
      bytes = readFileSync(absolute)
    } catch (error) {
      throw new Error(`lane input ${path} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }
    digests[path] = sha256(bytes)
  }
  return digests
}

/**
 * Shape problems in one lane result.
 *
 * @param {unknown} result Parsed lane result.
 * @param {{gateId?: string, runId?: string}} [expected] File identity the caller read.
 * @returns {string[]} One message per problem.
 */
export function laneResultProblems(result, expected = {}) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return ['lane result must be a JSON object']
  const value = /** @type {Record<string, unknown>} */ (result)
  const problems = []
  if (value.formatVersion !== LANE_FORMAT_VERSION) problems.push(`formatVersion must be ${String(LANE_FORMAT_VERSION)}`)
  if (typeof value.gateId !== 'string' || !GATE_ID.test(value.gateId)) problems.push('gateId must be a gate id')
  else if (expected.gateId !== undefined && value.gateId !== expected.gateId) problems.push(`gateId must be ${expected.gateId}`)
  if (typeof value.runId !== 'string' || !RUN_ID.test(value.runId)) problems.push('runId must be a safe directory name')
  else if (expected.runId !== undefined && value.runId !== expected.runId) problems.push(`runId must be ${expected.runId}`)
  problems.push(...identityProblems(value.identity))
  problems.push(...commandProblems(value.command))
  if (value.results === null || typeof value.results !== 'object' || Array.isArray(value.results)) problems.push('results must be an object')
  problems.push(...inputsProblems(value.inputsSha256))
  return problems
}

/**
 * Shape problems in the identity block.
 *
 * @param {unknown} identity Parsed identity.
 * @returns {string[]} Problems.
 */
function identityProblems(identity) {
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) return ['identity must be an object']
  const value = /** @type {Record<string, unknown>} */ (identity)
  const problems = []
  if (typeof value.headSha !== 'string' || !COMMIT_SHA.test(value.headSha)) problems.push('identity.headSha must be a full commit SHA')
  if (typeof value.diffSha256 !== 'string' || !SHA256.test(value.diffSha256)) problems.push('identity.diffSha256 must be a SHA-256')
  if (value.artifactSha256 !== null && (typeof value.artifactSha256 !== 'string' || !SHA256.test(value.artifactSha256))) {
    problems.push('identity.artifactSha256 must be a SHA-256 or null before a build')
  }
  return problems
}

/**
 * Shape problems in the command block.
 *
 * @param {unknown} command Parsed command.
 * @returns {string[]} Problems.
 */
function commandProblems(command) {
  if (command === null || typeof command !== 'object' || Array.isArray(command)) return ['command must be an object']
  const value = /** @type {Record<string, unknown>} */ (command)
  const problems = []
  if (typeof value.command !== 'string' || value.command.trim() === '') problems.push('command.command must be a non-empty string')
  if (!Number.isInteger(value.exitCode)) problems.push('command.exitCode must be an integer')
  for (const field of ['startedAt', 'finishedAt']) {
    const stamp = value[field]
    if (typeof stamp !== 'string' || Number.isNaN(Date.parse(stamp))) problems.push(`command.${field} must be an ISO timestamp`)
  }
  return problems
}

/**
 * Shape problems in the inputs digest map.
 *
 * @param {unknown} inputs Parsed inputs.
 * @returns {string[]} Problems.
 */
function inputsProblems(inputs) {
  if (inputs === null || typeof inputs !== 'object' || Array.isArray(inputs)) return ['inputsSha256 must be an object']
  return Object.entries(inputs)
    .filter(([, digest]) => typeof digest !== 'string' || !SHA256.test(digest))
    .map(([path]) => `inputsSha256.${path} must be a SHA-256`)
}

/**
 * Test statuses keyed by repository-relative POSIX test path, the shape a lane
 * result carries in JSON.
 *
 * @param {Map<string, Map<string, boolean>>} tests Statuses by absolute test file.
 * @param {string} cwd Repository root.
 * @returns {Record<string, Record<string, boolean>>} Serializable statuses.
 */
export function serializableTests(tests, cwd) {
  return Object.fromEntries([...tests].map(([file, statuses]) => [
    (isAbsolute(file) ? relative(cwd, file) : file).split(sep).join('/'),
    Object.fromEntries(statuses),
  ]))
}

/**
 * Write one successful channel's result.
 *
 * @param {object} input
 * @param {string} [input.cwd] Repository root.
 * @param {string} input.gateId Gate id.
 * @param {string} [input.runId] Run id; defaults to {@link resolveRunId}.
 * @param {{headSha: string, artifactSha256: string|null, diffSha256: string}} [input.identity] Identity; defaults to the live tree.
 * @param {{command: string, exitCode: number, startedAt: string, finishedAt: string}} input.command Command record.
 * @param {object} input.results Channel summary.
 * @param {Record<string, string>} [input.inputsSha256] Input digests.
 * @returns {{path: string, result: object}} Written file and its payload.
 * @throws {Error} when the command did not succeed, the shape is invalid, or a
 *   caller passes both `runId` and `identity` from different runs.
 */
export function writeLaneResult({
  cwd = process.cwd(),
  gateId,
  runId = resolveRunId(),
  identity = laneIdentity(cwd),
  command,
  results,
  inputsSha256 = {},
}) {
  if (command === undefined || command === null) throw new Error(`${gateId}: a lane result needs a command record`)
  if (command.exitCode !== 0) throw new Error(`${gateId}: refusing to write a lane result for exit code ${String(command.exitCode)}`)
  const result = {
    formatVersion: LANE_FORMAT_VERSION,
    gateId,
    runId,
    identity,
    command,
    results,
    inputsSha256,
  }
  const problems = laneResultProblems(result, { gateId, runId })
  if (problems.length > 0) throw new Error(`${gateId}: invalid lane result:\n${problems.join('\n')}`)
  const path = laneResultPath(cwd, runId, gateId)
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${String(process.pid)}`
  writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, 'utf8')
  renameSync(temporary, path)
  return { path, result }
}

/**
 * Read one lane result, or null when the channel did not write one.
 *
 * @param {object} input
 * @param {string} [input.cwd] Repository root.
 * @param {string} input.runId Run id.
 * @param {string} input.gateId Gate id.
 * @returns {object|null} Parsed lane result.
 */
export function readLaneResult({ cwd = process.cwd(), runId, gateId }) {
  const path = laneResultPath(cwd, runId, gateId)
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * Read every lane result of one run, keyed by gate id.
 *
 * @param {object} input
 * @param {string} [input.cwd] Repository root.
 * @param {string} input.runId Run id.
 * @returns {Map<string, object>} Parsed results; an absent run directory is empty.
 */
export function readLaneResults({ cwd = process.cwd(), runId }) {
  const directory = laneDirectory(cwd, runId)
  const results = new Map()
  if (!existsSync(directory)) return results
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith('.json') || name.includes('.tmp-')) continue
    const result = JSON.parse(readFileSync(join(directory, name), 'utf8'))
    results.set(String(result?.gateId ?? name.slice(0, -'.json'.length)), result)
  }
  return results
}
