#!/usr/bin/env node
/**
 * Layered coverage evidence: run both lanes against one artifact identity.
 *
 * Usage:
 *   npm run coverage:layered -- --base <verified-base>
 *   DSH_COVERAGE_MERGE_ONLY=1 npm run coverage:layered -- --base <verified-base>
 *
 * The unit lane runs every test file in its own process. The browser lane packs
 * the current `lib/`, boots a temporary DSH host, drives Chromium, and maps the
 * served combo source map back to client sources. Both lanes receive the same
 * gate artifact (HEAD, base, binary diff SHA-256, porcelain) and write it into
 * their sidecars. The merge step then reads those sidecars, refuses a missing or
 * mismatched identity, applies the layered gate, and writes
 * `coverage/layered.json`; `npm run evidence:coverage-merge` runs the same merge over
 * reports another run produced.
 *
 * `DSH_COVERAGE_MERGE_ONLY=1` is the heavy runner's mode: the `browser` gate has
 * already produced `coverage/client.json` and the unit lane came from the CI
 * artifact (or a local fallback run), so this process only merges the two
 * standalone lanes. It rebuilds nothing and reruns neither lane; the merge
 * still refuses disagreeing worktree identities, a stale browser report, or a
 * missing lane report.
 *
 * The browser lane is strict here: a missing `dsh`, Chromium, or Playwright is a
 * failure, never a skip that could be mistaken for a green layered gate.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { collectGateArtifact } from '../review/gate-artifact.mjs'
import { runScript, failureTail } from '../evidence/cli-support.mjs'
import { buildLayeredReport, mergeCoverage, printLayeredSummary, writeLayeredReport } from '../evidence/coverage-merge.mjs'
import { runCoverageCheck } from '../evidence/coverage-check.mjs'
import { REPO_ROOT, resolveJobs, runUnitCoverage } from './test-coverage.mjs'

const BROWSER_TIMEOUT_MS = 15 * 60_000
const MAX_BUFFER = 64 * 1024 * 1024
const BUILD_TIMEOUT_MS = 5 * 60_000
/** Environment flag that turns the heavy aggregate's layered gate into a merge. */
export const MERGE_ONLY_ENV = 'DSH_COVERAGE_MERGE_ONLY'
/** Lane sidecars a merge-only run adopts and binds to the layered identity. */
const MERGE_ONLY_LANES = Object.freeze([
  Object.freeze({ rel: 'coverage/unit.json', lcov: 'coverage/unit.lcov', lane: 'unit' }),
  Object.freeze({ rel: 'coverage/client.json', lcov: 'coverage/browser.lcov', lane: 'browser' }),
])

/**
 * Whether the caller asked for the merge-only heavy mode.
 *
 * @param {object} environment Environment to read.
 * @returns {boolean} True when only an existing pair of lane reports may merge.
 */
export function mergeOnlyRequested(environment = process.env) {
  return environment[MERGE_ONLY_ENV] === '1'
}

/**
 * Bind one standalone lane sidecar to the layered artifact.
 *
 * The heavy aggregate runs the browser lane as its own gate and takes the unit
 * lane from the CI artifact (or a local fallback), so neither sidecar carries
 * the layered identity. Before rebinding, the recorded HEAD and porcelain must
 * equal the artifact the merge is about to claim; a lane that already carries a
 * different identity is refused instead of being overwritten.
 *
 * @param {{cwd: string, rel: string, lane: 'unit'|'browser', artifact: object}} input Sidecar and identity.
 * @returns {object} The rewritten sidecar.
 * @throws {Error} When the sidecar is missing, was measured elsewhere, or is already bound elsewhere.
 */
export function bindStandaloneLane({ cwd, rel, lane, artifact }) {
  const path = resolve(cwd, rel)
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new Error(`${rel} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  const recorded = parsed.artifact
  if (recorded === null || typeof recorded !== 'object') throw new Error(`${rel} carries no worktree identity`)
  if (recorded.head !== artifact.resolved.headSha) {
    throw new Error(`${rel} was measured at ${String(recorded.head)}, not the layered head ${artifact.resolved.headSha}`)
  }
  if (!isDeepStrictEqual(recorded.gitStatus ?? [], artifact.porcelain)) {
    throw new Error(`${rel} was measured on a different worktree than the layered identity`)
  }
  const bound = lane === 'unit' ? parsed.gateArtifact : parsed.artifact?.gateArtifact
  if (bound !== undefined && bound !== null) throw new Error(`${rel} already carries a layered identity`)
  if (lane === 'unit') parsed.gateArtifact = artifact
  else parsed.artifact = { ...parsed.artifact, gateArtifact: artifact }
  writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`)
  return parsed
}

/**
 * Refuse a merge-only run unless both lanes produced a non-empty report.
 *
 * @param {string} cwd Repository root.
 * @returns {void}
 * @throws {Error} When a report file is missing or empty.
 */
function requireMergeOnlyReports(cwd) {
  for (const lane of MERGE_ONLY_LANES) {
    const lcov = resolve(cwd, lane.lcov)
    if (!existsSync(lcov) || statSync(lcov).size === 0) {
      throw new Error(`${lane.lcov} is missing or empty; run the ${lane.lane} lane before the merge-only layered gate`)
    }
  }
}

function requireBase(values) {
  if (values.base === undefined || values.base.trim() === '') {
    throw new Error('missing required --base <verified-base>')
  }
  return values.base
}

/** Rebuild `lib/` so the browser lane measures the current source, not a stale artifact. */
function runBuild() {
  const result = spawnSync('bash', ['scripts/build/build.sh'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: BUILD_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    // The browser lane maps its coverage through lib/client.js.map; the default
    // build omits source maps unless this measurement build asks for them.
    env: { ...process.env, DSH_COWORK_SOURCEMAP: '1', DSH_COWORK_COVERAGE: '1' },
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`build failed (exit ${String(result.status)})\n${failureTail(result, 30)}`)
  }
}

function runBrowserLane(artifact) {
  const result = spawnSync(process.execPath, ['scripts/lanes/browser-panel.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: BROWSER_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    env: {
      ...process.env,
      DSH_BROWSER_STRICT: '1',
      COVERAGE_GATE_ARTIFACT: JSON.stringify(artifact),
    },
  })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    throw new Error(`browser lane failed (exit ${String(result.status)})\n${failureTail(result, 40)}`)
  }
}

function readBrowserClient() {
  try {
    return JSON.parse(readFileSync(resolve(REPO_ROOT, 'coverage/client.json'), 'utf8'))
  } catch {
    return null
  }
}

/** Report and fail when the unit gate itself is red; the browser cost is not paid. */
async function runUnitGate(artifact) {
  const unit = await runUnitCoverage({ cwd: REPO_ROOT, gateArtifact: artifact, jobs: resolveJobs() })
  const check = runCoverageCheck({ cwd: REPO_ROOT })
  if (check.ok) return { unit, check }
  const report = buildLayeredReport({ artifact, unitMeta: unit.meta, browserClient: null, check })
  writeLayeredReport(REPO_ROOT, report)
  printLayeredSummary(report)
  for (const failure of check.failures) console.error(`coverage: ${failure}`)
  throw new Error(`unit coverage gate failed (${String(check.failures.length)} findings)`)
}

/** Run the browser lane and keep its client report, or fail with the partial report written. */
function runBrowserGate(artifact, unit, unitCheck) {
  try {
    runBrowserLane(artifact)
    return readBrowserClient()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const check = { ok: false, files: unitCheck.files, failures: [`browser lane failed: ${message}`], browser: null }
    const report = buildLayeredReport({ artifact, unitMeta: unit.meta, browserClient: null, check })
    writeLayeredReport(REPO_ROOT, report)
    printLayeredSummary(report)
    for (const failure of check.failures) console.error(`coverage: ${failure}`)
    throw error
  }
}

/**
 * Write the merged layered report and publish its failures.
 *
 * @param {object} artifact Gate artifact both lanes were bound to.
 * @returns {void}
 */
function mergeLayered(artifact) {
  const merged = mergeCoverage({ cwd: REPO_ROOT, expectedArtifact: artifact })
  for (const failure of merged.failures) console.error(`coverage: ${failure}`)
  if (!merged.ok) process.exitCode = 1
}

/**
 * Merge the two standalone lane reports without running either lane.
 *
 * @param {string} base Verified base to bind the layered identity to.
 * @returns {void}
 */
function mergeOnlyLanes(base) {
  let artifact
  try {
    artifact = collectGateArtifact(['--base', base], REPO_ROOT)
    requireMergeOnlyReports(REPO_ROOT)
    for (const lane of MERGE_ONLY_LANES) bindStandaloneLane({ cwd: REPO_ROOT, rel: lane.rel, lane: lane.lane, artifact })
  } catch (error) {
    console.error(`coverage: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
    return
  }
  mergeLayered(artifact)
}

/**
 * Run both lanes against one artifact and merge their reports.
 *
 * @param {string} base Verified base to bind the layered identity to.
 * @returns {Promise<void>}
 */
async function runLanes(base) {
  const artifact = collectGateArtifact(['--base', base], REPO_ROOT)
  process.env.COVERAGE_GATE_ARTIFACT = JSON.stringify(artifact)
  runBuild()
  const unitGate = await runUnitGate(artifact)
  runBrowserGate(artifact, unitGate.unit, unitGate.check)
  mergeLayered(artifact)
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
    console.log('usage: npm run coverage:layered -- --base <verified-base>')
    return
  }
  const base = requireBase(values)
  // The heavy aggregate runs `browser` and the unit lane as separate gates; in
  // merge-only mode this command must not rerun either lane nor rebuild `lib/`.
  if (mergeOnlyRequested()) {
    mergeOnlyLanes(base)
    return
  }
  await runLanes(base)
}

runScript(import.meta.url, main, 'coverage-layered')
