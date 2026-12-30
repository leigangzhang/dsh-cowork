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
import { randomUUID } from 'node:crypto'
import { runCoverageChild, withCoverageControl } from '../../tools/gates/process.mjs'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { consumerBuild } from '../build/build-artifact.mjs'
import { collectGateArtifact } from '../review/gate-artifact.mjs'
import { runScript, failureTail } from '../lib/cli-support.mjs'
import { buildLayeredReport, mergeCoverage, printLayeredSummary, writeLayeredReport } from '../lib/coverage-merge.mjs'
import { beginCoverage, startCoverage, independentEnvironment, coverageSources, readCoverage, laneSnapshot, verifyLaneCoverage, publishStandalone, exportCoverage, finishCoverage, verifyInputs, UNIT, BROWSER, LAYER } from '../../tools/gates/coverage-bundle.mjs'
import { durableWrite } from '../lib/build-record.mjs'
import { publishCoverageFile } from '../lib/lane-result.mjs'
import { runCoverageCheck } from '../lib/coverage-check.mjs'
import { REPO_ROOT, resolveJobs, runUnitCoverage, writeCoverageLane } from './test-coverage.mjs'

const BROWSER_TIMEOUT_MS = 15 * 60_000
const MAX_BUFFER = 64 * 1024 * 1024
/** Environment flag that turns the heavy aggregate's layered gate into a merge. */
export const MERGE_ONLY_ENV = 'DSH_COVERAGE_MERGE_ONLY'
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
 * @returns {object} The private binding, leaving the measurement intact.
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
  return parsed
}

function requireBase(values) {
  if (values.base === undefined || values.base.trim() === '') {
    throw new Error('missing required --base <verified-base>')
  }
  return values.base
}

async function runBrowserLane(artifact, runId, attemptId, build, control) {
  const result = await runCoverageChild({
    cwd: REPO_ROOT, runId, gateId: BROWSER, attemptId, nested: 'browser',
    args: ['scripts/lanes/browser-panel.mjs'],
    timeout: BROWSER_TIMEOUT_MS, control,
    maxBuffer: MAX_BUFFER,
    env: {
      ...independentEnvironment(process.env),
      DSH_BROWSER_STRICT: '1',
      DSH_BUILD_GENERATION: build.record.generation,
      COVERAGE_GATE_ARTIFACT: JSON.stringify(artifact),
    },
  })
  if (result.status !== 0) {
    throw new Error(`browser lane failed (exit ${String(result.status)})\n${failureTail(result, 40)}`)
  }
}

/** Report and fail when the unit gate itself is red; the browser cost is not paid. */
async function runUnitGate(artifact, runId, control) {
  const attempt = beginCoverage(REPO_ROOT, UNIT, { runId })
  const jobs = resolveJobs()
  const unit = await runUnitCoverage({ cwd: REPO_ROOT, gateArtifact: artifact, jobs, attempt, control })
  control.signal.throwIfAborted()
  const check = runCoverageCheck({ cwd: REPO_ROOT, reports: { unit: unit.bundle, unitMeta: unit.meta } })
  if (check.ok) {
    control.signal.throwIfAborted()
    writeCoverageLane({ ...unit, jobs })
    return { unit, check }
  }
  const report = buildLayeredReport({ artifact, unitMeta: unit.meta, browserClient: null, check })
  writeLayeredReport(REPO_ROOT, report)
  printLayeredSummary(report)
  for (const failure of check.failures) console.error(`coverage: ${failure}`)
  throw new Error(`unit coverage gate failed (${String(check.failures.length)} findings)`)
}

/** Run the browser lane and keep its client report, or fail with the partial report written. */
async function runBrowserGate(artifact, unit, unitCheck, build, control) {
  try {
    const runId = unit.bundle.ref.runId
    const attemptId = randomUUID()
    await runBrowserLane(artifact, runId, attemptId, build, control)
    const { lane, digest } = laneSnapshot(REPO_ROOT, { runId, gateId: BROWSER })
    const ref = lane.results.coverageRef
    if (ref?.attemptId !== attemptId || ref.runId !== runId || ref.gateId !== BROWSER) throw new Error('wrong browser attempt')
    const bundle = verifyLaneCoverage(REPO_ROOT, lane, ref, build)
    if (!isDeepStrictEqual(bundle.meta.artifact.gateArtifact, artifact)) throw new Error('wrong browser artifact')
    return { ...bundle, laneSha256: digest }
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

async function mergeLayered(artifact, attempt, sources, standalone = false, browserLaneSha256, control) {
  const unit = readCoverage(REPO_ROOT, sources[UNIT])
  const browser = readCoverage(REPO_ROOT, sources[BROWSER])
  const merged = mergeCoverage({ cwd: REPO_ROOT, expectedArtifact: artifact, unit, browser, scheduled: attempt.scheduled })
  for (const failure of merged.failures) console.error(`coverage: ${failure}`)
  if (!merged.ok) {
    process.exitCode = 1
    return
  }
  const pair = { [UNIT]: unit.ref, [BROWSER]: browser.ref }
  const report = { ...merged.report, sources: pair }
  durableWrite(join(attempt.dir, 'layered.json'), JSON.stringify(report) + '\n')
  const layer = finishCoverage(attempt, pair)
  const resultPath = join(REPO_ROOT, '.dsh-cowork', 'gates', layer.ref.runId, 'layered-ref.json')
  const receipt = attempt.nested ? { ...layer.ref, browserLaneSha256 } : layer.ref
  publishCoverageFile(resultPath, Buffer.from(JSON.stringify(receipt)), control?.signal)
  if (standalone) {
    exportCoverage(REPO_ROOT, unit)
    exportCoverage(REPO_ROOT, browser)
  }
  exportCoverage(REPO_ROOT, layer)
  if (!attempt.scheduled && !attempt.nested) {
    await publishStandalone(REPO_ROOT, standalone ? [unit.ref, browser.ref, layer.ref] : [layer.ref], browserLaneSha256, control)
  }
}

async function runLanes(base) {
  const artifact = collectGateArtifact(['--base', base], REPO_ROOT)
  const attempt = await startCoverage(REPO_ROOT, LAYER)
  if (attempt.scheduled) return measureLayered(artifact, attempt)
  return withCoverageControl(attempt, control => measureLayered(artifact, attempt, control))
}

async function measureLayered(artifact, attempt, control) {
  if (mergeOnlyRequested()) {
    const sources = attempt.scheduled ? attempt.sources : coverageSources(REPO_ROOT, process.env, [UNIT, BROWSER])
    return mergeLayered(artifact, attempt, sources, false, undefined, control)
  }
  if (attempt.scheduled) throw new Error('scheduled coverage requires merge-only mode')
  delete process.env.DSH_GATE_MODE
  delete process.env.DSH_GATE_RUN
  delete process.env.DSH_BUILD_GENERATION
  const build = await consumerBuild(REPO_ROOT)
  control.signal.throwIfAborted()
  const unitGate = await runUnitGate(artifact, attempt.ref.runId, control)
  control.signal.throwIfAborted()
  verifyInputs(REPO_ROOT, attempt.start)
  control.signal.throwIfAborted()
  const browser = await runBrowserGate(artifact, unitGate.unit, unitGate.check, build, control)
  control.signal.throwIfAborted()
  await mergeLayered(artifact, attempt, { [UNIT]: unitGate.unit.bundle.ref, [BROWSER]: browser.ref }, true, browser.laneSha256, control)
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
  await runLanes(base)
}

runScript(import.meta.url, main, 'coverage-layered')
