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
 * A host lane additionally carries `host: { role, version, binarySha256 }`
 * (PLAN-V0.4 §7 E10): the role it ran as, the version that binary reported, and
 * a SHA-256 of its path, so `evidence:compose` can list both hosts without
 * copying a developer's filesystem layout into the evidence.
 *
 * A lane copied forward by `gates record` (PLAN-V0.4 §7 E6) additionally carries
 * `reusedFrom: { runId, headSha, gateId }` — the run and HEAD that measured it —
 * and `reuse: { key, files }`, the reuse-key digest and how many input files it
 * hashed. Its `identity.headSha` names the HEAD the result is claimed for, while
 * `reusedFrom.headSha` keeps the measurement traceable; `evidence:verify`
 * refuses the record when paths changed between the two touch the gate's
 * declared `inputs`.
 *
 * Writes go through a temporary file plus rename, so a reader never sees a
 * partial result; rewriting the same payload is idempotent.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { HOST_ROLES } from './dsh-host-session.mjs'
import { assertRunId, buildDirectory, readRegular, verifyBuildRecord, withBuildLock } from './build-record.mjs'
import { gitDiffSha256, gitHeadSha, sha256 } from './identity.mjs'

/** The lane result format this module reads and writes. */
export const LANE_FORMAT_VERSION = 1

/** Gitignored home of every lane result. */
const LANES_HOME = '.dsh-cowork/lanes'

/** A full commit SHA. */
const COMMIT_SHA = /^[0-9a-f]{40}$/

/** A SHA-256 hex digest. */
const SHA256 = /^[0-9a-f]{64}$/

/** The command timestamp fields, in report order. */
const TIMESTAMP_FIELDS = Object.freeze(['startedAt', 'finishedAt'])

/** A gate id that is also a safe file name. */
const GATE_ID = /^[a-z0-9][a-z0-9-]*$/

/** A lane result filename: exactly one safe gate id plus `.json`. */
const LANE_RESULT_NAME = /^([a-z0-9][a-z0-9-]*)\.json$/u

/**
 * The run id for this process: `DSH_GATE_RUN` when the recorder set it,
 * otherwise a fresh id that also works as a directory name.
 *
 * @param {Record<string, string|undefined>} [environment] Environment to read.
 * @returns {string} Run id.
 */
function validRunId(runId) {
  try {
    assertRunId(runId)
    return true
  } catch {
    return false
  }
}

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
 * @param {string} gateId Gate id, e.g. `unit` or `test-unit`.
 * @returns {string} Absolute path.
 */
export function laneResultPath(cwd, runId, gateId) {
  return join(laneDirectory(cwd, runId), `${gateId}.json`)
}

/**
 * The request trace artifact for one live run, kept under a `traces/` subdirectory
 * so lane-directory readers never mistake it for a lane result.
 *
 * @param {string} cwd Repository root.
 * @param {string} runId Run id.
 * @param {string} gateId Gate id whose requests the trace records.
 * @returns {string} Absolute path.
 */
export function laneTracePath(cwd, runId, gateId) {
  return join(laneDirectory(cwd, runId), 'traces', `${gateId}.trace.json`)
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
export function laneIdentity(cwd, record = null) {
  return {
    headSha: gitHeadSha(cwd),
    artifactSha256: record?.artifactSha256 ?? null,
    artifactFileCount: record?.fileCount ?? null,
    artifactDigestVersion: record?.digestVersion ?? null,
    artifactMode: record?.mode ?? null,
    generation: record?.generation ?? null,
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
  if (typeof value.runId !== 'string' || !validRunId(value.runId)) problems.push('runId must be a safe directory name')
  else if (expected.runId !== undefined && value.runId !== expected.runId) problems.push(`runId must be ${expected.runId}`)
  problems.push(...identityProblems(value.identity))
  problems.push(...commandProblems(value.command))
  if (!isPlainObject(value.results)) problems.push('results must be an object')
  problems.push(...inputsProblems(value.inputsSha256))
  if (Object.hasOwn(value, 'reusedFrom')) problems.push(...reusedFromProblems(value.reusedFrom))
  if (Object.hasOwn(value, 'reuse')) problems.push(...reuseTraceProblems(value.reuse))
  if (Object.hasOwn(value, 'host')) problems.push(...hostProblems(value.host))
  return problems
}

/**
 * Shape problems in the optional host block one host lane records.
 *
 * The block names the role, the reported version, and the binary-path hash; it
 * never carries the path itself or the environment.
 *
 * @param {unknown} host Parsed host block.
 * @returns {string[]} One message per problem.
 */
export function hostProblems(host) {
  if (!isPlainObject(host)) return ['host must be an object with role, version, and binarySha256']
  return failedRows([
    [HOST_ROLES.includes(host.role), `host.role must be ${HOST_ROLES.join('|')}`],
    [typeof host.version === 'string' && host.version.trim() !== '', 'host.version must be the reported DSH version'],
    [isSha256(host.binarySha256), 'host.binarySha256 must be a SHA-256 of the binary path'],
  ])
}

/** Whether a value is a plain object rather than null or an array. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a value is a full commit SHA. */
function isCommitSha(value) {
  return typeof value === 'string' && COMMIT_SHA.test(value)
}

/** Whether a value is a SHA-256 hex digest. */
function isSha256(value) {
  return typeof value === 'string' && SHA256.test(value)
}

/** Whether a value is an ISO 8601 timestamp. */
function isIsoTimestamp(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

/**
 * The messages for the table rows whose predicate failed.
 *
 * @param {Array<[boolean, string]>} rows Predicate and message pairs.
 * @returns {string[]} Failed messages.
 */
function failedRows(rows) {
  return rows.filter(([ok]) => !ok).map(([, message]) => message)
}

/**
 * Shape problems in the identity block.
 *
 * @param {unknown} identity Parsed identity.
 * @returns {string[]} Problems.
 */
function identityProblems(identity) {
  if (!isPlainObject(identity)) return ['identity must be an object']
  return failedRows([
    [isCommitSha(identity.headSha), 'identity.headSha must be a full commit SHA'],
    [isSha256(identity.diffSha256), 'identity.diffSha256 must be a SHA-256'],
    [identity.artifactSha256 === null || isSha256(identity.artifactSha256), 'identity.artifactSha256 must be a SHA-256 or null before a build'],
  ])
}

/**
 * Shape problems in the command block.
 *
 * @param {unknown} command Parsed command.
 * @returns {string[]} Problems.
 */
function commandProblems(command) {
  if (!isPlainObject(command)) return ['command must be an object']
  return [
    ...failedRows([
      [typeof command.command === 'string' && command.command.trim() !== '', 'command.command must be a non-empty string'],
      [Number.isInteger(command.exitCode), 'command.exitCode must be an integer'],
    ]),
    ...TIMESTAMP_FIELDS
      .filter((field) => !isIsoTimestamp(command[field]))
      .map((field) => `command.${field} must be an ISO timestamp`),
  ]
}

/**
 * Shape problems in the inputs digest map.
 *
 * @param {unknown} inputs Parsed inputs.
 * @returns {string[]} Problems.
 */
function inputsProblems(inputs) {
  if (!isPlainObject(inputs)) return ['inputsSha256 must be an object']
  return Object.entries(inputs)
    .filter(([, digest]) => !isSha256(digest))
    .map(([path]) => `inputsSha256.${path} must be a SHA-256`)
}

/**
 * Shape problems in a reuse record: the run and HEAD that measured a result the
 * current run claims.
 *
 * @param {unknown} reusedFrom Candidate record.
 * @returns {string[]} Problems, empty when the record is valid.
 */
export function reusedFromProblems(reusedFrom) {
  if (reusedFrom === null || typeof reusedFrom !== 'object' || Array.isArray(reusedFrom)) {
    return ['reusedFrom must be an object with runId, headSha, and gateId']
  }
  const value = /** @type {Record<string, unknown>} */ (reusedFrom)
  const problems = []
  if (typeof value.runId !== 'string' || !validRunId(value.runId)) problems.push('reusedFrom.runId must be a safe run id')
  if (!isCommitSha(value.headSha)) problems.push('reusedFrom.headSha must be a full commit SHA')
  if (typeof value.gateId !== 'string' || !GATE_ID.test(value.gateId)) problems.push('reusedFrom.gateId must be a gate id')
  return problems
}

/**
 * Shape problems in the reuse-key trace a copied lane carries.
 *
 * @param {unknown} reuse Candidate trace.
 * @returns {string[]} Problems, empty when the trace is valid.
 */
export function reuseTraceProblems(reuse) {
  if (reuse === null || typeof reuse !== 'object' || Array.isArray(reuse)) {
    return ['reuse must be an object with key and files']
  }
  const value = /** @type {Record<string, unknown>} */ (reuse)
  const problems = []
  if (!isSha256(value.key)) problems.push('reuse.key must be a SHA-256')
  if (!Number.isSafeInteger(value.files) || value.files < 0) problems.push('reuse.files must be a non-negative integer')
  return problems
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
 * @param {{runId: string, headSha: string, gateId: string}|null} [input.reusedFrom] Measurement provenance of a reused result.
 * @param {{key: string, files: number}|null} [input.reuse] Reuse-key digest and input-file count of a reused result.
 * @param {{role: string, version: string, binarySha256: string}|null} [input.host] Host role identity for a host lane.
 * @returns {{path: string, result: object}} Written file and its payload.
 * @throws {Error} when the command did not succeed, the shape is invalid, or a
 *   caller passes both `runId` and `identity` from different runs.
 */
/** Publish a consumer result under the same lock that protects its input. */
export async function publishLaneResult(input, build, signal) {
  return withBuildLock(input.cwd, () => {
    signal?.throwIfAborted()
    const current = verifyBuildRecord(input.cwd, build.record.mode, build.runId, build.record.generation)
    return writeLaneResult({ ...input, signal, identity: laneIdentity(input.cwd, current.record) })
  }, { signal })
}

function publishCoverageLane(cwd, result, path, signal) {
  const { gateId, runId, results: { coverageRef: ref } } = result
  if (ref.runId !== runId || ref.gateId !== gateId || !/^[a-f0-9-]{36}$/u.test(ref.attemptId)) {
    throw new Error('wrong coverage lane identity')
  }
  buildDirectory(cwd, ['lanes', runId], true)
  const content = Buffer.from(JSON.stringify(result, null, 2) + '\n')
  publishCoverageFile(path, content, signal)
}

export function publishCoverageFile(path, content, signal) {
  const temporary = path + '.tmp-' + randomUUID()
  signal?.throwIfAborted()
  writeFileSync(temporary, content, { flag: 'wx' })
  const owner = lstatSync(temporary, { bigint: true })
  if (!owner.isFile() || owner.nlink !== 1n) throw new Error('invalid coverage staging file')
  try {
    signal?.throwIfAborted()
    linkSync(temporary, path)
  } finally {
    const actual = lstatSync(temporary, { bigint: true })
    if (actual.dev !== owner.dev || actual.ino !== owner.ino) throw new Error('coverage staging replaced')
    unlinkSync(temporary)
  }
  const final = lstatSync(path, { bigint: true })
  if (final.dev !== owner.dev || final.ino !== owner.ino || !readRegular(path, content.length).equals(content)) {
    throw new Error('coverage file changed during publication')
  }
}

export function writeLaneResult({
  cwd = process.cwd(),
  gateId,
  runId = resolveRunId(),
  identity = laneIdentity(cwd),
  command,
  results,
  inputsSha256 = {},
  reusedFrom = null,
  reuse = null,
  host = null,
  signal,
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
    ...(reusedFrom === null ? {} : { reusedFrom }),
    ...(reuse === null ? {} : { reuse }),
    ...(host === null ? {} : { host }),
  }
  const problems = laneResultProblems(result, { gateId, runId })
  if (problems.length > 0) throw new Error(`${gateId}: invalid lane result:\n${problems.join('\n')}`)
  const path = laneResultPath(cwd, runId, gateId)
  if (results.coverageRef) {
    publishCoverageLane(cwd, result, path, signal)
    return { path, result }
  }
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${randomUUID()}`
  signal?.throwIfAborted()
  writeFileSync(temporary, `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' })
  try {
    signal?.throwIfAborted()
    renameSync(temporary, path)
  } catch (error) {
    unlinkSync(temporary)
    throw error
  }
  return { path, result }
}

/**
 * Read every lane result of one run, keyed by gate id. Only `<gateId>.json`
 * files are lane results; other names (and the `traces/` directory) are
 * ignored, and a lane file whose inner `gateId` disagrees with its name fails
 * closed instead of overwriting another result.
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
    if (name.includes('.tmp-')) continue
    const match = LANE_RESULT_NAME.exec(name)
    if (match === null) continue
    const gateId = match[1]
    const result = JSON.parse(readFileSync(join(directory, name), 'utf8'))
    if (result?.gateId !== gateId) {
      throw new Error(`lane result ${name} must contain gateId "${gateId}", got ${JSON.stringify(result?.gateId)}`)
    }
    results.set(gateId, result)
  }
  return results
}
