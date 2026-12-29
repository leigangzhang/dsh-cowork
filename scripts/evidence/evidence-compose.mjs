#!/usr/bin/env node
/**
 * Compose release evidence from one run's lane results.
 *
 * `npm run evidence:compose -- --run <runId>` reads
 * `.dsh-cowork/lanes/<runId>/<gate-id>.json` for every blocking release lane
 * (build, unit, keyless e2e, browser, live, budget, negative controls,
 * reproductions, plus transcripts when the catalog has a passing transcript
 * check). It refuses a missing lane, a failed command, an inconsistent or stale
 * identity, and a dirty worktree, then rebuilds the same `release.json` the old
 * recorder wrote: identity, commands, every passing check's measured row and
 * negative control, the live and budget sections, every reproduction, and the
 * summary recomputed from those rows. The structure is validated by
 * `tools/invariant-evidence.mjs` before the file is written.
 *
 * The identity fields follow the recorded evidence: HEAD, `origin/main` base,
 * the binary worktree diff SHA-256, porcelain, the packed tarball digest, and
 * the `tests/e2e` catalog digest. Lane identity additionally binds the built
 * `lib/` artifact; the required lanes must all agree on it. The tarball digest
 * is taken from a staged copy whose permission bits are normalized and whose
 * build output is refused when it embeds the checkout path, so it depends on the
 * committed tree rather than on the checkout's umask or directory.
 *
 * A lane that `gates record` copied from an ancestor run carries
 * `reusedFrom: { runId, headSha, gateId }`; every command row it contributes
 * repeats that record so `evidence:verify` can check the changed paths against
 * the gate's inputs. A reuse record without both the original run and HEAD is
 * refused here rather than written into the evidence (PLAN-V0.4 §7 E6).
 *
 * Usage:
 *   npm run evidence:compose -- --run <runId> [--out <path>]
 */
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { evidenceSummary, hostMatrixWarnings, releaseEvidenceProblems } from '../../tools/invariant-evidence.mjs'
import { HOST_MATRIX_GATES, HOST_ROLES } from '../../tools/gates/graph.mjs'
import { laneCoverage } from '../../tools/release-gate.mjs'
import { catalogSha256 } from '../lib/catalog.mjs'
import {
  requiresTranscriptClaims, artifactIdentity, assertRunId, BUILD_CHECK_GATES,
  durableWrite, evidenceFiles, evidenceSnapshot, EVIDENCE_PATH, MAX_EVIDENCE_BYTES,
  outputPath, readBuildReceipt, readRegular, withBuildLock,
} from '../lib/build-record.mjs'
import { assertPublicationSources, readCompletedLedger, replayEvidence } from '../lib/evidence-publication.mjs'
import { packArtifact } from '../lib/pack-artifact.mjs'
export { packArtifact }
import { runScript } from '../lib/cli-support.mjs'
import { ARTIFACT_DIFF_FLAGS, gitBaseSha, gitBytes, gitDiffSha256, gitHeadSha, gitPorcelain, sha256 } from '../lib/identity.mjs'
import { laneResultProblems, readLaneResults, reusedFromProblems } from '../lib/lane-result.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root, used when the CLI is invoked without an explicit cwd. */
export const REPO_ROOT = resolve(here, '../..')

/** The committed release evidence the compose writes by default. */
export { EVIDENCE_PATH }

/** The command the recorded report names as its producer. */
export const REPORT_COMMAND = 'npm run evidence:record'

/** The blocking release lanes every record run must produce. */
export const REQUIRED_LANES = Object.freeze(['build', 'unit', 'test-e2e', 'test-browser', 'test-e2e-live', 'budget', 'test-negative-controls', 'test-reproductions'])

/** The lane the transcript capture writes when the catalog has transcript checks. */
const TRANSCRIPT_LANE = 'check-transcripts'

/** Upper bound for one git or npm read; the diff can carry binary fixtures. */
const MAX_BUFFER = 64 * 1024 * 1024

/**
 * Read one repository JSON file.
 *
 * @param {string} cwd Repository root.
 * @param {string} rel Repo-relative path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(cwd, rel) {
  return JSON.parse(readFileSync(join(cwd, rel), 'utf8'))
}

/**
 * The passing checks of the catalog, with their invariants.
 *
 * @param {object} catalog Parsed invariant catalog.
 * @returns {Array<{ invariant: object, check: object }>} Passing checks.
 */
function passingChecks(catalog) {
  return catalog.invariants.flatMap((invariant) => invariant.checks
    .filter((check) => check.state === 'passing')
    .map((check) => ({ invariant, check })))
}

/**
 * The lanes required for one catalog: the blocking release lanes, plus
 * transcripts only when a passing check cites a transcript claim.
 *
 * @param {object} catalog Parsed invariant catalog.
 * @returns {string[]} Required gate ids.
 */
export function requiredLanes(catalog) {
  const lanes = [...REQUIRED_LANES]
  if (requiresTranscriptClaims(catalog)) lanes.push(TRANSCRIPT_LANE)
  return lanes
}

/**
 * Read the version of one already resolved DSH binary without re-parsing it.
 *
 * @param {string} binary Absolute executable path chosen by the caller.
 * @returns {string} `dsh --version` output.
 */
export function dshVersionFromBinary(binary) {
  const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (result.status !== 0) throw new Error(`'${binary} --version' is unavailable; release evidence needs a tested host`)
  return result.stdout.trim()
}

/**
 * The latest host's version, the report identity's single `dshVersion`.
 *
 * `DSH_BIN_LATEST` wins over the historical `DSH_BIN`; both feed the same
 * fallback chain the host session uses for the latest role.
 *
 * @param {NodeJS.ProcessEnv} [environment] Environment holding the binary variables.
 * @returns {string} `dsh --version` output.
 */
export function dshVersion(environment = process.env) {
  const configured = environment.DSH_BIN_LATEST ?? environment.DSH_BIN
  const command = typeof configured === 'string' && configured.trim() !== '' ? configured.trim() : 'dsh'
  return dshVersionFromBinary(command)
}

/**
 * The `hosts[]` rows a record's lane results prove (PLAN-V0.4 §7 E10).
 *
 * A lane that carries a `host` block is host-matrix evidence. When at least one
 * exists, every role and every matrix gate must be present, both lanes of a
 * role must agree on version and binary-path hash, and the rows list the gates
 * that passed on that host. A run with no host lane returns `[]`: the serial
 * compatibility recorder does not boot the matrix, and `release:verify` refuses
 * evidence without both roles instead of this composer inventing them.
 *
 * @param {Map<string, object>} lanes Lane results by gate id.
 * @returns {Array<{role: string, version: string, binarySha256: string, gates: string[]}>} Host rows.
 * @throws {Error} when a role or matrix gate is missing or the role's lanes disagree.
 */
export function hostRows(lanes) {
  const hosted = [...lanes.values()].filter((lane) => lane?.host !== undefined)
  if (hosted.length === 0) return []
  const rows = []
  for (const role of HOST_ROLES) {
    const gates = HOST_MATRIX_GATES[role]
    const roleLanes = hostRoleLanes(lanes, role, gates)
    const agreed = hostRoleIdentity(role, roleLanes)
    const row = { role, version: agreed.version, binarySha256: agreed.binarySha256, gates: [...gates] }
    const reusedFrom = hostRowReuse(role, roleLanes)
    if (reusedFrom !== undefined) row.reusedFrom = reusedFrom
    rows.push(row)
  }
  return rows
}

/** The lane of every matrix gate for one host role, validated by role. */
function hostRoleLanes(lanes, role, gates) {
  return gates.map((gateId) => {
    const lane = lanes.get(gateId)
    if (lane === undefined) throw new Error(`host matrix: ${gateId} lane is missing; both hosts must run ${gates.join(', ')}`)
    if (lane.host?.role !== role) throw new Error(`host matrix: ${gateId} recorded role ${JSON.stringify(lane.host?.role)}, expected ${role}`)
    return lane
  })
}

/** The single version and binary hash one role's lanes agree on. */
function hostRoleIdentity(role, roleLanes) {
  const versions = new Set(roleLanes.map((lane) => lane.host.version))
  const binaries = new Set(roleLanes.map((lane) => lane.host.binarySha256))
  if (versions.size !== 1 || binaries.size !== 1) {
    throw new Error(`host matrix: the ${role} lanes disagree on the host version or binary`)
  }
  return { version: [...versions][0], binarySha256: [...binaries][0] }
}

/** The optional reuse provenance one role's lanes carry, or undefined. */
function hostRowReuse(role, roleLanes) {
  const reused = roleLanes.map((lane) => lane.reusedFrom).filter((entry) => entry !== undefined)
  if (reused.length === 0) return undefined
  if (reused.length !== roleLanes.length) {
    throw new Error(`host matrix: the ${role} lanes disagree on reuse provenance`)
  }
  for (const provenance of reused) {
    const problems = reusedFromProblems(provenance)
    if (problems.length > 0) throw new Error(`host matrix: the ${role} lane reuse provenance: ${problems.join('; ')}`)
  }
  return reused.map(({ runId, headSha, gateId }) => ({ runId, headSha, gateId }))
}

/** The `tests/e2e` catalog digest, as the release report records it. */
export async function catalogDigestOf(cwd) {
  return catalogSha256(join(cwd, 'tests/e2e'))
}

/**
 * The report identity fields, each bound to the current tree.
 *
 * @param {string} cwd Repository root.
 * @param {object} [overrides]
 * @param {(cwd: string) => {artifactSha256: string}} [overrides.pack] Packed artifact provider.
 * @param {() => string} [overrides.hostVersion] DSH version provider.
 * @param {(cwd: string) => Promise<string>} [overrides.catalogDigest] Catalog digest provider.
 * @returns {Promise<object>} Identity fields carried into the report.
 */
export async function releaseIdentity(cwd, { pack = packArtifact, hostVersion = dshVersion, catalogDigest = catalogDigestOf } = {}) {
  return {
    headSha: gitHeadSha(cwd),
    baseSha: gitBaseSha(cwd),
    diffSha256: gitDiffSha256(cwd),
    porcelain: gitPorcelain(cwd),
    artifactSha256: pack(cwd).artifactSha256,
    catalogSha256: await catalogDigest(cwd),
    pluginVersion: readJson(cwd, 'package.json').version,
    dshVersion: hostVersion(),
    nodeVersion: process.version,
    generatedAt: new Date().toISOString(),
  }
}

/** The identity fields every required lane must agree on. */
const IDENTITY_FIELDS = Object.freeze(['headSha', 'diffSha256', 'artifactSha256'])

/**
 * The shape and command problems for one required lane.
 *
 * @param {object} lane Lane result.
 * @param {string} gateId Gate id.
 * @param {string} runId Run id.
 * @returns {string[]} Problems.
 */
function laneEntryProblems(lane, gateId, runId) {
  return [
    ...laneResultProblems(lane, { gateId, runId }).map((problem) => `lane ${gateId}: ${problem}`),
    ...commandExitProblems(lane, gateId),
    ...reuseRecordProblems(lane, gateId),
  ]
}

/**
 * Problems in a lane's reuse record and the reuse record of each nested
 * command. A reused lane without the run and HEAD that measured it cannot be
 * bound to the current tree, so composing it would hide where the result came
 * from.
 *
 * @param {object} lane Lane result.
 * @param {string} gateId Gate id.
 * @returns {string[]} Problems.
 */
function reuseRecordProblems(lane, gateId) {
  const problems = []
  if (lane?.reusedFrom !== undefined) {
    problems.push(...reusedFromProblems(lane.reusedFrom).map((problem) => `lane ${gateId}: ${problem}`))
  }
  if (Array.isArray(lane?.results?.commands)) {
    lane.results.commands.forEach((command, index) => {
      if (command?.reusedFrom === undefined) return
      problems.push(...reusedFromProblems(command.reusedFrom).map((problem) => `lane ${gateId}: results.commands[${index}]: ${problem}`))
    })
  }
  return problems
}

/**
 * The command exit-code problems for one lane, including its nested commands.
 *
 * @param {object} lane Lane result.
 * @param {string} gateId Gate id.
 * @returns {string[]} Problems.
 */
function commandExitProblems(lane, gateId) {
  const problems = []
  if (lane?.command?.exitCode !== 0) problems.push(`lane ${gateId}: the recorded command exited ${String(lane?.command?.exitCode)}`)
  const commands = lane?.results?.commands
  if (Array.isArray(commands)) problems.push(...failedCommandProblems(commands, gateId))
  return problems
}

/**
 * Nested command rows that did not succeed.
 *
 * @param {object[]} commands Command records.
 * @param {string} gateId Gate id.
 * @returns {string[]} Problems.
 */
function failedCommandProblems(commands, gateId) {
  return commands
    .map((command, index) => ({ command, index }))
    .filter(({ command }) => command?.exitCode !== 0)
    .map(({ command, index }) => `lane ${gateId}: results.commands[${index}] exited ${String(command?.exitCode)}`)
}

/**
 * The identity entry for one lane, recording a missing build artifact.
 *
 * @param {object} lane Lane result.
 * @param {string} gateId Gate id.
 * @param {string[]} problems Problem sink.
 * @returns {{gateId: string, identity: object}|null} Identity entry.
 */
function laneIdentityEntry(lane, gateId, problems) {
  const identity = lane?.identity
  if (identity === null || typeof identity !== 'object') return null
  if (identity.artifactSha256 === null) problems.push(`lane ${gateId}: no built lib/ artifact was recorded; run npm run build before recording`)
  return { gateId, identity }
}

/**
 * Identity mismatches against the first required lane.
 *
 * @param {Array<{gateId: string, identity: object}>} identities Lane identities.
 * @returns {string[]} Problems.
 */
function identityMismatchProblems(identities) {
  if (identities.length === 0) return []
  const [first, ...rest] = identities
  return rest.flatMap(({ gateId, identity }) => IDENTITY_FIELDS
    .filter((field) => identity[field] !== first.identity[field])
    .map((field) => `lane ${gateId}: identity.${field} does not match lane ${first.gateId}; rerun both lanes on one tree and build`))
}

/**
 * HEAD/diff mismatches for one lane identity.
 *
 * @param {string} gateId Gate id.
 * @param {object} identity Lane identity.
 * @param {string} head Current HEAD.
 * @param {string} diff Current worktree diff digest.
 * @returns {string[]} Problems.
 */
function worktreeRowProblems(gateId, identity, head, diff) {
  const problems = []
  if (identity.headSha !== head) problems.push(`lane ${gateId}: measured HEAD ${String(identity.headSha)} is not the current HEAD ${head}; rerun the lane`)
  if (identity.diffSha256 !== diff) problems.push(`lane ${gateId}: measured diff does not match the current worktree diff; rerun the lane`)
  return problems
}

/**
 * Lane identities that disagree with the live worktree.
 *
 * @param {Array<{gateId: string, identity: object}>} identities Lane identities.
 * @param {string} cwd Repository root.
 * @returns {string[]} Problems.
 */
function worktreeMismatchProblems(identities, cwd) {
  const head = gitHeadSha(cwd)
  const diff = gitDiffSha256(cwd)
  const dirty = gitPorcelain(cwd).length > 0
    ? ['the worktree is dirty; commit the tested tree before composing release evidence']
    : []
  return [
    ...dirty,
    ...identities.flatMap(({ gateId, identity }) => worktreeRowProblems(gateId, identity, head, diff)),
  ]
}

/**
 * Per-lane problems plus the identities they recorded.
 *
 * @param {Map<string, object>} lanes Lane results by gate id.
 * @param {string[]} required Required gate ids.
 * @param {string} runId Run id.
 * @returns {{problems: string[], identities: Array<{gateId: string, identity: object}>}} Problems and identities.
 */
function collectLaneProblems(lanes, required, runId) {
  const problems = []
  const identities = []
  for (const gateId of required) {
    const lane = lanes.get(gateId)
    if (lane === undefined) {
      problems.push(`lane result ${gateId}.json is missing under .dsh-cowork/lanes/${runId}; run the ${gateId} channel through npm run evidence:record`)
      continue
    }
    problems.push(...laneEntryProblems(lane, gateId, runId))
    const entry = laneIdentityEntry(lane, gateId, problems)
    if (entry !== null) identities.push(entry)
  }
  return { problems, identities }
}

/**
 * Shape/identity problems that make one run impossible to compose.
 *
 * @param {object} input
 * @param {Map<string, object>} input.lanes Lane results by gate id.
 * @param {string} input.runId Run id the caller asked for.
 * @param {string[]} input.required Required gate ids.
 * @param {string} [input.cwd] Repository root for freshness; omit to skip it.
 * @returns {string[]} One message per problem.
 */
export function laneRunProblems({ lanes, runId, required, cwd }) {
  const { problems, identities } = collectLaneProblems(lanes, required, runId)
  problems.push(...identityMismatchProblems(identities))
  if (cwd !== undefined) problems.push(...worktreeMismatchProblems(identities, cwd))
  return problems
}

/**
 * Split one unit evidence reference into its file and test name.
 *
 * @param {string} ref `<file>#<test name>` reference.
 * @returns {{ file: string, name: string }} Its parts.
 */
function unitRefParts(ref) {
  const hash = ref.indexOf('#')
  return { file: ref.slice(0, hash), name: ref.slice(hash + 1) }
}

/** The passing unit/seam checks. */
function unitChecks(passing) {
  return passing.filter((entry) => entry.check.lane === 'unit' || entry.check.lane === 'seam')
}

/** Throw when the unit lane did not record a tests map. */
function assertUnitTests(tests) {
  if (tests === null || typeof tests !== 'object' || Array.isArray(tests)) throw new Error('lane unit: results.tests must be an object')
}

/**
 * The recorded status of one cited test, or a hard failure.
 *
 * @param {Record<string, Record<string, boolean>>} tests Statuses by test file.
 * @param {string} checkId Owning check id for messages.
 * @param {string} file Test file.
 * @param {string} name Test name.
 * @returns {boolean} Whether the test passed.
 */
function unitTestStatus(tests, checkId, file, name) {
  const statuses = tests[file]
  if (statuses === undefined || typeof statuses !== 'object') throw new Error(`${checkId}: the unit lane did not run ${file}`)
  const passed = statuses[name]
  if (passed === undefined) throw new Error(`${checkId}: the unit lane did not run ${JSON.stringify(name)} in ${file}`)
  return passed
}

/**
 * The measured unit rows for the passing unit/seam checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {object} lane Unit lane result.
 * @returns {Map<string, {passed: boolean, evidence: string}>} Rows by check id.
 */
function unitResults(passing, lane) {
  const tests = lane?.results?.tests
  assertUnitTests(tests)
  const results = new Map()
  for (const { check } of unitChecks(passing)) {
    for (const ref of check.evidence) {
      const { file, name } = unitRefParts(ref)
      results.set(check.id, {
        passed: unitTestStatus(tests, check.id, file, name),
        evidence: `${file}#${name} ran in the measured ${check.lane} lane`,
      })
    }
  }
  return results
}

/**
 * The scenario a named keyless evidence reference selects.
 *
 * @param {string} checkId Owning check id for messages.
 * @param {string} ref `e2e:<scenario>#<check>` reference.
 * @returns {{ scenario: string, check: string }} Its parts.
 */
function e2eRefParts(checkId, ref) {
  const parsed = /^e2e:([^#]+)#(.+)$/.exec(ref)
  if (parsed === null) throw new Error(`${checkId}: evidence ${ref} is not an exact E2E reference`)
  return { scenario: parsed[1], check: parsed[2] }
}

/**
 * The measured rows of one keyless scenario's cited checks.
 *
 * @param {string} checkId Owning check id.
 * @param {object[]} refs Reported evidence refs.
 * @param {Map<string, object>} byScenario Scenario results by id.
 * @returns {Array<{ id: string, row: object }>} Measured rows.
 */
function e2eRowsForCheck(checkId, refs, byScenario) {
  return refs.map((ref) => {
    const { scenario, check } = e2eRefParts(checkId, ref)
    const result = byScenario.get(scenario)
    if (result === undefined) throw new Error(`${checkId}: scenario ${scenario} did not run`)
    const recorded = result.checks.find((entry) => entry.name === check)
    if (recorded === undefined) throw new Error(`${checkId}: scenario ${scenario} recorded no check named ${JSON.stringify(check)}`)
    if (!recorded.passed) throw new Error(`${checkId}: keyless check ${ref} failed: ${String(recorded.detail)}`)
    return { id: checkId, row: { passed: true, evidence: `${ref} passed in the measured keyless lane` } }
  })
}

/**
 * The measured keyless rows for the passing keyless checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {object} lane Keyless lane result.
 * @returns {Map<string, {passed: boolean, evidence: string}>} Rows by check id.
 */
function e2eResults(passing, lane) {
  const scenarios = lane?.results?.scenarios
  if (!Array.isArray(scenarios)) throw new Error('lane e2e: results.scenarios must be an array')
  const byScenario = new Map(scenarios.map((scenario) => [scenario.id, scenario]))
  const results = new Map()
  for (const { check } of passing.filter((entry) => entry.check.lane === 'keyless-e2e')) {
    for (const { id, row } of e2eRowsForCheck(check.id, check.evidence, byScenario)) results.set(id, row)
  }
  return results
}

/**
 * The scenario a named browser evidence reference selects.
 *
 * @param {string} checkId Owning check id for messages.
 * @param {string} ref `browser:<scenario>#<check>` reference.
 * @returns {{ scenario: string, check: string }} Its parts.
 */
function browserRefParts(checkId, ref) {
  const parsed = /^browser:([^#]+)#(.+)$/.exec(ref)
  if (parsed === null) throw new Error(`${checkId}: evidence ${ref} is not an exact browser reference`)
  return { scenario: parsed[1], check: parsed[2] }
}

/**
 * The measured browser rows for the passing browser checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {object} lane Browser lane result.
 * @returns {Map<string, {passed: boolean, evidence: string}>} Rows by check id.
 */
function browserResults(passing, lane) {
  const scenarios = lane?.results?.scenarios
  if (!Array.isArray(scenarios)) throw new Error('lane browser: results.scenarios must be an array')
  const byScenario = new Map(scenarios.map((scenario) => [scenario.id, scenario]))
  const results = new Map()
  for (const { check } of passing.filter((entry) => entry.check.lane === 'browser')) {
    for (const ref of check.evidence) {
      const { scenario, check: checkName } = browserRefParts(check.id, ref)
      const result = byScenario.get(scenario)
      if (result === undefined) throw new Error(`${check.id}: browser scenario ${scenario} did not run`)
      const recorded = result.checks.find((entry) => entry.name === checkName)
      if (recorded === undefined) throw new Error(`${check.id}: browser scenario ${scenario} recorded no check named ${JSON.stringify(checkName)}`)
      if (!recorded.passed) throw new Error(`${check.id}: browser check ${ref} failed: ${String(recorded.detail)}`)
      results.set(check.id, { passed: true, evidence: `${ref} passed in the measured browser lane` })
    }
  }
  return results
}

/**
 * The measured row one transcript evidence reference selects.
 *
 * @param {object} check Owning catalog check.
 * @param {string} ref `transcript:<suite>#<claim>` reference.
 * @param {Map<string, object>} byId Captured claims by id.
 * @returns {{ passed: boolean, evidence: string }} The measured row.
 */
function transcriptClaimRow(check, ref, byId) {
  const parsed = /^transcript:([^#]+)#(.+)$/.exec(ref)
  if (parsed === null) throw new Error(`${check.id}: evidence ${ref} is not an exact transcript reference`)
  const claim = byId.get(`${parsed[1]}#${parsed[2]}`)
  if (claim === undefined) throw new Error(`${check.id}: the transcript capture reported no claim ${parsed[1]}#${parsed[2]}`)
  return {
    passed: claim.passed,
    evidence: `transcript:${claim.id} ${claim.passed ? 'holds' : 'failed'}: ${claim.detail}`,
  }
}

/**
 * The measured transcript rows for the passing transcript checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {object|undefined} lane Transcript lane result.
 * @returns {Map<string, {passed: boolean, evidence: string}>} Rows by check id.
 */
function transcriptResults(passing, lane) {
  const rows = passing.filter((entry) => entry.check.lane === 'transcript')
  if (rows.length === 0) return new Map()
  const claims = lane?.results?.claims
  if (!Array.isArray(claims)) throw new Error('lane transcripts: results.claims must be an array')
  const byId = new Map(claims.map((claim) => [claim.id, claim]))
  const results = new Map()
  for (const row of rows) {
    for (const ref of row.check.evidence) results.set(row.check.id, transcriptClaimRow(row.check, ref, byId))
  }
  return results
}

/**
 * Split one `live:<scenario>#<check>` reference.
 *
 * @param {string} checkId Owning check id for messages.
 * @param {string} ref Live evidence reference.
 * @returns {{ scenario: string, check: string }} Its parts.
 */
function liveRefParts(checkId, ref) {
  const parsed = /^live:([^#]+)#(.+)$/u.exec(ref)
  if (parsed === null) throw new Error(`${checkId}: evidence ${ref} is not an exact live reference`)
  return { scenario: parsed[1], check: parsed[2] }
}

/**
 * The measured live rows for the passing live checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {object} live Live section from the live lane result.
 * @returns {Map<string, {passed: boolean, evidence: string}>} Rows by check id.
 */
function liveResults(passing, live) {
  if (live === null || typeof live !== 'object') throw new Error('lane live: results.live must be an object')
  const results = new Map()
  for (const { check } of passing.filter((entry) => entry.check.lane === 'live')) {
    for (const ref of check.evidence) {
      const { scenario, check: checkName } = liveRefParts(check.id, ref)
      const row = (live.checks ?? []).find((entry) => entry.scenario === scenario && entry.check === checkName)
      if (row === undefined) throw new Error(`${check.id}: the live run reported no row for ${ref}`)
      if (row.met !== true) throw new Error(`${check.id}: live check ${ref} did not meet its declared pass threshold`)
      results.set(check.id, { passed: true, evidence: `${ref} met ${String(row.passedTrials)}/${String(row.attempted)} trials` })
    }
  }
  return results
}

/**
 * Fail when a passing budget check has no passing metric row.
 *
 * @param {object|undefined} measured Budget metric row.
 * @param {string} checkId Check id.
 * @returns {void}
 */
function assertBudgetMeasured(measured, checkId) {
  if (measured === undefined) throw new Error(`${checkId}: the budget lane reported no metric row`)
  if (measured.passed !== true) throw new Error(`${checkId}: the budget lane did not pass the metric`)
}

/**
 * The measured budget rows for the passing budget checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {object} budgets Budget section from the budget lane result.
 * @returns {Map<string, {passed: boolean, evidence: string}>} Rows by check id.
 */
function budgetResults(passing, budgets) {
  if (budgets === null || typeof budgets !== 'object') throw new Error('lane budget: results.budgets must be an object')
  const results = new Map()
  for (const { check } of passing.filter((entry) => entry.check.lane === 'budget')) {
    const measured = budgets.metrics?.[check.id]
    assertBudgetMeasured(measured, check.id)
    const samples = measured.samples?.overview ?? measured.samples ?? 'n/a'
    results.set(check.id, { passed: true, evidence: `budget:${check.id} passed in the measured budget lane (${String(samples)} samples)` })
  }
  return results
}

/**
 * The executed negative control for one check, or a hard failure.
 *
 * @param {Map<string, object>} controls Negative-control results.
 * @param {string} checkId Check id.
 * @returns {object} The passed control.
 */
function assertedControl(controls, checkId) {
  const control = controls.get(checkId)
  if (control === undefined) throw new Error(`${checkId}: no negative control was executed`)
  if (!control.passed) throw new Error(`${checkId}: the negative control failed`)
  return control
}

/** Which measured map owns each lane's passing rows. */
const MEASURED_LANE = Object.freeze({
  unit: 'units',
  seam: 'units',
  'keyless-e2e': 'e2e',
  browser: 'browser',
  transcript: 'transcripts',
  live: 'live',
  budget: 'budgets',
})

/**
 * Compose one measured check row.
 *
 * @param {object} invariant The owning invariant.
 * @param {object} check The catalog check.
 * @param {object} measured Measured maps.
 * @returns {object} The report row.
 */
function composeCheckRow(invariant, check, measured) {
  const measuredResult = measured[MEASURED_LANE[check.lane]]?.get(check.id)
  if (measuredResult === undefined) throw new Error(`${check.id}: lane ${check.lane} produced no measured evidence`)
  const control = assertedControl(measured.controls, check.id)
  return {
    id: check.id,
    invariant: invariant.id,
    lane: check.lane,
    env: check.env,
    status: measuredResult.passed ? 'passing' : 'failing',
    evidence: check.evidence,
    negativeControl: {
      kind: check.negativeControl.kind,
      expectedFailure: check.negativeControl.expectedFailure,
      passed: true,
      evidence: control.evidence,
    },
  }
}

/** The result section of one lane, or an empty object for a malformed fixture. */
function resultsOf(lane) {
  if (lane.results === undefined) return {}
  return lane.results
}

/** The lane's single recorded command, or a hard failure. */
function topCommand(lane, gateId) {
  if (lane.command === undefined || lane.command === null) throw new Error(`lane ${gateId}: no command was recorded`)
  return lane.command
}

/**
 * The commands one lane recorded: its measured command list when the recorder
 * wrote one, otherwise the lane's single top-level command.
 *
 * The recorder writes `results.commands` for build/unit/budget; a runner lane
 * (e2e, browser, live, negative, reproduction) records its one command at the
 * top level. Reading only `results.commands` silently dropped those five
 * blocking-lane commands from the release evidence.
 *
 * @param {object|undefined} lane Lane result.
 * @param {string} gateId Gate id for messages.
 * @returns {object[]} Command records.
 */
function commandsOfLane(lane, gateId) {
  if (lane === undefined) throw new Error(`lane ${gateId}: no lane result was recorded`)
  const commands = resultsOf(lane).commands
  if (commands !== undefined && !Array.isArray(commands)) throw new Error(`lane ${gateId}: results.commands must be an array`)
  if (commands !== undefined && commands.length > 0) return commands
  return [topCommand(lane, gateId)]
}

/**
 * The command list in the recorded order: measurement build, unit evidence,
 * keyless E2E, transcripts (only when the catalog requires that lane), browser,
 * live, budget, negative controls, reproductions, release build.
 *
 * @param {Map<string, object>} lanes Lane results by gate id.
 * @param {boolean} transcriptsRequired Whether the catalog needs a transcript lane.
 * @returns {object[]} Command records.
 */
function commandsFromLanes(lanes, transcriptsRequired) {
  const build = lanes.get('build')?.results?.commands
  if (!Array.isArray(build) || build.length !== 2) {
    throw new Error('lane build: results.commands must record the measurement build and the release build')
  }
  const group = (gateId) => commandsOfLane(lanes.get(gateId), gateId).map((command) => ({ gateId, command }))
  const transcripts = transcriptsRequired ? group(TRANSCRIPT_LANE) : []
  return [
    { gateId: 'build', command: build[0] },
    ...group('unit'),
    ...group('test-e2e'),
    ...transcripts,
    ...group('test-browser'),
    ...group('test-e2e-live'),
    ...group('budget'),
    ...group('test-negative-controls'),
    ...group('test-reproductions'),
    { gateId: 'release-build', command: build[1] },
  ]
}

/**
 * Attach the measurement provenance to every command row a reused lane
 * contributes.
 *
 * A derived lane's rows already carry `reusedFrom` from the gate record that
 * produced them; a runner-written lane carries it once at the lane level. Both
 * become the same optional field on the release evidence's command rows.
 *
 * @param {Array<{gateId: string, command: object}>} rows Rows and their lane ids.
 * @param {Map<string, object>} lanes Lane results by gate id.
 * @param {boolean} versioned Whether the report records the actual gate of each command.
 * @returns {object[]} Command rows.
 */
function commandsWithReuse(rows, lanes, versioned) {
  return rows.map(({ gateId, command }) => {
    const reusedFrom = command.reusedFrom ?? lanes.get(gateId)?.reusedFrom ?? null
    const recorded = reusedFrom === null ? command : { ...command, reusedFrom }
    if (!versioned) return recorded
    const owner = gateId === 'unit' ? 'test-unit' : gateId === 'budget' ? 'test-budget' : gateId
    return { ...recorded, gateId: owner }
  })
}

/**
 * Compose the release report from lane results and an identity.
 *
 * @param {object} input
 * @param {object} input.catalog Parsed invariant catalog.
 * @param {Map<string, object>} input.lanes Lane results by gate id.
 * @param {object} input.identity Report identity fields.
 * @returns {object} The release report.
 */
export function composeReport({ catalog, lanes, identity }) {
  const passing = passingChecks(catalog)
  const transcriptsRequired = requiredLanes(catalog).includes(TRANSCRIPT_LANE)
  const lane = (gateId) => {
    const result = lanes.get(gateId)
    if (result === undefined) throw new Error(`lane result ${gateId}.json is missing`)
    return result
  }
  const controls = new Map((lane('test-negative-controls').results.controls ?? []).map((control) => [control.id, control]))
  const reproductions = new Map((lane('test-reproductions').results.reproductions ?? []).map((row) => [row.id, row]))
  const measured = {
    units: unitResults(passing, lane('unit')),
    e2e: e2eResults(passing, lane('test-e2e')),
    browser: browserResults(passing, lane('test-browser')),
    transcripts: transcriptResults(passing, lanes.get(TRANSCRIPT_LANE)),
    live: liveResults(passing, lane('test-e2e-live').results.live),
    budgets: budgetResults(passing, lane('budget').results.budgets),
    controls,
    reproductions,
  }
  const checks = catalog.invariants.flatMap((invariant) => invariant.checks
    .filter((check) => check.state === 'passing')
    .map((check) => composeCheckRow(invariant, check, measured)))
  const reproductionRows = catalog.invariants.flatMap((invariant) => (invariant.reproductions ?? []).map((reproduction) => {
    const measuredRow = reproductions.get(reproduction.id)
    if (measuredRow === undefined) throw new Error(`${reproduction.id}: no reproduction result was measured`)
    return {
      id: reproduction.id,
      invariant: invariant.id,
      lane: reproduction.lane,
      env: reproduction.env,
      evidence: reproduction.evidence,
      expectedFailure: reproduction.expectedFailure,
      passed: measuredRow.passed,
      matched: measuredRow.matched,
      detail: measuredRow.detail,
    }
  }))
  const draft = {
    formatVersion: identity.buildChecks ? 2 : 1,
    ...(identity.buildChecks ? {
      runId: identity.runId,
      measurementArtifact: identity.measurementArtifact,
      buildArtifact: identity.buildArtifact,
      buildChecks: identity.buildChecks,
    } : {}),
    generatedAt: identity.generatedAt,
    command: REPORT_COMMAND,
    headSha: identity.headSha,
    baseSha: identity.baseSha,
    diffSha256: identity.diffSha256,
    porcelain: identity.porcelain,
    artifactSha256: identity.artifactSha256,
    catalogSha256: identity.catalogSha256,
    pluginVersion: identity.pluginVersion,
    dshVersion: identity.dshVersion,
    hosts: hostRows(lanes),
    nodeVersion: identity.nodeVersion,
    commands: commandsWithReuse(commandsFromLanes(lanes, transcriptsRequired), lanes, Boolean(identity.buildChecks)),
    checks,
    reproductions: reproductionRows,
    live: lane('test-e2e-live').results.live,
    budgets: lane('budget').results.budgets,
    notRun: [],
  }
  return { ...draft, summary: evidenceSummary(catalog, draft) }
}

function receiptCheck(cwd, runId, gateId, lane) {
  const build = readBuildReceipt(cwd, runId, gateId)
  const row = { runId, gateId, headSha: gitHeadSha(cwd), artifact: artifactIdentity(build.record) }
  if (gateId === 'release-build') row.tarballSha256 = build.record.tarballSha256
  const reusedFrom = gateId === 'build' ? lane?.results.commands[0]?.reusedFrom : lane?.reusedFrom
  if (reusedFrom) row.reusedFrom = reusedFrom
  return row
}

function assertConsumerLane(lane, gateId, runId) {
  if (!lane || lane.runId !== runId || lane.gateId !== gateId || lane.command.exitCode !== 0) {
    throw new Error(`missing or failed lane: ${gateId}`)
  }
}

function buildCheck(cwd, runId, gateId, lanes) {
  const lane = lanes.get(gateId)
  if (['build', 'release-build', 'check-transcripts', 'test-budget'].includes(gateId)) {
    return receiptCheck(cwd, runId, gateId, lane)
  }
  assertConsumerLane(lane, gateId, runId)
  const identity = lane.identity
  const build = readBuildReceipt(cwd, runId, gateId.startsWith('test-host-smoke') ? 'release-build' : 'build')
  if (identity.generation !== build.record.generation) throw new Error(`stale build generation: ${gateId}`)
  const artifact = { mode: identity.artifactMode, digestVersion: identity.artifactDigestVersion, sha256: identity.artifactSha256, fileCount: identity.artifactFileCount }
  const row = { runId, gateId, headSha: identity.headSha, artifact }
  if (lane.reusedFrom) row.reusedFrom = lane.reusedFrom
  if (lane.host && HOST_ROLES.some(role => HOST_MATRIX_GATES[role].includes(gateId))) {
    row.host = lane.host
  }
  if (gateId.startsWith('test-host-smoke')) {
    row.tarballSha256 = lane.results.tarballSha256
    row.installed = lane.results.installed
    row.checks = lane.results.checks
  }
  return row
}

function buildEvidence(cwd, runId, lanes) {
  const measurement = readBuildReceipt(cwd, runId, 'build')
  const release = readBuildReceipt(cwd, runId, 'release-build')
  return {
    runId,
    measurementArtifact: artifactIdentity(measurement.record),
    buildArtifact: artifactIdentity(release.record),
    buildChecks: BUILD_CHECK_GATES.map(gateId => buildCheck(cwd, runId, gateId, lanes)),
  }
}

function evidenceTarget(cwd, runId, outPath) {
  assertRunId(runId)
  if (outPath.split('/').includes('..')) throw new Error('invalid evidence output')
  const target = resolve(cwd, outPath)
  const official = target === resolve(cwd, EVIDENCE_PATH)
  const staging = composingCurrentRun(runId)
  if (!official) {
    if (staging) throw new Error('record composition cannot redirect evidence output')
    return { target: outputPath(cwd, outPath), previous: fileDigest(target), official, staging }
  }
  const previous = evidenceSnapshot(cwd)?.sha256 ?? null
  if (staging && (previous ?? 'absent') !== process.env.DSH_PREVIOUS_EVIDENCE) {
    throw new Error('evidence target changed since the run started')
  }
  return { target, previous, official, staging }
}

function fileDigest(path) {
  return existsSync(path) ? sha256(readRegular(path, MAX_EVIDENCE_BYTES)) : null
}

function stageEvidence(cwd, report, previous) {
  const { stage, receipt } = evidenceFiles(cwd, report.runId)
  if (existsSync(stage) || existsSync(receipt)) throw new Error('evidence already staged')
  const bytes = JSON.stringify(report, null, 2) + '\n'
  durableWrite(stage, bytes)
  durableWrite(receipt, JSON.stringify({
    runId: report.runId, headSha: report.headSha, sha256: sha256(bytes), previous,
  }) + '\n')
}

function readStagedEvidence(cwd, runId, previous) {
  const files = evidenceFiles(cwd, runId)
  const bytes = readRegular(files.stage, MAX_EVIDENCE_BYTES)
  const report = JSON.parse(bytes)
  const receipt = JSON.parse(readRegular(files.receipt, 65_536))
  if (report.runId !== runId || receipt.runId !== runId || receipt.headSha !== report.headSha
      || receipt.sha256 !== sha256(bytes) || receipt.previous !== previous
      || !bytes.equals(Buffer.from(JSON.stringify(report, null, 2) + '\n'))) {
    throw new Error('invalid staged evidence or receipt')
  }
  return { files, bytes, report, receipt }
}

export function verifyStagedEvidence(cwd, runId, previous, catalogSha256, published = false, source = null) {
  const staged = source ?? readStagedEvidence(cwd, runId, previous)
  const { report } = staged
  const catalog = readJson(cwd, 'tests/acceptance/invariants.json')
  const lanes = loadRecordLanes(cwd, runId, catalog, published)
  assertLaneIdentity(lanes, report)
  const release = readBuildReceipt(cwd, runId, 'release-build')
  const identity = {
    ...buildEvidence(cwd, runId, lanes), headSha: gitHeadSha(cwd),
    baseSha: report.baseSha, generatedAt: report.generatedAt,
    ...worktreeIdentity(cwd, published), catalogSha256,
    pluginVersion: readJson(cwd, 'package.json').version, nodeVersion: process.version,
    dshVersion: latestVersion(lanes), artifactSha256: release.record.tarballSha256,
  }
  const fresh = composeReport({ catalog, lanes, identity })
  validateComposedReport(report, catalog, identity.pluginVersion)
  if (JSON.stringify(fresh) !== JSON.stringify(report)) {
    throw new Error('record inputs changed before evidence publication')
  }
  return staged
}

function assertLaneIdentity(lanes, report) {
  for (const lane of lanes.values()) {
    if (lane.identity.headSha !== report.headSha || lane.identity.diffSha256 !== report.diffSha256) {
      throw new Error('record lane identity mismatch')
    }
  }
}

function latestVersion(lanes) {
  const latest = hostRows(lanes).find(row => row.role === 'latest')
  if (!latest) throw new Error('missing latest host identity')
  return latest.version
}

function worktreeIdentity(cwd, published) {
  const status = gitPorcelain(cwd)
  if (!published) return { porcelain: status, diffSha256: gitDiffSha256(cwd) }
  const porcelain = status.filter(row => row !== ' M ' + EVIDENCE_PATH && row !== '?? ' + EVIDENCE_PATH)
  const diff = gitBytes(cwd, [...ARTIFACT_DIFF_FLAGS, 'HEAD', '--', '.', ':(exclude)' + EVIDENCE_PATH])
  if (porcelain.length) throw new Error('record inputs changed after evidence publication')
  return { porcelain, diffSha256: sha256(diff) }
}

function loadRecordLanes(cwd, runId, parsedCatalog, published = false) {
  const required = requiredLanes(parsedCatalog)
  const lanes = readLaneResults({ cwd, runId })
  const problems = laneRunProblems({ lanes, runId, required, cwd: published ? undefined : cwd })
  if (problems.length > 0) throw new Error(`run ${runId} is not composable:\n${problems.join('\n')}`)
  return lanes
}

function validateComposedReport(report, parsedCatalog, pluginVersion) {
  const laneProblems = laneCoverage(report.commands).problems
  if (laneProblems.length > 0) throw new Error(`the composed commands do not cover every blocking lane:\n${laneProblems.join('\n')}`)
  const structure = releaseEvidenceProblems({
    report,
    catalog: parsedCatalog,
    packageVersion: pluginVersion,
    mode: 'structure',
  })
  if (structure.length > 0) throw new Error(`the composed report is not valid:\n${structure.join('\n')}`)
}

function exportEvidence(cwd, path, bytes) {
  const target = outputPath(cwd, path)
  mkdirSync(dirname(target), { recursive: true })
  durableWrite(outputPath(cwd, path), bytes)
}

async function replay(cwd, runId, outPath, official, log, ledger) {
  const digest = await catalogDigestOf(cwd)
  return replayEvidence({
    cwd, ledgerPath: join(cwd, '.dsh-cowork/gates', runId + '.json'), ledger, log,
    verify: (published, source) => verifyStagedEvidence(cwd, runId, ledger.publication?.previous?.sha256 ?? null, digest, published, source),
    output: official ? null : bytes => exportEvidence(cwd, outPath, bytes),
  })
}

/**
 * Read the run, validate it, compose the report, validate its structure, and
 * write it. A matrix whose floor and latest rows name one binary is printed as a
 * `WARNING` line: the report is still valid, but it is not dual-version evidence
 * (KI-95).
 *
 * @param {object} input
 * @param {string} [input.cwd] Repository root.
 * @param {string} input.runId Run id written by `evidence:record`.
 * @param {string} [input.outPath] Report destination, repo-relative.
 * @param {object|null} [input.catalog] Parsed catalog; defaults to the repository's.
 * @param {Function} [input.pack] Packed artifact provider (tests inject one).
 * @param {Function} [input.hostVersion] DSH version provider (tests inject one).
 * @param {Function} [input.catalogDigest] Catalog digest provider (tests inject one).
 * @param {(message: string) => void} [input.log] Progress sink.
 * @returns {Promise<object>} The composed report.
 * @throws {Error} on a missing/failed/stale lane, dirty worktree, or invalid structure.
 */
export async function composeReleaseEvidence({
  cwd = REPO_ROOT,
  runId,
  outPath = EVIDENCE_PATH,
  catalog = null,
  pack = packArtifact,
  hostVersion = dshVersion,
  catalogDigest = catalogDigestOf,
  log = (message) => console.log(message),
  checkRun = false,
} = {}) {
  const { previous, official, staging } = evidenceTarget(cwd, runId, outPath)
  const ledger = publicationLedger(cwd, runId, catalog, checkRun, official, staging)
  if (ledger && (ledger.publication || official)) return replay(cwd, runId, outPath, official, log, ledger)
  const parsedCatalog = catalog ?? readJson(cwd, 'tests/acceptance/invariants.json')
  const lanes = loadRecordLanes(cwd, runId, parsedCatalog)
  const release = readBuildReceipt(cwd, runId, 'release-build')
  const identity = await releaseIdentity(cwd, {
    pack: () => pack(cwd, { packageRoot: release.packageRoot }), hostVersion, catalogDigest,
  })
  if (identity.artifactSha256 !== release.record.tarballSha256) throw new Error('release tarball does not match its build record')
  if (identity.dshVersion !== latestVersion(lanes)) throw new Error('latest host version mismatch')
  Object.assign(identity, buildEvidence(cwd, runId, lanes))
  const report = composeReport({ catalog: parsedCatalog, lanes, identity })
  validateComposedReport(report, parsedCatalog, identity.pluginVersion)
  await writeComposition({ cwd, runId, outPath, previous, staging, lanes, report, ledger })
  log(staging ? `STAGED ${runId}` : `RECORDED ${outPath}`)
  log(`  head ${report.headSha}; ${String(report.checks.length)} checks, ${String(report.reproductions.length)} reproductions; summary ${JSON.stringify(report.summary.invariants)}`)
  for (const warning of hostMatrixWarnings(report.hosts)) log(`WARNING ${warning}`)
  return report
}

function publicationLedger(cwd, runId, catalog, checkRun, official, staging) {
  if (staging) return null
  if (!checkRun) {
    if (official) throw new Error('official evidence requires a completed record run')
    return null
  }
  if (!existsSync(join(cwd, '.dsh-cowork/gates', runId + '.json'))) {
    loadRecordLanes(cwd, runId, catalog ?? readJson(cwd, 'tests/acceptance/invariants.json'))
    throw new Error('evidence:compose needs a completed record run')
  }
  return readCompletedLedger(cwd, runId)
}

async function writeComposition({ cwd, runId, outPath, previous, staging, lanes, report, ledger }) {
  await withBuildLock(cwd, () => {
    const current = staging ? evidenceSnapshot(cwd)?.sha256 ?? null : fileDigest(outputPath(cwd, outPath))
    if (current !== previous) throw new Error('evidence target changed')
    assertCurrentInputs(cwd, runId, lanes, report)
    if (staging) return stageEvidence(cwd, report, previous)
    if (ledger) {
      readCompletedLedger(cwd, runId, ledger)
      assertPublicationSources(ledger, report)
    }
    exportEvidence(cwd, outPath, JSON.stringify(report, null, 2) + '\n')
  })
}

function assertCurrentInputs(cwd, runId, lanes, report) {
  const freshLanes = readLaneResults({ cwd, runId })
  const fresh = buildEvidence(cwd, runId, freshLanes)
  if (JSON.stringify(fresh.buildChecks) !== JSON.stringify(report.buildChecks)
      || JSON.stringify([...freshLanes]) !== JSON.stringify([...lanes])
      || gitHeadSha(cwd) !== report.headSha || gitDiffSha256(cwd) !== report.diffSha256 || gitPorcelain(cwd).length > 0) {
    throw new Error('record inputs changed before evidence publication')
  }
}

function composingCurrentRun(runId) {
  const env = process.env
  if (env.DSH_GATE_MODE !== 'record') return false
  if (env.DSH_GATE_ID !== 'evidence-compose' || env.DSH_GATE_RUN !== runId) throw new Error('invalid record composition environment')
  return true
}

async function main() {
  const { values } = parseArgs({
    options: {
      run: { type: 'string' },
      out: { type: 'string', default: EVIDENCE_PATH },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: npm run evidence:compose -- --run <runId> [--out <path>]')
    return
  }
  if (values.run === undefined || values.run.trim() === '') throw new Error('missing required --run <runId>')
  await composeReleaseEvidence({ cwd: REPO_ROOT, runId: values.run, outPath: values.out, checkRun: true })
}

runScript(import.meta.url, main, 'evidence-compose')
