#!/usr/bin/env node
/**
 * Merge the two coverage lanes from their existing reports.
 *
 * `npm run evidence:coverage-merge` reads the selected unit LCOV and JSON
 * and the selected browser LCOV and JSON (the
 * browser lane), refuses reports whose artifact identities disagree or whose
 * worktree identity is stale, applies the layered gate
 * (`runCoverageCheck` with the browser lane required), and writes
 * `coverage/layered.json`. It never reruns a lane or rebuilds `lib/`.
 *
 * The layered runner (`npm run coverage:layered -- --base <ref>`) runs the
 * build and both lanes against one `COVERAGE_GATE_ARTIFACT`, then calls this
 * merge with that identity. A standalone merge compares the worktree identity
 * each lane recorded; a pair that carries only one side of a layered identity is
 * rejected because neither report can prove it measured the same tree.
 *
 * Usage:
 *   npm run evidence:coverage-merge [-- --base <verified-base>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { runCoverageCheck } from './coverage-check.mjs'
import { runScript } from './cli-support.mjs'
import { beginCoverage, coverageSources, exportCoverage, finishCoverage, publishStandalone, readCoverage, UNIT, BROWSER, LAYER } from '../../tools/gates/coverage-bundle.mjs'
import { assertBrowserBuild, durableWrite, verifyBuildRecord } from './build-record.mjs'
import { gitState } from './identity.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root, used when the CLI is invoked without an explicit cwd. */
export const REPO_ROOT = resolve(here, '../..')

/** The report written by the merge; gitignored. */
export const LAYERED_REPORT = 'coverage/layered.json'

/** The build step the layered runner owns; recorded in the report for context. */
export const BUILD = Object.freeze({ command: 'npm run build' })

/** The four report files the merge reads. */
export const COVERAGE_INPUTS = Object.freeze({
  unitReport: 'coverage/unit.lcov',
  unitMeta: 'coverage/unit.json',
  browserClient: 'coverage/client.json',
  browserLcov: 'coverage/browser.lcov',
})

/** The command each lane needs before its sidecar can exist. */
const LANE_COMMAND = Object.freeze({
  unitMeta: 'npm run test:unit',
  browserClient: 'npm run test:browser',
})

/**
 * Read one coverage JSON sidecar, collecting a missing report as a failure.
 *
 * @param {string} cwd Repository root.
 * @param {string} rel Repo-relative path.
 * @param {string[]} failures Failure sink.
 * @returns {object|null} Parsed value.
 */
function readSidecar(cwd, rel, failures) {
  const path = resolve(cwd, rel)
  if (!existsSync(path)) {
    failures.push(`${rel} is missing; run ${LANE_COMMAND[rel] ?? 'the owning lane'}`)
    return null
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    failures.push(`${rel} is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
}

/**
 * Problems when an identity disagrees with the layered artifact the caller owns.
 *
 * @param {object|null} unitGate Unit lane gate artifact.
 * @param {object|null} browserGate Browser lane gate artifact.
 * @param {object} expectedArtifact Layered identity.
 * @returns {string[]} One message per mismatching lane.
 */
function layeredIdentityProblems(unitGate, browserGate, expectedArtifact) {
  const rows = [
    ['unit', unitGate],
    ['browser', browserGate],
  ]
  return rows
    .filter(([, gate]) => !isDeepStrictEqual(gate, expectedArtifact))
    .map(([lane]) => `${lane} lane artifact identity does not match the layered run`)
}

/**
 * The problem when exactly one lane carries a layered identity.
 *
 * @param {object|null} unitGate Unit lane gate artifact.
 * @param {object|null} browserGate Browser lane gate artifact.
 * @returns {string|null} Problem text, or null when the pair is consistent.
 */
function oneSidedIdentityProblem(unitGate, browserGate) {
  if ((unitGate === null) === (browserGate === null)) return null
  return 'the coverage lanes did not measure one artifact identity; rerun both through npm run coverage:layered'
}

/**
 * Problems when both lanes carry a layered identity.
 *
 * @param {object} unitGate Unit lane gate artifact.
 * @param {object|null} browserGate Browser lane gate artifact.
 * @returns {string[]} One message when they differ.
 */
function sharedIdentityProblems(unitGate, browserGate) {
  if (isDeepStrictEqual(unitGate, browserGate)) return []
  return ['unit lane and browser lane artifact identities differ; rerun npm run coverage:layered']
}

/** The recorded porcelain list, or an empty list for an older sidecar. */
function gitStatusOf(artifact) {
  if (Array.isArray(artifact.gitStatus)) return artifact.gitStatus
  return []
}

/**
 * The missing-identity problem for one lane sidecar.
 *
 * @param {string} label Sidecar path.
 * @param {object|undefined} artifact Recorded worktree identity.
 * @param {string} command Command that rewrites it.
 * @returns {string[]} One problem when absent.
 */
function missingWorktreeIdentityProblems(unitArtifact, browserArtifact) {
  const rows = [
    ['coverage/unit.json', unitArtifact, 'npm run test:unit'],
    ['coverage/client.json', browserArtifact, 'npm run test:browser'],
  ]
  return rows
    .filter(([, artifact]) => artifact === null || artifact === undefined)
    .map(([label, , command]) => `${label} carries no worktree identity; rerun ${command}`)
}

/**
 * Problems when both lanes recorded a worktree identity that disagrees.
 *
 * @param {object} unitArtifact Unit lane worktree identity.
 * @param {object} browserArtifact Browser lane worktree identity.
 * @returns {string[]} One problem when HEAD or porcelain disagree.
 */
function worktreeAgreementProblems(unitArtifact, browserArtifact) {
  if (unitArtifact.head !== browserArtifact.head) return ['unit lane and browser lane measured different HEADs; rerun both lanes on one tree']
  if (JSON.stringify(gitStatusOf(unitArtifact)) !== JSON.stringify(gitStatusOf(browserArtifact))) {
    return ['unit lane and browser lane measured different worktrees; rerun both lanes on one tree']
  }
  return []
}

/**
 * Problems when neither lane carries a layered identity: the recorded worktree
 * states must agree.
 *
 * @param {object|undefined} unitArtifact Unit lane worktree identity.
 * @param {object|undefined} browserArtifact Browser lane worktree identity.
 * @returns {string[]} Missing-identity and disagreement problems.
 */
function worktreeIdentityProblems(unitArtifact, browserArtifact) {
  const missing = missingWorktreeIdentityProblems(unitArtifact, browserArtifact)
  if (missing.length > 0) return missing
  return worktreeAgreementProblems(unitArtifact, browserArtifact)
}

/**
 * Problems with the identity the two lane reports carry.
 *
 * @param {object} input
 * @param {object|null} input.unitMeta Parsed `coverage/unit.json`.
 * @param {object|null} input.browserClient Parsed `coverage/client.json`.
 * @param {object|null} [input.expectedArtifact] Layered identity the caller owns.
 * @returns {string[]} One message per problem.
 */
export function laneIdentityProblems({ unitMeta, browserClient, expectedArtifact = null }) {
  const unitGate = unitMeta?.gateArtifact ?? null
  const browserGate = browserClient?.artifact?.gateArtifact ?? null
  if (expectedArtifact !== null) return layeredIdentityProblems(unitGate, browserGate, expectedArtifact)
  const oneSided = oneSidedIdentityProblem(unitGate, browserGate)
  if (oneSided !== null) return [oneSided]
  if (unitGate === null) return worktreeIdentityProblems(unitMeta?.artifact, browserClient?.artifact)
  return sharedIdentityProblems(unitGate, browserGate)
}

/**
 * Problems when the browser report predates the live worktree.
 *
 * @param {object|null} browserClient Parsed `coverage/client.json`.
 * @param {{head: string, gitStatus: string[]}} current Live worktree identity.
 * @returns {string[]} One message when stale.
 */
function browserFreshnessProblems(browserClient, current) {
  const artifact = browserClient?.artifact
  if (artifact === null || artifact === undefined) return []
  if (artifact.head === current.head && JSON.stringify(artifact.gitStatus ?? []) === JSON.stringify(current.gitStatus)) return []
  return ['coverage/client.json is stale; rerun npm run test:browser on the current tree']
}

function ownerTotals(files, lane) {
  const owned = files.filter((file) => file.lane === lane && file.lines !== undefined)
  const total = owned.reduce((sum, file) => sum + file.lines.total, 0)
  const covered = owned.reduce((sum, file) => sum + file.lines.covered, 0)
  return { files: owned.length, total, covered }
}

function unitLane(unitMeta, check) {
  return {
    report: COVERAGE_INPUTS.unitReport,
    meta: COVERAGE_INPUTS.unitMeta,
    testFiles: unitMeta?.testFiles ?? 0,
    durationMs: unitMeta?.durationMs ?? 0,
    totals: ownerTotals(check.files, 'unit'),
  }
}

function browserLane(browserClient) {
  const client = browserClient ?? {}
  return {
    client: COVERAGE_INPUTS.browserClient,
    lcov: COVERAGE_INPUTS.browserLcov,
    artifact: client.artifact ?? null,
    summary: client.summary ?? null,
  }
}

function policy(check) {
  return {
    line: 'per-file 100, or the reviewed uncovered-line baseline',
    branch: 'recorded in the reviewed baseline; not yet blocking',
    function: 'recorded in the reviewed baseline; not yet blocking',
    browser: check.browser?.floors ?? 'observational',
    ownership: 'exclusive: each file is judged by its owner lane only',
  }
}

/**
 * Compose the layered report from lane sidecars and the gate verdict.
 *
 * @param {object} input
 * @param {object|null} input.artifact Artifact identity the report answers for.
 * @param {object|null} input.unitMeta Parsed `coverage/unit.json`.
 * @param {object|null} input.browserClient Parsed `coverage/client.json`.
 * @param {object} input.check Result of {@link runCoverageCheck}.
 * @returns {object} Layered report.
 */
export function buildLayeredReport({ artifact, unitMeta, browserClient, check }) {
  return {
    formatVersion: 1,
    artifact,
    lanes: { unit: unitLane(unitMeta, check), browser: browserLane(browserClient) },
    build: { ...BUILD, ok: true },
    policy: policy(check),
    files: check.files,
    ok: check.ok,
    failures: check.failures,
  }
}

/**
 * Write the layered report under `cwd`; the path is gitignored.
 *
 * @param {string} cwd Repository root.
 * @param {object} report Layered report.
 * @returns {void}
 */
export function writeLayeredReport(cwd, report) {
  mkdirSync(resolve(cwd, 'coverage'), { recursive: true })
  writeFileSync(resolve(cwd, LAYERED_REPORT), `${JSON.stringify(report, null, 2)}\n`)
}

/**
 * Print the coverage totals and the report location.
 *
 * @param {object} report Layered report.
 * @returns {void}
 */
export function printLayeredSummary(report) {
  const counted = report.files.filter((file) => file.status !== 'blocked')
  const lines = counted.reduce((total, file) => total + (file.lines?.total ?? 0), 0)
  const covered = counted.reduce((total, file) => total + (file.lines?.covered ?? 0), 0)
  const percent = lines === 0 ? '100.00' : ((covered / lines) * 100).toFixed(2)
  console.log(`layered coverage: ${counted.length} counted files, line ${percent}% (${String(covered)}/${String(lines)})`)
  console.log(`layered coverage: report ${LAYERED_REPORT}`)
}

/**
 * Merge the existing lane reports and write `coverage/layered.json`.
 *
 * @param {object} [input]
 * @param {string} [input.cwd] Repository root.
 * @param {object|null} [input.expectedArtifact] Layered identity the caller owns.
 * @param {object|null} [input.currentWorktree] Live worktree identity; tests inject it for a fixture tree.
 * @param {object} [input.checkOptions] Extra `runCoverageCheck` options (fixture overrides).
 * @returns {{ok: boolean, failures: string[], check: object|null, report: object|null}} Merge verdict.
 */
export function boundView(bundle, artifact) {
  const meta = structuredClone(bundle.meta)
  const reused = bundle.manifest.origin !== null
  if (reused) {
    meta.artifact.head = bundle.manifest.identity.headSha
    meta.artifact.gitStatus = bundle.manifest.identity.porcelain
    meta.artifact.dirty = false
    if (bundle.ref.gateId === BROWSER) {
      meta.artifact.originalGeneration = meta.artifact.build.generation
      meta.artifact.build.generation = verifyBuildRecord(bundle.cwd, 'measurement').record.generation
    }
  }
  if (!artifact) return meta
  const holder = bundle.ref.gateId === UNIT ? meta : meta.artifact
  if (!reused && holder.gateArtifact && !isDeepStrictEqual(holder.gateArtifact, artifact)) {
    throw new Error('coverage lane already bound to a different artifact')
  }
  holder.gateArtifact = artifact
  return meta
}

export function checkedViews({ cwd, expectedArtifact, currentWorktree, unit, browser, scheduled }) {
  const failures = []
  if (unit && browser && !scheduled) {
    const problem = oneSidedIdentityProblem(unit.meta.gateArtifact ?? null, browser.meta.artifact.gateArtifact ?? null)
    if (problem) return { failures: [problem] }
  }
  const unitMeta = unit ? boundView(unit, expectedArtifact) : readSidecar(cwd, COVERAGE_INPUTS.unitMeta, failures)
  const browserClient = browser ? boundView(browser, expectedArtifact) : readSidecar(cwd, COVERAGE_INPUTS.browserClient, failures)
  if (failures.length > 0) return { failures }
  failures.push(...laneIdentityProblems({ unitMeta, browserClient, expectedArtifact }))
  try {
    assertBrowserBuild(browserClient.artifact, verifyBuildRecord(cwd, 'measurement'))
  } catch (error) {
    failures.push(`coverage/client.json: ${error.message}`)
  }
  const current = currentWorktree ?? gitState(cwd)
  failures.push(...browserFreshnessProblems(browserClient, current))
  if (failures.length > 0) return { failures }
  return { unitMeta, browserClient, failures }
}

export function independentViews(cwd, sources, expectedArtifact) {
  const unit = readCoverage(cwd, sources[UNIT])
  const browser = readCoverage(cwd, sources[BROWSER])
  let artifact = expectedArtifact
  if (sources[LAYER]) {
    const layer = readCoverage(cwd, sources[LAYER])
    const pair = { [UNIT]: unit.ref, [BROWSER]: browser.ref }
    if (!isDeepStrictEqual(layer.meta.sources, pair)) throw new Error('coverage layer sources changed')
    if (artifact && !isDeepStrictEqual(layer.meta.artifact, artifact)) throw new Error('coverage layer artifact mismatch')
    artifact = layer.meta.artifact
  } else if (artifact || unit.meta.gateArtifact || browser.meta.artifact.gateArtifact) {
    throw new Error('missing committed coverage layer')
  }
  const { failures, unitMeta, browserClient } = checkedViews({ cwd, expectedArtifact: artifact, unit, browser })
  if (failures.length) throw new Error(failures.join('\n'))
  return { unit, browser, unitMeta, browserClient }
}

export function mergeCoverage({ cwd = REPO_ROOT, expectedArtifact = null, currentWorktree = null, checkOptions = {}, unit, browser, scheduled = false } = {}) {
  const { failures, unitMeta, browserClient } = checkedViews({ cwd, expectedArtifact, currentWorktree, unit, browser, scheduled })
  if (failures.length > 0) return { ok: false, failures, check: null, report: null }
  const check = runCoverageCheck({ cwd, requireBrowser: true, expectedArtifact, currentWorktree, ...checkOptions,
    ...(unit && browser ? { reports: { unit, browser, unitMeta, browserClient } } : {}),
  })
  const report = buildLayeredReport({
    artifact: expectedArtifact ?? (unitMeta?.gateArtifact ?? unitMeta?.artifact ?? null),
    unitMeta,
    browserClient,
    check,
  })
  if (!unit) writeLayeredReport(cwd, report)
  printLayeredSummary(report)
  return { ok: check.ok, failures: check.failures, check, report }
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help) {
    console.log('usage: npm run evidence:coverage-merge [-- --base <verified-base>]')
    return
  }
  let expectedArtifact = null
  if (values.base !== undefined && values.base.trim() !== '') {
    const { collectGateArtifact } = await import('../review/gate-artifact.mjs')
    expectedArtifact = collectGateArtifact(['--base', values.base], REPO_ROOT)
  }
  const attempt = beginCoverage(REPO_ROOT, LAYER)
  const sources = coverageSources(REPO_ROOT, process.env, [UNIT, BROWSER])
  const unit = readCoverage(REPO_ROOT, sources[UNIT])
  const browser = readCoverage(REPO_ROOT, sources[BROWSER])
  const result = mergeCoverage({ cwd: REPO_ROOT, expectedArtifact, unit, browser })
  if (result.ok) {
    const report = { ...result.report, sources }
    durableWrite(join(attempt.dir, 'layered.json'), JSON.stringify(report) + '\n')
    const layer = finishCoverage(attempt, sources)
    exportCoverage(REPO_ROOT, layer)
    await publishStandalone(REPO_ROOT, [layer.ref])
  } else if (result.report) writeLayeredReport(REPO_ROOT, result.report)
  for (const failure of result.failures) console.error(`coverage: ${failure}`)
  if (!result.ok) process.exitCode = 1
}

runScript(import.meta.url, main, 'coverage-merge')
