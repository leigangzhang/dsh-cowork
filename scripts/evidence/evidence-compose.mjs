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
 * `lib/` artifact; the required lanes must all agree on it.
 *
 * Usage:
 *   npm run evidence:compose -- --run <runId> [--out <path>]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { evidenceSummary, releaseEvidenceProblems } from '../../tools/invariant-evidence.mjs'
import { catalogSha256 } from '../../tests/e2e/support/catalog.mjs'
import { runScript, sha256 } from './cli-support.mjs'
import { gitBaseSha, gitDiffSha256, gitHeadSha, gitPorcelain } from './git-state.mjs'
import { laneResultProblems, readLaneResults } from './lane-result.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root, used when the CLI is invoked without an explicit cwd. */
export const REPO_ROOT = resolve(here, '../..')

/** The committed release evidence the compose writes by default. */
export const EVIDENCE_PATH = 'tests/acceptance/evidence/release.json'

/** The command the recorded report names as its producer. */
export const REPORT_COMMAND = 'npm run evidence:record'

/** The blocking release lanes every record run must produce. */
export const REQUIRED_LANES = Object.freeze(['build', 'unit', 'e2e', 'browser', 'live', 'budget', 'negative', 'reproduction'])

/** The lane the transcript capture writes when the catalog has transcript checks. */
const TRANSCRIPT_LANE = 'transcripts'

/** Upper bound for `npm pack`. */
const PACK_TIMEOUT_MS = 300_000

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
  if (passingChecks(catalog).some(({ check }) => check.lane === 'transcript')) lanes.push(TRANSCRIPT_LANE)
  return lanes
}

/**
 * Fail before packing when the local build output is missing.
 *
 * @param {string} cwd Repository root.
 * @returns {void}
 */
function assertBuilt(cwd) {
  for (const path of ['lib/index.js', 'lib/client.js']) {
    if (!existsSync(join(cwd, path))) throw new Error(`${path} is missing; run \`npm run build\` before recording evidence`)
  }
}

/**
 * Pack the current tree into `directory` and return the tarball name.
 *
 * @param {string} cwd Repository root.
 * @param {string} directory Pack destination, also the private npm cache.
 * @returns {string} Tarball file name.
 */
function packTarball(cwd, directory) {
  const result = spawnSync('npm', [
    'pack',
    '--ignore-scripts',
    '--cache',
    join(directory, 'cache'),
    '--pack-destination',
    directory,
  ], {
    cwd,
    encoding: 'utf8',
    timeout: PACK_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
  })
  if (result.status !== 0) throw new Error(`npm pack failed: ${String(result.stderr).slice(-2000)}`)
  const name = result.stdout.trim().split('\n').filter(Boolean).pop()
  if (name === undefined) throw new Error('npm pack printed no tarball name')
  return name
}

/**
 * Pack the current tree and return the tarball digest.
 *
 * @param {string} cwd Repository root.
 * @returns {{ artifactSha256: string, tarball: string }} Packed artifact identity.
 */
export function packArtifact(cwd) {
  assertBuilt(cwd)
  const directory = mkdtempSync(join(tmpdir(), 'cowork-pack-'))
  try {
    const name = packTarball(cwd, directory)
    return { artifactSha256: sha256(readFileSync(join(directory, name))), tarball: name }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * The installed DSH version.
 *
 * @returns {string} `dsh --version` output.
 */
export function dshVersion() {
  const command = process.env.DSH_BIN ?? 'dsh'
  const result = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 15_000 })
  if (result.status !== 0) throw new Error(`'${command} --version' is unavailable; release evidence needs a tested host`)
  return result.stdout.trim()
}

/** The `tests/e2e` catalog digest, as the release report records it. */
async function catalogDigestOf(cwd) {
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
  const problems = []
  const identities = []
  for (const gateId of required) {
    const lane = lanes.get(gateId)
    if (lane === undefined) {
      problems.push(`lane result ${gateId}.json is missing under .dsh-cowork/lanes/${runId}; run the ${gateId} channel through npm run evidence:record`)
      continue
    }
    for (const problem of laneResultProblems(lane, { gateId, runId })) problems.push(`lane ${gateId}: ${problem}`)
    if (lane?.command?.exitCode !== 0) problems.push(`lane ${gateId}: the recorded command exited ${String(lane?.command?.exitCode)}`)
    const commands = lane?.results?.commands
    if (Array.isArray(commands)) {
      commands.forEach((command, index) => {
        if (command?.exitCode !== 0) problems.push(`lane ${gateId}: results.commands[${index}] exited ${String(command?.exitCode)}`)
      })
    }
    const identity = lane?.identity
    if (identity === null || typeof identity !== 'object') continue
    if (identity.artifactSha256 === null) problems.push(`lane ${gateId}: no built lib/ artifact was recorded; run npm run build before recording`)
    identities.push({ gateId, identity })
  }
  if (identities.length > 0) {
    const first = identities[0]
    for (const { gateId, identity } of identities.slice(1)) {
      for (const field of ['headSha', 'diffSha256', 'artifactSha256']) {
        if (identity[field] !== first.identity[field]) {
          problems.push(`lane ${gateId}: identity.${field} does not match lane ${first.gateId}; rerun both lanes on one tree and build`)
        }
      }
    }
  }
  if (cwd !== undefined) {
    const head = gitHeadSha(cwd)
    const diff = gitDiffSha256(cwd)
    const porcelain = gitPorcelain(cwd)
    if (porcelain.length > 0) problems.push('the worktree is dirty; commit the tested tree before composing release evidence')
    for (const { gateId, identity } of identities) {
      if (identity.headSha !== head) problems.push(`lane ${gateId}: measured HEAD ${String(identity.headSha)} is not the current HEAD ${head}; rerun the lane`)
      if (identity.diffSha256 !== diff) problems.push(`lane ${gateId}: measured diff does not match the current worktree diff; rerun the lane`)
    }
  }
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

/**
 * The measured unit rows for the passing unit/seam checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {object} lane Unit lane result.
 * @returns {Map<string, {passed: boolean, evidence: string}>} Rows by check id.
 */
function unitResults(passing, lane) {
  const tests = lane?.results?.tests
  if (tests === null || typeof tests !== 'object' || Array.isArray(tests)) throw new Error('lane unit: results.tests must be an object')
  const results = new Map()
  for (const { check } of passing.filter((entry) => entry.check.lane === 'unit' || entry.check.lane === 'seam')) {
    for (const ref of check.evidence) {
      const { file, name } = unitRefParts(ref)
      const statuses = tests[file]
      if (statuses === undefined || typeof statuses !== 'object') throw new Error(`${check.id}: the unit lane did not run ${file}`)
      const passed = statuses[name]
      if (passed === undefined) throw new Error(`${check.id}: the unit lane did not run ${JSON.stringify(name)} in ${file}`)
      results.set(check.id, { passed, evidence: `${file}#${name} ran in the measured ${check.lane} lane` })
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

/**
 * The command list in the recorded order: measurement build, unit evidence,
 * keyless E2E, transcripts (when run), browser, live, budget, negative
 * controls, reproductions, release build.
 *
 * @param {Map<string, object>} lanes Lane results by gate id.
 * @returns {object[]} Command records.
 */
function commandsFromLanes(lanes) {
  const build = lanes.get('build')?.results?.commands
  if (!Array.isArray(build) || build.length !== 2) {
    throw new Error('lane build: results.commands must record the measurement build and the release build')
  }
  const group = (gateId) => {
    const commands = lanes.get(gateId)?.results?.commands ?? []
    if (!Array.isArray(commands)) throw new Error(`lane ${gateId}: results.commands must be an array`)
    return commands
  }
  const transcripts = lanes.has(TRANSCRIPT_LANE) ? group(TRANSCRIPT_LANE) : []
  return [
    build[0],
    ...group('unit'),
    ...group('e2e'),
    ...transcripts,
    ...group('browser'),
    ...group('live'),
    ...group('budget'),
    ...group('negative'),
    ...group('reproduction'),
    build[1],
  ]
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
  const lane = (gateId) => {
    const result = lanes.get(gateId)
    if (result === undefined) throw new Error(`lane result ${gateId}.json is missing`)
    return result
  }
  const controls = new Map((lane('negative').results.controls ?? []).map((control) => [control.id, control]))
  const reproductions = new Map((lane('reproduction').results.reproductions ?? []).map((row) => [row.id, row]))
  const measured = {
    units: unitResults(passing, lane('unit')),
    e2e: e2eResults(passing, lane('e2e')),
    browser: browserResults(passing, lane('browser')),
    transcripts: transcriptResults(passing, lanes.get(TRANSCRIPT_LANE)),
    live: liveResults(passing, lane('live').results.live),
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
    formatVersion: 1,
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
    nodeVersion: identity.nodeVersion,
    commands: commandsFromLanes(lanes),
    checks,
    reproductions: reproductionRows,
    live: lane('live').results.live,
    budgets: lane('budget').results.budgets,
    notRun: [],
  }
  return { ...draft, summary: evidenceSummary(catalog, draft) }
}

/**
 * Read the run, validate it, compose the report, validate its structure, and
 * write it.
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
} = {}) {
  if (typeof runId !== 'string' || runId.trim() === '') throw new Error('evidence:compose needs --run <runId>')
  const parsedCatalog = catalog ?? readJson(cwd, 'tests/acceptance/invariants.json')
  const required = requiredLanes(parsedCatalog)
  const lanes = readLaneResults({ cwd, runId })
  const problems = laneRunProblems({ lanes, runId, required, cwd })
  if (problems.length > 0) throw new Error(`run ${runId} is not composable:\n${problems.join('\n')}`)
  const identity = await releaseIdentity(cwd, { pack, hostVersion, catalogDigest })
  const report = composeReport({ catalog: parsedCatalog, lanes, identity })
  const structure = releaseEvidenceProblems({
    report,
    catalog: parsedCatalog,
    packageVersion: identity.pluginVersion,
    mode: 'structure',
  })
  if (structure.length > 0) throw new Error(`the composed report is not valid:\n${structure.join('\n')}`)
  const target = resolve(cwd, outPath)
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.tmp-${String(process.pid)}`
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  renameSync(temporary, target)
  log(`RECORDED ${outPath}`)
  log(`  head ${report.headSha}; ${String(report.checks.length)} checks, ${String(report.reproductions.length)} reproductions; summary ${JSON.stringify(report.summary.invariants)}`)
  return report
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
  await composeReleaseEvidence({ cwd: REPO_ROOT, runId: values.run, outPath: values.out })
}

runScript(import.meta.url, main, 'evidence-compose')
