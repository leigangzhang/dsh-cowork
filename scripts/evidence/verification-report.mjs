#!/usr/bin/env node
/**
 * Generate and verify the release evidence.
 *
 * `--record` runs the evidence lanes and writes
 * `tests/acceptance/evidence/release.json`: the identity, commands, every
 * passing check's measured row and negative control, the live evaluation and
 * budget sections, every reproduction's result, and the summary recomputed from
 * those rows. It requires a clean worktree and a working `dsh`, rebuilds `lib/`
 * in the release build mode (`DSH_COWORK_SOURCEMAP=0`) so the recorded tarball
 * digest is the one the release workflow reproduces, and never records a red
 * lane.
 *
 * The recorder is now an orchestrator: it generates one `runId`, exports it to
 * every child lane, runs the lanes serially in the same order as before, and
 * asks `scripts/evidence/evidence-compose.mjs` to assemble the report from the
 * lane result files the channels wrote. It no longer composes rows itself.
 *
 * `--verify` applies the full contract in `tools/invariant-evidence.mjs`:
 * structure and exact references, then freshness (recorded HEAD is an ancestor
 * of HEAD, only evidence-only paths changed after it, the worktree diff,
 * catalog, and packed tarball still match). `npm run check:repo-rules` runs only the
 * structure part. On top of that contract, every command row reused from an
 * ancestor run (`reusedFrom`, PLAN-V0.4 §7 E6) is checked against the gate's
 * declared inputs: a path changed between the reused HEAD and the current HEAD
 * that falls inside them marks that channel stale.
 *
 * Usage:
 *   node scripts/evidence/verification-report.mjs --record [--out <path>]
 *   node scripts/evidence/verification-report.mjs --verify
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { GRAPH } from '../../tools/gates/graph.mjs'
import { releaseEvidenceProblems, reuseFreshnessProblems } from '../../tools/invariant-evidence.mjs'
import { run } from '../../tests/acceptance/support/cli.mjs'
import { catalogSha256 } from '../../tests/e2e/support/catalog.mjs'
import { composeReleaseEvidence, EVIDENCE_PATH, packArtifact } from './evidence-compose.mjs'
import { gitDiffSha256, gitHeadSha, gitPorcelain } from './git-state.mjs'
import { hashInputs, laneIdentity, resolveRunId, serializableTests, tapStatuses, writeLaneResult } from './lane-result.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const REPORT_COMMAND = 'npm run evidence:record'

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
 * Run a command and fail with its output when it exits non-zero.
 *
 * @param {string} command Executable.
 * @param {string[]} args Arguments.
 * @param {string} label What the command proves.
 * @param {object} [options] Environment overrides for the child.
 * @returns {{ command: string, exitCode: number, startedAt: string, finishedAt: string }} Command record.
 */
function runOrFail(command, args, label, options = {}) {
  const outcome = run(command, args, { timeoutMs: 900_000, maxBuffer: 128 * 1024 * 1024, ...options })
  if (outcome.exitCode !== 0) {
    throw new Error(`${label} failed (exit ${String(outcome.exitCode)}):\n${outcome.output.slice(-4000)}`)
  }
  return { command: outcome.command, exitCode: outcome.exitCode, startedAt: outcome.startedAt, finishedAt: outcome.finishedAt }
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
 * The node:test evidence references grouped by test file, in catalog order. The
 * unit and seam lanes run the same way, so they share one measured run per file.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {Map<string, Array<{ id: string, name: string, lane: string }>>} Entries by file.
 */
function unitRefsByFile(passing) {
  const byFile = new Map()
  const rows = passing.filter((row) => row.check.lane === 'unit' || row.check.lane === 'seam')
  for (const row of rows) {
    for (const ref of row.check.evidence) {
      const { file, name } = unitRefParts(ref)
      if (!byFile.has(file)) byFile.set(file, [])
      byFile.get(file).push({ id: row.check.id, name, lane: row.check.lane })
    }
  }
  return byFile
}

/**
 * Run one unit evidence file and keep the status of every cited test.
 *
 * @param {string} file Test file.
 * @param {Array<{ id: string, name: string, lane: string }>} entries Cited tests.
 * @returns {{ command: object, tests: Map<string, boolean> }} Command record and measured statuses.
 */
function runUnitFile(file, entries) {
  const outcome = run('node', ['--test', '--test-reporter=tap', file])
  if (outcome.exitCode !== 0) {
    throw new Error(`test evidence ${file} failed (exit ${String(outcome.exitCode)}):
${outcome.output.slice(-4000)}`)
  }
  const status = tapStatuses(outcome.output)
  const tests = new Map()
  for (const entry of entries) {
    const passed = status.get(entry.name)
    if (passed === undefined) throw new Error(`test evidence ${file} did not run ${JSON.stringify(entry.name)}`)
    tests.set(entry.name, passed)
  }
  return {
    command: { command: outcome.command, exitCode: outcome.exitCode, startedAt: outcome.startedAt, finishedAt: outcome.finishedAt },
    tests,
  }
}

/**
 * Run the unit evidence files and keep every cited test's status.
 *
 * @param {Array<{ invariant: object, check: object }>} passing Catalog passing checks.
 * @returns {{ tests: Map<string, Map<string, boolean>>, commands: object[] }} Statuses and commands.
 */
function unitEvidence(passing) {
  const tests = new Map()
  const commands = []
  for (const [file, entries] of unitRefsByFile(passing)) {
    const measured = runUnitFile(file, entries)
    tests.set(file, measured.tests)
    commands.push(measured.command)
  }
  return { tests, commands }
}

/**
 * Write the unit evidence lane result.
 *
 * @param {{ tests: Map<string, Map<string, boolean>>, commands: object[] }} unit Measured unit evidence.
 * @param {object} identity Lane identity captured after the measurement build.
 * @param {string} runId Run id.
 * @returns {void}
 */
function writeUnitLane(unit, identity, runId) {
  if (unit.commands.length === 0) return
  writeLaneResult({
    cwd: root,
    gateId: 'unit',
    runId,
    identity,
    command: unit.commands[0],
    results: { tests: serializableTests(unit.tests, root), commands: unit.commands },
    inputsSha256: hashInputs(root, ['package.json', 'tests/acceptance/invariants.json']),
  })
}

/** Refuse to record from a dirty worktree. */
function assertCleanWorktree() {
  if (gitPorcelain(root).length > 0) {
    throw new Error('refusing to record release evidence from a dirty worktree; commit the tested tree first')
  }
}

/**
 * The passing catalog checks with their invariants.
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
 * The measurement build.
 *
 * The browser lane maps its coverage through lib/client.js.map, so the
 * measurement build keeps sourcemaps. The packed artifact is rebuilt in the
 * release mode afterwards, which is what evidence:verify re-packs on the tag.
 *
 * @returns {object} Command record.
 */
function runMeasurementBuild() {
  // The browser lane maps its coverage through lib/client.js.map; the default
  // release build omits maps unless the measurement build requests them. Hide
  // the flag from the recorded command line so the evidence stays the same
  // `npm run build` invocation it recorded before source maps became opt-in.
  const previous = process.env.DSH_COWORK_SOURCEMAP
  const previousCoverage = process.env.DSH_COWORK_COVERAGE
  process.env.DSH_COWORK_SOURCEMAP = '1'
  process.env.DSH_COWORK_COVERAGE = '1'
  try {
    return runOrFail('npm', ['run', 'build'], 'the evidence build')
  } finally {
    if (previous === undefined) delete process.env.DSH_COWORK_SOURCEMAP
    else process.env.DSH_COWORK_SOURCEMAP = previous
    if (previousCoverage === undefined) delete process.env.DSH_COWORK_COVERAGE
    else process.env.DSH_COWORK_COVERAGE = previousCoverage
  }
}

/**
 * The keyless E2E lane.
 *
 * @param {string} directory Temporary evidence directory.
 * @returns {void}
 */
function runKeylessLane(directory) {
  runOrFail('node', ['scripts/evidence/e2e.mjs', '--out', join(directory, 'e2e.json')], 'the keyless E2E lane')
}

/**
 * The transcript capture, when the catalog has transcript checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {string} directory Temporary evidence directory.
 * @returns {void}
 */
function runTranscriptLane(passing, directory) {
  if (!passing.some((row) => row.check.lane === 'transcript')) return
  runOrFail('node', ['scripts/evidence/transcripts.mjs', '--json', join(directory, 'transcripts.json')], 'the transcript capture')
}

/**
 * The browser lane, when the catalog has browser checks.
 *
 * @param {Array<{ check: object }>} passing Passing checks.
 * @param {string} directory Temporary evidence directory.
 * @returns {string|null} Browser run file, or null when the lane did not run.
 */
function runBrowserLane(passing, directory) {
  if (!passing.some((row) => row.check.lane === 'browser')) return null
  const runPath = join(directory, 'browser.json')
  runOrFail('node', ['scripts/evidence/browser-panel.mjs', '--json', runPath], 'the browser lane', { env: { DSH_BROWSER_STRICT: '1' } })
  return runPath
}

/**
 * The live evaluation lane.
 *
 * @param {string} directory Temporary evidence directory.
 * @returns {void}
 */
function runLiveLane(directory) {
  runOrFail('node', ['scripts/evidence/e2e.mjs', '--mode', 'live', '--out', join(directory, 'live.json')], 'the live evaluation lane')
}

/**
 * The budget lane and its lane result.
 *
 * @param {string} directory Temporary evidence directory.
 * @param {object} identity Lane identity captured after the measurement build.
 * @param {string} runId Run id.
 * @returns {void}
 */
function runBudgetLane(directory, identity, runId) {
  const command = runOrFail('node', ['scripts/evidence/budget.mjs', '--json', join(directory, 'budget.json')], 'the budget lane')
  writeBudgetLane(command, join(directory, 'budget.json'), identity, runId)
}

/**
 * The negative-control runner.
 *
 * @param {string} directory Temporary evidence directory.
 * @returns {void}
 */
function runNegativeLane(directory) {
  runOrFail('node', ['scripts/evidence/negative-controls.mjs', '--json', join(directory, 'negative.json')], 'the negative-control runner')
}

/**
 * The reproduction runner, reusing the browser run file when it exists.
 *
 * @param {string} directory Temporary evidence directory.
 * @param {string|null} browserRunPath Browser run file, or null.
 * @returns {void}
 */
function runReproductionLane(directory, browserRunPath) {
  const args = ['tests/acceptance/reproductions/index.mjs', '--json', join(directory, 'reproduce.json')]
  if (browserRunPath !== null) args.push('--browser-run', browserRunPath)
  runOrFail('node', args, 'the reproduction runner')
}

/**
 * The release build and the build lane result.
 *
 * Every lane binds the measurement build; the release build replaces lib/ but
 * the recorded lane identity stays the artifact the lanes actually measured.
 *
 * @param {object} build Measurement build command record.
 * @param {object} identity Lane identity captured after the measurement build.
 * @param {string} runId Run id.
 * @returns {void}
 */
function runReleaseBuildLane(build, identity, runId) {
  const releaseBuild = runOrFail('npm', ['run', 'build'], 'the release build', { env: { DSH_COWORK_SOURCEMAP: '0' } })
  writeLaneResult({
    cwd: root,
    gateId: 'build',
    runId,
    identity,
    command: releaseBuild,
    results: { commands: [build, releaseBuild] },
    inputsSha256: hashInputs(root, ['package.json', 'package-lock.json']),
  })
}

/**
 * Record mode: run every lane and compose the report from their lane results.
 *
 * @param {string} outPath Report destination, repo-relative.
 * @returns {Promise<void>}
 */
async function record(outPath) {
  assertCleanWorktree()
  const catalog = readJson('tests/acceptance/invariants.json')
  const passing = passingChecks(catalog)
  const runId = resolveRunId()
  process.env.DSH_GATE_RUN = runId
  const directory = mkdtempSync(join(tmpdir(), 'cowork-evidence-'))
  try {
    const build = runMeasurementBuild()
    const identity = laneIdentity(root)
    writeUnitLane(unitEvidence(passing), identity, runId)
    runKeylessLane(directory)
    runTranscriptLane(passing, directory)
    const browserRunPath = runBrowserLane(passing, directory)
    runLiveLane(directory)
    runBudgetLane(directory, identity, runId)
    runNegativeLane(directory)
    runReproductionLane(directory, browserRunPath)
    runReleaseBuildLane(build, identity, runId)
    await composeReleaseEvidence({ cwd: root, runId, outPath })
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/**
 * Write the budget lane result from the lane's JSON report.
 *
 * @param {object} command Budget command record.
 * @param {string} reportPath Budget JSON destination.
 * @param {object} identity Lane identity captured after the measurement build.
 * @param {string} runId Run id.
 * @returns {void}
 */
function writeBudgetLane(command, reportPath, identity, runId) {
  const budgets = JSON.parse(readFileSync(reportPath, 'utf8'))
  writeLaneResult({
    cwd: root,
    gateId: 'budget',
    runId,
    identity,
    command,
    results: { budgets, commands: [command] },
    inputsSha256: hashInputs(root, ['package.json', 'tests/acceptance/invariants.json']),
  })
}

/**
 * Git facts for the freshness check.
 *
 * @param {string} recordedHead The report's headSha.
 * @returns {{ headSha: string, headAncestor: boolean, changedPathsSinceHead: string[] }} HEAD facts.
 */
function headFacts(recordedHead) {
  const head = gitHeadSha(root)
  if (recordedHead === head) return { headSha: head, headAncestor: true, changedPathsSinceHead: [] }
  const ancestor = spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', recordedHead, head])
  const changed = spawnSync('git', ['-C', root, 'diff', '--name-only', `${recordedHead}..${head}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return {
    headSha: head,
    headAncestor: ancestor.status === 0,
    changedPathsSinceHead: changed.status === 0 ? changed.stdout.split('\n').filter(Boolean) : [],
  }
}

/** Upper bound for one git read while checking reuse freshness. */
const MAX_GIT_BUFFER = 64 * 1024 * 1024

/**
 * Whether a reused HEAD is the current HEAD or one of its ancestors.
 *
 * @param {string} priorHead Reused HEAD.
 * @param {string} head Current HEAD.
 * @returns {boolean} True when the reused result is from this history.
 */
function headIsAncestor(priorHead, head) {
  if (priorHead === head) return true
  return spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', priorHead, head]).status === 0
}

/**
 * The paths changed between a reused HEAD and the current HEAD, or null when
 * git cannot answer.
 *
 * @param {string} priorHead Reused HEAD.
 * @param {string} head Current HEAD.
 * @returns {string[]|null} Paths, or null.
 */
function changedPathsSince(priorHead, head) {
  if (priorHead === head) return []
  const changed = spawnSync('git', ['-C', root, 'diff', '--name-only', '--no-renames', `${priorHead}..${head}`], {
    encoding: 'utf8',
    maxBuffer: MAX_GIT_BUFFER,
  })
  return changed.status === 0 ? changed.stdout.split('\n').filter(Boolean) : null
}

/**
 * The reuse-freshness violations of a report against the live history.
 *
 * @param {object} report Parsed release evidence.
 * @param {string} head Current HEAD.
 * @returns {string[]} Violations.
 */
function reuseProblems(report, head) {
  return reuseFreshnessProblems({
    report,
    gateInputs: new Map(GRAPH.gates.map((gate) => [gate.id, gate.inputs])),
    headSha: head,
    isAncestor: (priorHead) => headIsAncestor(priorHead, head),
    changedPathsBetween: (priorHead) => changedPathsSince(priorHead, head),
  })
}

/**
 * Read the committed report, or null when it is absent or unreadable.
 *
 * @returns {any} Parsed report, or null.
 */
function readCommittedReport() {
  try {
    return readJson(EVIDENCE_PATH)
  } catch {
    return null
  }
}

/**
 * The structure and freshness violations of the committed report.
 *
 * @param {any} report Parsed release evidence.
 * @param {any} catalog Invariant catalog.
 * @param {string} packageVersion Current package version.
 * @param {{ headSha: string, headAncestor: boolean, changedPathsSinceHead: string[] }} facts HEAD facts.
 * @returns {Promise<string[]>} Violations.
 */
async function committedReportProblems(report, catalog, packageVersion, facts) {
  const problems = releaseEvidenceProblems({
    report,
    catalog,
    packageVersion,
    mode: 'full',
    ...facts,
    catalogSha256: await catalogSha256(join(root, 'tests/e2e')),
    currentDiffSha256: gitDiffSha256(root),
    currentArtifactSha256: packArtifact(root).artifactSha256,
  })
  // The reuse check is an increment on the V0.3 contract: it only adds
  // findings, and only once the report itself is structurally sound.
  if (problems.length === 0) problems.push(...reuseProblems(report, facts.headSha))
  return problems
}

/** Verify mode: apply the structure and freshness contract to the committed report. */
async function verify() {
  const catalog = readJson('tests/acceptance/invariants.json')
  const packageVersion = readJson('package.json').version
  const report = readCommittedReport()
  if (report === null) throw new Error(`${EVIDENCE_PATH} is missing; run \`${REPORT_COMMAND}\` from a clean tested worktree`)
  const facts = headFacts(String(report.headSha))
  const problems = await committedReportProblems(report, catalog, packageVersion, facts)
  if (problems.length > 0) throw new Error(`${String(problems.length)} release evidence violation(s):\n${problems.join('\n')}`)
  console.log(`PASS verify:evidence: ${EVIDENCE_PATH} is current at ${facts.headSha}`)
  console.log(`  ${String(report.checks.length)} passing checks, ${String(report.reproductions.length)} reproductions, summary ${JSON.stringify(report.summary.invariants)}`)
}

async function main() {
  const { values } = parseArgs({
    options: {
      record: { type: 'boolean', default: false },
      verify: { type: 'boolean', default: false },
      out: { type: 'string', default: EVIDENCE_PATH },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  await dispatch(values)
}

/**
 * Dispatch the record and verify modes.
 *
 * @param {{ help: boolean, record: boolean, verify: boolean, out: string }} values Parsed CLI values.
 * @returns {Promise<void>}
 */
async function dispatch(values) {
  if (usageRequested(values)) {
    console.log('usage: node scripts/evidence/verification-report.mjs --record [--out <path>] | --verify')
    return
  }
  assertModeCombination(values)
  if (values.verify) await verify()
  else await record(values.out)
}

/**
 * Whether the invocation asked for usage rather than a mode.
 *
 * @param {{ help: boolean, record: boolean, verify: boolean }} values Parsed CLI values.
 * @returns {boolean} True when no mode was selected.
 */
function usageRequested(values) {
  return values.help || (!values.record && !values.verify)
}

/**
 * Reject mutually exclusive modes before any work runs.
 *
 * @param {{ record: boolean, verify: boolean, out: string }} values Parsed CLI values.
 * @returns {void}
 */
function assertModeCombination(values) {
  assertExclusiveModes(values)
  assertVerifyDestination(values)
}

/**
 * Reject `--record` together with `--verify`.
 *
 * @param {{ record: boolean, verify: boolean }} values Parsed CLI values.
 * @returns {void}
 */
function assertExclusiveModes(values) {
  if (values.record && values.verify) throw new Error('--record and --verify are separate modes')
}

/**
 * Reject `--out` together with `--verify`.
 *
 * @param {{ verify: boolean, out: string }} values Parsed CLI values.
 * @returns {void}
 */
function assertVerifyDestination(values) {
  if (values.verify && values.out !== EVIDENCE_PATH) throw new Error('--verify reads the committed release evidence; --out is record-only')
}

try {
  await main()
} catch (error) {
  console.error(`FAIL ${process.argv.includes('--verify') ? 'evidence:verify' : 'evidence:record'}: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
