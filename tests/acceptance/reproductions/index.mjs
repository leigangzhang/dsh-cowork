#!/usr/bin/env node
/**
 * The reproduction runner.
 *
 * A reproduction is current wrong behaviour pinned by a passing evidence test,
 * not proof of the promise. This runner executes every active reproduction and
 * requires it to reproduce:
 *
 * - unit/seam: the evidence test passes and the declared failure fragment
 *   appears in that test's assertion text (the pinned wrong behaviour has no
 *   runtime failure because the test asserts it).
 * - e2e: the scenario passes and the fragment appears in the cited check's
 *   captured detail, which is the tool failure the scenario observes.
 * - browser: one Chromium scenario run reports the cited named check as passing
 *   with the fragment in its detail. A release recording passes its full-lane
 *   run file through `COWORK_BROWSER_RUN_JSON`, so the browser lane runs once.
 * - transcript: the real-host capture ran and the cited claim failed with a
 *   detail that contains the declared fragment. One capture serves every
 *   transcript reproduction in the run.
 *
 * When the evidence starts failing — the defect was fixed or the
 * characterization drifted — the runner is red and says to delete the
 * reproduction and restore the passing check of the same name.
 *
 * Usage:
 *   node tests/acceptance/reproductions/index.mjs [--check <id>]... [--list] [--json <path>] [--out-dir <dir>]
 *
 * A browser reproduction also honours `COWORK_BROWSER_RUN_JSON`: when the
 * release recorder already ran the browser lane, that run file is reused
 * instead of booting a second host and Chromium.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseAcceptanceArgs, run, writeJsonFile } from '../support/cli.mjs'
import { consumerBuild } from '../../../scripts/build/build-artifact.mjs'
import { commandRecord, hashInputs, publishLaneResult } from '../../../scripts/lib/lane-result.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

/**
 * Read one repository JSON file.
 *
 * @param {string} rel Repo-relative path.
 * @returns {unknown} Parsed JSON.
 */
function readJson(rel) {
  return JSON.parse(readFileSync(join(root, rel), 'utf8'))
}

/**
 * Every active reproduction with its invariant.
 *
 * @returns {Array<{ invariant: string, reproduction: object }>} Reproductions.
 */
function reproductions() {
  return readJson('tests/acceptance/invariants.json').invariants
    .flatMap((invariant) => (invariant.reproductions ?? []).map((reproduction) => ({ invariant: invariant.id, reproduction })))
}

/**
 * Split one `<file>#<name>` reference.
 *
 * @param {string} ref Evidence reference.
 * @returns {{ file: string, name: string }} Its parts.
 */
function splitRef(ref) {
  const hash = ref.indexOf('#')
  return { file: ref.slice(0, hash), name: ref.slice(hash + 1) }
}

/**
 * The body of one top-level `test(...)` registration.
 *
 * @param {string} source Test file source.
 * @param {string} name Exact test name.
 * @returns {string} The test registration body, or an empty string.
 */
function testBody(source, name) {
  const start = source.search(new RegExp(`test\\((['"\`])${escapeRegExp(name)}\\1`))
  if (start < 0) return ''
  const next = source.indexOf('\ntest(', start + 1)
  return source.slice(start, next < 0 ? source.length : next)
}

/** Escape a literal for use inside a regular expression. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Execute one unit reproduction.
 *
 * @param {object} reproduction Reproduction record.
 * @returns {{ passed: boolean, matched: boolean, evidence: string }} Result.
 */
function unitReproduction(reproduction) {
  const refs = reproduction.evidence.map(splitRef)
  const files = [...new Set(refs.map((ref) => ref.file))]
  const pattern = refs.map((ref) => escapeRegExp(ref.name)).join('|')
  const { exitCode, output } = run('node', ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, ...files])
  if (exitCode !== 0) {
    return { passed: false, matched: false, evidence: `the evidence test(s) no longer pass: ${output.slice(-1500)}` }
  }
  const missing = refs.find((ref) => !testBody(readFileSync(join(root, ref.file), 'utf8'), ref.name).includes(reproduction.expectedFailure))
  if (missing !== undefined) {
    return { passed: true, matched: false, evidence: `${missing.file}#${missing.name} does not contain the fragment ${JSON.stringify(reproduction.expectedFailure)}` }
  }
  return { passed: true, matched: true, evidence: `${String(refs.length)} evidence test(s) pass and the assertion text contains the fragment` }
}

/**
 * Execute one keyless E2E reproduction.
 *
 * @param {object} reproduction Reproduction record.
 * @returns {{ passed: boolean, matched: boolean, evidence: string }} Result.
 */
function e2eReproduction(reproduction) {
  const refs = reproduction.evidence.map(splitRef)
  const scenarios = [...new Set(refs.map((ref) => ref.file.replace(/^e2e:/, '')))]
  if (scenarios.length !== 1) {
    return { passed: false, matched: false, evidence: `one reproduction must cite one scenario, found ${scenarios.join(', ')}` }
  }
  const outDirectory = mkdtempSync(join(tmpdir(), 'cowork-repro-out-'))
  try {
    return e2eScenarioResult(scenarios[0], refs, reproduction.expectedFailure, join(outDirectory, 'run.json'))
  } finally {
    rmSync(outDirectory, { recursive: true, force: true })
  }
}

/**
 * Run one scenario and match its cited check details against the fragment.
 *
 * @param {string} scenarioId Scenario id.
 * @param {Array<{ name: string }>} refs Cited check refs.
 * @param {string} expectedFailure Declared fragment.
 * @param {string} outPath Run summary destination.
 * @returns {{ passed: boolean, matched: boolean, evidence: string }} Result.
 */
function e2eScenarioResult(scenarioId, refs, expectedFailure, outPath) {
  const { exitCode, output } = run('node', ['scripts/lanes/e2e.mjs', '--scenario', scenarioId, '--out', outPath])
  if (exitCode !== 0) {
    return { passed: false, matched: false, evidence: `the evidence scenario no longer passes: ${output.slice(-1500)}` }
  }
  const summary = JSON.parse(readFileSync(outPath, 'utf8'))
  const scenario = summary.scenarios.find((entry) => entry.id === scenarioId)
  if (scenario === undefined) return { passed: false, matched: false, evidence: `scenario ${scenarioId} wrote no result` }
  const mismatch = refs.find((ref) => !reproductionCheckMatches(scenario, ref, expectedFailure))
  if (mismatch !== undefined) {
    return { passed: true, matched: false, evidence: `check ${JSON.stringify(mismatch.name)} does not pass with the fragment ${JSON.stringify(expectedFailure)}` }
  }
  return { passed: true, matched: true, evidence: 'the scenario passes and the cited check captured the failure fragment' }
}

/**
 * Whether one cited check passed and captured the failure fragment.
 *
 * @param {{ checks: object[] }} scenario Run result.
 * @param {{ name: string }} ref Cited check.
 * @param {string} expectedFailure Declared fragment.
 * @returns {boolean} True when the check passed and its detail contains the fragment.
 */
function reproductionCheckMatches(scenario, ref, expectedFailure) {
  const check = scenario.checks.find((entry) => entry.name === ref.name)
  if (check === undefined || !check.passed) return false
  return String(check.detail).includes(expectedFailure)
}

/** One browser run file per scenario; a shared release run serves every citation. */
const browserRunCache = new Map()

/**
 * Split one browser evidence reference.
 *
 * @param {string} ref `browser:<scenario>#<check>` reference.
 * @returns {{ scenario: string, name: string } | null} Its parts, or null when malformed.
 */
function browserRefParts(ref) {
  const parsed = /^browser:([^#]+)#(.+)$/.exec(ref)
  if (parsed === null) return null
  return { scenario: parsed[1], name: parsed[2] }
}

/**
 * The run file that measured one browser scenario.
 *
 * The release recorder writes the full-lane run file and passes its path in
 * `COWORK_BROWSER_RUN_JSON`; a standalone reproduction run boots one targeted
 * scenario instead. Either way the parsed summary is cached by scenario id.
 *
 * @param {string} scenarioId Browser manifest scenario id.
 * @returns {{ summary: object } | { error: string }} The parsed run or a failure.
 */
function browserRunFor(scenarioId) {
  const cached = browserRunCache.get(scenarioId)
  if (cached !== undefined) return cached
  const shared = process.env.COWORK_BROWSER_RUN_JSON
  const outcome = shared === undefined ? targetedBrowserOutcome(scenarioId) : sharedBrowserOutcome(shared)
  browserRunCache.set(scenarioId, outcome)
  return outcome
}

/**
 * Load the full-lane run file the release recorder passed through.
 *
 * @param {string} path Run file path.
 * @returns {{ summary: object } | { error: string }} The parsed run or a failure.
 */
function sharedBrowserOutcome(path) {
  try {
    return { summary: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    return { error: `the shared browser run file ${path} is unreadable: ${String(error)}` }
  }
}

/**
 * Boot one targeted browser scenario for a standalone reproduction run.
 *
 * @param {string} scenarioId Browser manifest scenario id.
 * @returns {{ summary: object } | { error: string }} The parsed run or a failure.
 */
function targetedBrowserOutcome(scenarioId) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-repro-browser-'))
  const outPath = join(directory, 'run.json')
  try {
    const { exitCode, output } = run('node', ['scripts/lanes/browser-panel.mjs', '--scenario', scenarioId, '--json', outPath])
    if (exitCode !== 0) return { error: `the browser evidence scenario no longer passes: ${output.slice(-1500)}` }
    return { summary: JSON.parse(readFileSync(outPath, 'utf8')) }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** A reproduction result that did not reproduce the wrong behaviour. */
function browserFailure(evidence) {
  return { passed: false, matched: false, evidence }
}

/**
 * The single browser scenario and its cited refs.
 *
 * @param {object} reproduction Reproduction record.
 * @returns {{ error: string } | { refs: object[], scenario: string }} Parsed refs or a refusal.
 */
function parsedBrowserRefs(reproduction) {
  const refs = reproduction.evidence.map(browserRefParts)
  if (refs.some((ref) => ref === null)) return { error: 'browser evidence must be browser:<scenario>#<check>' }
  const scenarios = [...new Set(refs.map((ref) => ref.scenario))]
  if (scenarios.length !== 1) return { error: `one reproduction must cite one browser scenario, found ${scenarios.join(', ')}` }
  return { refs, scenario: scenarios[0] }
}

/**
 * The recorded scenario, or a refusal when the run did not cover it.
 *
 * @returns {{ error: string } | { scenario: object }} The scenario record.
 */
function browserScenarioOf(summary, scenarioId) {
  const scenario = (summary.scenarios ?? []).find((entry) => entry.id === scenarioId)
  if (scenario === undefined) return { error: `the browser run reported no scenario ${scenarioId}` }
  return { scenario }
}

/**
 * The scenario's own failure, or a refusal.
 *
 * @returns {{ error: string } | { scenario: object }} The clean scenario.
 */
function browserScenarioChecks(scenario) {
  const failed = scenario.checks.find((check) => check.passed !== true)
  if (failed === undefined) return { scenario }
  return { error: `the browser scenario failed check ${JSON.stringify(failed.name)}: ${failed.detail}` }
}

/**
 * Whether every cited check passed with the expected fragment.
 *
 * @returns {{ passed: boolean, matched: boolean, evidence: string }} The reproduction result.
 */
function browserCheckVerdict(scenario, parsed, expectedFailure) {
  const mismatch = parsed.refs.find((ref) => !reproductionCheckMatches(scenario, { name: ref.name }, expectedFailure))
  if (mismatch !== undefined) {
    return { passed: true, matched: false, evidence: `browser check ${JSON.stringify(mismatch.name)} does not pass with the fragment ${JSON.stringify(expectedFailure)}` }
  }
  return { passed: true, matched: true, evidence: 'the browser scenario passes and the named check captured the failure fragment' }
}

/** Judge one parsed browser reproduction against its run. */
function browserRunOutcome(parsed, expectedFailure) {
  const run = browserRunFor(parsed.scenario)
  if (run.error !== undefined) return browserFailure(run.error)
  const found = browserScenarioOf(run.summary, parsed.scenario)
  if (found.error !== undefined) return browserFailure(found.error)
  const clean = browserScenarioChecks(found.scenario)
  if (clean.error !== undefined) return browserFailure(clean.error)
  return browserCheckVerdict(clean.scenario, parsed, expectedFailure)
}

/**
 * Execute one browser reproduction.
 *
 * @param {object} reproduction Reproduction record.
 * @returns {{ passed: boolean, matched: boolean, evidence: string }} Result.
 */
function browserReproduction(reproduction) {
  const parsed = parsedBrowserRefs(reproduction)
  return parsed.error === undefined
    ? browserRunOutcome(parsed, reproduction.expectedFailure)
    : browserFailure(parsed.error)
}

/** The one transcript capture this run reuses, or undefined before it runs. */
let transcriptCache

/**
 * Capture the real-host transcript claims once.
 *
 * @returns {{ rows: Map<string, object> | null, error: string | null }} Claims by id.
 */
function transcriptClaims() {
  if (transcriptCache !== undefined) return transcriptCache
  const outDirectory = mkdtempSync(join(tmpdir(), 'cowork-repro-transcripts-'))
  const outPath = join(outDirectory, 'transcripts.json')
  try {
    const { exitCode, output } = run('node', ['scripts/lanes/transcripts.mjs', '--json', outPath])
    if (exitCode !== 0) {
      transcriptCache = { rows: null, error: `the transcript capture failed: ${output.slice(-1500)}` }
      return transcriptCache
    }
    const report = JSON.parse(readFileSync(outPath, 'utf8'))
    transcriptCache = { rows: new Map(report.claims.map((claim) => [claim.id, claim])), error: null }
    return transcriptCache
  } finally {
    rmSync(outDirectory, { recursive: true, force: true })
  }
}

/**
 * Execute one transcript reproduction.
 *
 * @param {object} reproduction Reproduction record.
 * @returns {{ passed: boolean, matched: boolean, evidence: string }} Result.
 */
function transcriptReproduction(reproduction) {
  const claimId = transcriptClaimId(reproduction)
  if (typeof claimId !== 'string') return claimId
  const capture = transcriptClaims()
  if (capture.error !== null) return { passed: false, matched: false, evidence: capture.error }
  const row = capture.rows.get(claimId)
  if (row === undefined) {
    return { passed: false, matched: false, evidence: `the transcript capture reported no claim ${claimId}` }
  }
  return transcriptClaimOutcome(claimId, row, reproduction.expectedFailure)
}

/**
 * The `suite#claim` id one transcript reproduction cites, or the refusal row.
 *
 * @param {object} reproduction Reproduction record.
 * @returns {string | { passed: boolean, matched: boolean, evidence: string }} Claim id or refusal.
 */
function transcriptClaimId(reproduction) {
  const refs = reproduction.evidence.map(splitRef)
  if (refs.length === 1 && refs[0].file.startsWith('transcript:')) {
    return `${refs[0].file.slice('transcript:'.length)}#${refs[0].name}`
  }
  return { passed: false, matched: false, evidence: 'one transcript reproduction must cite one transcript:<suite>#<claim> reference' }
}

/**
 * Whether a captured claim still reproduces the declared wrong behaviour.
 *
 * @param {string} claimId `suite#claim`.
 * @param {object} row Captured claim result.
 * @param {string} expectedFailure Declared fragment.
 * @returns {{ passed: boolean, matched: boolean, evidence: string }} Result.
 */
function transcriptClaimOutcome(claimId, row, expectedFailure) {
  if (row.passed) return { passed: true, matched: false, evidence: `claim ${claimId} now holds: ${row.detail}` }
  return {
    passed: true,
    matched: String(row.detail).includes(expectedFailure),
    evidence: String(row.detail),
  }
}

/** The runner implemented by each reproduction lane. */
const REPRODUCTION_RUNNERS = {
  unit: unitReproduction,
  seam: unitReproduction,
  'keyless-e2e': e2eReproduction,
  browser: browserReproduction,
  transcript: transcriptReproduction,
}

/**
 * Execute one reproduction by lane.
 *
 * @param {{ invariant: string, reproduction: object }} row Reproduction row.
 * @returns {{ result: object }} Result with id, invariant, matched and evidence.
 */
function runReproduction(row) {
  const { reproduction } = row
  const runner = REPRODUCTION_RUNNERS[reproduction.lane]
  const outcome = runner === undefined
    ? { passed: false, matched: false, evidence: `lane ${String(reproduction.lane)} has no reproduction runner` }
    : runner(reproduction)
  return {
    result: {
      id: reproduction.id,
      invariant: row.invariant,
      lane: reproduction.lane,
      env: reproduction.env,
      evidence: reproduction.evidence,
      expectedFailure: reproduction.expectedFailure,
      passed: outcome.passed,
      matched: outcome.matched,
      detail: outcome.evidence,
    },
  }
}

/**
 * The reproductions one invocation selected.
 *
 * @param {Array<{ reproduction: object }>} all Every active reproduction.
 * @param {string[]} requested Explicit ids.
 * @returns {Array<{ reproduction: object }>} Selected rows.
 */
function selectedReproductions(all, requested) {
  if (requested.length === 0) return all
  return all.filter((row) => requested.includes(row.reproduction.id))
}

/**
 * Print the reproduction results and write the optional JSON summary.
 *
 * @param {object[]} results Reproduction results.
 * @param {string | undefined} jsonPath JSON destination.
 * @returns {void}
 */
async function reportReproductions(build, results, jsonPath) {
  for (const result of results) {
    if (result.matched) console.log(`PASS reproduce ${result.id} (${result.invariant}): ${result.detail}`)
    else {
      console.log(`FAIL reproduce ${result.id} (${result.invariant}): ${result.detail}`)
      const checkName = result.evidence.map((ref) => splitRef(ref).name).join(', ')
      console.log(`  the reproduction no longer reproduces; delete it and restore the passing check named ${checkName}`)
    }
  }
  writeReproductionJson(jsonPath, results)
  const failed = results.filter((result) => !result.matched)
  if (failed.length > 0) throw new Error(`${String(failed.length)} of ${String(results.length)} reproduction(s) no longer reproduce: ${failed.map((result) => result.id).join(', ')}`)
  await writeReproductionLane(build, results)
  console.log(`PASS reproduce: ${String(results.length)} active reproduction(s)`)
}

/**
 * Write the successful run as the reproduction lane result.
 *
 * @param {object[]} results Reproduction results.
 * @returns {void}
 */
function writeReproductionLane(build, results) {
  return publishLaneResult({
    cwd: root,
    gateId: 'test-reproductions',
    command: commandRecord({ cwd: root }),
    results: { reproductions: results },
    inputsSha256: hashInputs(root, ['package.json', 'tests/acceptance/invariants.json']),
  }, build)
}

/**
 * Write the reproduction results when `--json` asked for them.
 *
 * @param {string | undefined} jsonPath Destination path, or undefined.
 * @param {object[]} results Reproduction results.
 * @returns {void}
 */
function writeReproductionJson(jsonPath, results) {
  if (jsonPath === undefined) return
  writeJsonFile(jsonPath, {
    formatVersion: 1,
    command: 'npm run test:reproductions',
    generatedAt: new Date().toISOString(),
    result: results.every((result) => result.matched) ? 'pass' : 'fail',
    reproductions: results,
  })
}

/**
 * List every active reproduction.
 *
 * @param {Array<{ reproduction: object }>} rows Reproduction rows.
 * @returns {void}
 */
function listReproductions(rows) {
  for (const row of rows) console.log(`${row.reproduction.lane} ${row.reproduction.id} (${row.invariant})`)
}

async function main() {
  const values = parseAcceptanceArgs()
  if (values.browserRun !== undefined) process.env.COWORK_BROWSER_RUN_JSON = values.browserRun
  if (usageOrList(values)) return
  await runSelected(values)
}

/**
 * Print usage or the list, and say whether the invocation was handled.
 *
 * @param {{ help: boolean, list: boolean }} values Parsed CLI values.
 * @returns {boolean} True when there is nothing left to run.
 */
function usageOrList(values) {
  if (values.help) {
    console.log('usage: node tests/acceptance/reproductions/index.mjs [--check <id>]... [--list] [--json <path>] [--browser-run <path>]')
    return true
  }
  if (values.list) {
    listReproductions(reproductions())
    return true
  }
  return false
}

/**
 * Execute the selected reproductions and report them.
 *
 * @param {{ check?: string[], json?: string }} values Parsed CLI values.
 * @returns {void}
 */
async function runSelected(values) {
  const requested = values.check ?? []
  const selected = selectedReproductions(reproductions(), requested)
  if (selected.length === 0) throw new Error(`no reproduction matched ${JSON.stringify(requested)}`)
  const build = await consumerBuild(root)
  process.env.DSH_BUILD_GENERATION = build.record.generation
  await reportReproductions(build, selected.map((row) => runReproduction(row).result), values.json)
}

try {
  await main()
} catch (error) {
  console.error(`FAIL reproduce: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
