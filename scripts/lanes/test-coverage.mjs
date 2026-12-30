#!/usr/bin/env node
/**
 * Deterministic unit coverage lane and its gate entry point.
 *
 * The aggregate `node --test` coverage report is not reproducible: the runner's
 * per-child collection intermittently drops a whole test file, which is fatal
 * for a per-file gate. This lane runs every `*.test.mjs` in its own process,
 * writes one LCOV report per process, and merges the reports by union. Set
 * union makes the merged line set independent of process order and scheduling.
 *
 * The per-file processes run in a bounded asynchronous worker pool
 * (`--jobs`, `COVERAGE_JOBS`, or `min(parallelism - 1, 6)`). Files are sorted by
 * path before scheduling and reports are merged in that order, so the merged
 * LCOV and its totals do not depend on the concurrency level. Each child also
 * writes a TAP stream used to prove the exact test names the catalog cites ran;
 * that TAP data is what lets `evidence:compose` rebuild the unit rows from the
 * coverage lane instead of running the tests a second time.
 *
 * Scope: TypeScript files under `src/`; the owner map decides which lane owns
 * each file. The client TSX files are browser-rendered surfaces owned by
 * `test:browser`, and the six legacy M12 drivers are explicit `dev` entries.
 *
 * `npm run test:unit` collects and then runs `coverage-check.mjs`; use
 * `--update-debt` after an intentional coverage change to refresh the reviewed
 * baseline. `--summary` suppresses the per-module progress and console coverage
 * table and prints only the final counts plus any coverage failures. Test
 * output is grouped by the first two directories below `tests/`; the complete
 * per-module coverage table also appends to `GITHUB_STEP_SUMMARY` when Actions
 * sets it. The gate itself never writes the baseline.
 */
import { spawn } from 'node:child_process'
import { superviseUnit } from '../../tools/gates/process.mjs'
import { checkDeadline } from '../lib/build-record.mjs'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { startCoverage, independentEnvironment, finishCoverage, exportCoverage, publishStandalone, coveragePaths, UNIT } from '../../tools/gates/coverage-bundle.mjs'
import { branchTotals, functionTotals, lineTotals, mergeLcovRecords, parseLcov, renderLcov, totalsOf } from '../lib/coverage-lcov.mjs'
import { istanbulCoverageFromRecords } from '../lib/coverage-istanbul.mjs'
import { failureTail, runScript } from '../lib/cli-support.mjs'
import { gitState, sha256 } from '../lib/identity.mjs'
import { filesIn, gitListedFiles } from '../lib/file-walk.mjs'
import { commandRecord, hashInputs, laneIdentity, resolveRunId, serializableTests, tapStatuses, writeLaneResult } from '../lib/lane-result.mjs'
import { reportBudgetWarnings, writeJobSummary, writeSummaryFragment } from '../lib/job-summary.mjs'
import { renderUnitSummary } from '../lib/gate-summary-fragments.mjs'
import { LANE_ENV_PREFIX } from '../lib/lane-environment.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root, used as the coverage working directory. */
export const REPO_ROOT = resolve(here, '../..')

/** Default line sink; identity is used to gate TTY-only live progress. */
const defaultLog = (message) => console.log(message)

/** Directory holding generated reports; it is gitignored. */
const COVERAGE_DIR = join(REPO_ROOT, 'coverage')

/** Merged unit report consumed by `evidence:coverage-check`. */
const UNIT_REPORT = join(COVERAGE_DIR, 'unit.lcov')

/** Istanbul report consumed by the hosted `code-health` audit's CRAP scoring. */
const ISTANBUL_REPORT = join(COVERAGE_DIR, 'istanbul', 'coverage-final.json')

/** Repository-relative name recorded in `coverage/unit.json`. */
const ISTANBUL_REPORT_RELATIVE = 'coverage/istanbul/coverage-final.json'

/** Upper bound for one test-file process, including a booting host smoke. */
const TEST_FILE_TIMEOUT_MS = 300_000

/** Upper bound for one child's buffered output; a runaway reporter fails the lane. */
const MAX_CHILD_OUTPUT_BYTES = 64 * 1024 * 1024

/** The default pool ceiling; more workers than this do not shorten the lane. */
const DEFAULT_MAX_JOBS = 6

const TEST_FILE_MAX_LINES = 1_200

/** The guard checks every regular test file, including files outside Git's inventory. */
export function testFileBudgetWarnings(cwd) {
  const files = filesIn(join(cwd, 'tests'), (name) => name.endsWith('.test.mjs'))
  if (files.length === 0) throw new Error('no test files found under tests/')
  const warnings = []
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    const lines = (text.match(/\n/g) ?? []).length + Number(text !== '' && !text.endsWith('\n'))
    if (lines > TEST_FILE_MAX_LINES) {
      const path = relative(cwd, file).split(sep).join('/')
      warnings.push(`${path}: ${lines} lines, budget is ${TEST_FILE_MAX_LINES}`)
    }
  }
  return warnings
}

/**
 * Environment for one child test process.
 *
 * A collector can itself run inside `node --test` (the guard tests do); the
 * child runner must start fresh instead of inheriting the parent's
 * `NODE_TEST_*` context. A parent coverage run's `NODE_V8_COVERAGE` must not
 * receive the child's raw files either; the child writes its own LCOV report.
 * Every `DSH_*` lane switch is stripped at this boundary too: the nightly lane
 * exports strictness and summary ownership for its host channels, and a unit
 * test must enable one of those behaviors explicitly.
 */
export function childTestEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(
    ([key]) => !key.startsWith('NODE_TEST_')
      && key !== 'NODE_V8_COVERAGE'
      && key !== 'GITHUB_STEP_SUMMARY'
      && !key.startsWith(LANE_ENV_PREFIX),
  ))
}

/**
 * Every `*.test.mjs` below `directory`, recursively, as sorted absolute paths.
 *
 * This mirrors `node --test tests/`: moving a test into a subdirectory must not
 * silently drop it from the coverage lane. Support modules are not test files
 * and stay excluded by the `*.test.mjs` suffix.
 */
export function testFilesIn(directory) {
  const listed = gitListedFiles(directory)
  if (listed === null) return filesIn(directory, (name) => name.endsWith('.test.mjs'))
  const matched = listed.filter((rel) => rel.endsWith('.test.mjs'))
  const absolute = matched.map((rel) => join(directory, rel))
  for (const file of absolute) {
    if (existsSync(file)) continue
    const rel = relative(directory, file).split(/[\\/]+/u).join('/')
    throw new Error(`unit coverage input "tests/${rel}" is missing from the worktree`)
  }
  return absolute.sort()
}

/**
 * The test module of one test file: the first two directory levels below
 * `tests/` (for example `tests/domains/isolation` or `tests/guards`). Top-level
 * test files belong to `tests`.
 *
 * @param {string} testFile Absolute test file path.
 * @param {string} [cwd] Repository root.
 * @returns {string} Module label used for grouped logging.
 */
export function testModuleOf(testFile, cwd = REPO_ROOT) {
  const relativePath = relative(cwd, testFile).split(/[\\/]+/u)
  const testsIndex = relativePath.indexOf('tests')
  if (testsIndex < 0) return 'tests'
  const parts = relativePath.slice(testsIndex + 1)
  const directories = parts.slice(0, -1).slice(0, 2)
  return directories.length === 0 ? 'tests' : ['tests', ...directories].join('/')
}

/**
 * The first `not ok` test name found in TAP text, or null when absent.
 *
 * @param {string} tapText TAP reporter output.
 * @param {string} [output] Fallback process output.
 * @returns {string|null} First failing test name.
 */
export function firstNotOkName(tapText, output = '') {
  for (const text of [tapText, output]) {
    const match = /^\s*not ok \d+ - (.+)$/mu.exec(String(text ?? ''))
    if (match !== null) return match[1].trim()
  }
  return null
}

/**
 * Node argv for one test file's LCOV report.
 *
 * The spec reporter stays on stdout so a failing file still explains itself;
 * the lcov reporter owns the per-process report file. When `tapPath` is given,
 * a TAP stream is captured too, so the cited test names can be verified without
 * a second run of the same file.
 *
 * @param {string} testFile Absolute test file path.
 * @param {string} reportPath Absolute LCOV destination.
 * @param {string} [tapPath] Absolute TAP destination.
 * @returns {string[]}
 */
export function unitCoverageArgs(testFile, reportPath, tapPath) {
  const args = [
    '--experimental-test-coverage',
    '--test-coverage-include=src/**/*.ts',
    '--test-reporter=lcov',
    `--test-reporter-destination=${reportPath}`,
  ]
  if (tapPath !== undefined) {
    args.push('--test-reporter=tap', `--test-reporter-destination=${tapPath}`)
  }
  args.push('--test-reporter=spec', '--test-reporter-destination=stdout', '--test', testFile)
  return args
}

/**
 * Read the layered identity passed by `coverage:layered`.
 *
 * A malformed value fails closed: a lane must never report an identity it did
 * not receive.
 */
export function gateArtifactFromEnv(environment = process.env) {
  const raw = environment.COVERAGE_GATE_ARTIFACT
  if (raw === undefined || raw === '') return null
  const parsed = JSON.parse(raw)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('COVERAGE_GATE_ARTIFACT must hold a JSON object')
  }
  return parsed
}

/**
 * The worker count for one run.
 *
 * `--jobs` wins over `COVERAGE_JOBS`; both must be positive integers. The
 * default leaves one core for the parent and never exceeds
 * {@link DEFAULT_MAX_JOBS}.
 *
 * @param {object} [input]
 * @param {string} [input.jobs] Explicit `--jobs` value.
 * @param {Record<string, string|undefined>} [input.environment] Environment.
 * @param {number} [input.parallelism] Available parallelism, injectable for tests.
 * @returns {number} Positive worker count.
 */
export function resolveJobs({ jobs, environment = process.env, parallelism = availableParallelism() } = {}) {
  const configured = jobs ?? (environment.COVERAGE_JOBS !== '' ? environment.COVERAGE_JOBS : undefined)
  if (configured === undefined || configured === null) {
    return Math.max(1, Math.min(parallelism - 1, DEFAULT_MAX_JOBS))
  }
  const parsed = Number(configured)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`worker count must be a positive integer, got ${JSON.stringify(configured)}`)
  }
  return parsed
}

function reportSlug(index, testFile, cwd) {
  const relativePath = relative(cwd, testFile).split(/[^A-Za-z0-9._-]+/).join('_')
  return `${String(index).padStart(2, '0')}-${relativePath}.lcov`
}

/** The per-file TAP sidecar beside its LCOV report. */
function tapPathOf(reportPath) {
  return reportPath.replace(/\.lcov$/u, '.tap')
}

/**
 * Canonicalize the merged records for the gate artifact.
 *
 * Line hit counts are execution counts, and some tests call a helper a
 * different number of times depending on scheduling; the gate only needs
 * covered/uncovered, so every nonzero count becomes 1. V8 block and function
 * range numbering also varies between processes, so branch/function records are
 * dropped from the artifact and reported separately as diagnostics.
 *
 * @param {Map<string, {lines: Map<number, number>, branches: Map<string, number>, functions: Map<string, number>}>} records Merged records.
 * @returns {Map<string, {lines: Map<number, number>, branches: Map<string, number>, functions: Map<string, number>}>} Records with stable line-only data.
 */
function canonicalRecords(records) {
  const canonical = new Map()
  for (const [file, record] of records) {
    const lines = new Map()
    for (const [line, count] of record.lines) lines.set(line, count > 0 ? 1 : 0)
    canonical.set(file, { lines, branches: new Map(), functions: new Map() })
  }
  return canonical
}

/**
 * Run one test file in its own process, bounded by a timeout and an output cap.
 *
 * @param {object} input
 * @param {string} input.cwd Repository root.
 * @param {string} input.testFile Absolute test file path.
 * @param {string} input.reportPath LCOV destination.
 * @param {string} input.tapPath TAP destination.
 * @param {(testFile: string, reportPath: string, tapPath: string) => string[]} input.argsFor Argv seam.
 * @param {Record<string, string|undefined>} [input.environment] Parent environment.
 * @returns {Promise<{code: number|null, output: string}>} Exit status and combined output.
 */
async function runTestFile({ cwd, testFile, reportPath, tapPath, argsFor, environment = process.env, control, index }) {
  const slot = 'unit:' + String(index)
  if (control) {
    await control.relay?.(slot, 'reserve')
    checkDeadline(control.deadline, control.signal)
  }
  const child = spawn(process.execPath, argsFor(testFile, reportPath, tapPath), {
    cwd,
    env: childTestEnvironment(environment),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const result = collectTestOutput(child, cwd, testFile, control)
  if (!control) return result
  const [outcome, cleanup] = await Promise.allSettled([result, superviseUnit(control, child, slot)])
  if (cleanup.status === 'rejected') throw cleanup.reason
  if (outcome.status === 'rejected') throw outcome.reason
  return outcome.value
}

function collectTestOutput(child, cwd, testFile, control) {
  return new Promise((resolvePromise, reject) => {
    let output = ''
    let overflow = false
    let timedOut = false
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      control?.signal.removeEventListener('abort', cancel)
      callback(value)
    }
    const cancel = () => finish(reject, control.signal.reason)
    const stop = reason => {
      if (control) control.cancel(new Error(reason))
      else child.kill('SIGKILL')
    }
    const collect = (chunk) => {
      if (overflow) return
      output += chunk.toString('utf8')
      if (Buffer.byteLength(output, 'utf8') > MAX_CHILD_OUTPUT_BYTES) {
        overflow = true
        stop('unit coverage output limit exceeded')
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      stop('unit coverage timed out')
    }, TEST_FILE_TIMEOUT_MS)
    control?.signal.addEventListener('abort', cancel, { once: true })
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', (error) => finish(reject, error))
    child.on('close', (code) => {
      if (overflow) finish(reject, new Error(`unit coverage for ${relative(cwd, testFile)} exceeded the output limit`))
      else if (timedOut) finish(reject, new Error(`unit coverage for ${relative(cwd, testFile)} timed out after ${String(TEST_FILE_TIMEOUT_MS)} ms`))
      else finish(resolvePromise, { code, output })
    })
  })
}

/**
 * Run `worker` over `items` with at most `limit` in flight, preserving order.
 *
 * Per-file failures are returned as outcomes so every test file finishes; a
 * throwing worker still stops new work and lets in-flight children finish.
 *
 * @template T, R
 * @param {T[]} items Work items.
 * @param {number} limit Concurrency ceiling.
 * @param {(item: T, index: number) => Promise<R>} worker Work function.
 * @returns {Promise<R[]>} Results in item order.
 */
async function workerPool(items, limit, worker, control) {
  const results = new Array(items.length)
  let next = 0
  let firstError = null
  const consume = async () => {
    while (firstError === null && !control?.signal.aborted) {
      const index = next
      next += 1
      if (index >= items.length) return
      try {
        results[index] = await worker(items[index], index)
      } catch (error) {
        firstError ??= error
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, consume))
  if (firstError !== null) throw firstError
  control?.signal.throwIfAborted()
  return results
}

/** Build the per-module counters from the sorted test file list. */
function createModuleGroups(ordered, cwd) {
  const groups = new Map()
  for (const testFile of ordered) {
    const module = testModuleOf(testFile, cwd)
    const group = groups.get(module) ?? {
      module,
      total: 0,
      completed: 0,
      failures: [],
      startedAtMs: null,
      finishedAtMs: null,
      durationMs: 0,
    }
    group.total += 1
    groups.set(module, group)
  }
  return groups
}

function updateGroupTiming(group, startedAt, finishedAt) {
  group.startedAtMs = group.startedAtMs === null ? startedAt : Math.min(group.startedAtMs, startedAt)
  group.finishedAtMs = Math.max(group.finishedAtMs ?? finishedAt, finishedAt)
}

function finishAttempt(group, log, environment, result) {
  group.completed += 1
  group.durationMs = group.finishedAtMs - group.startedAtMs
  if (group.completed === group.total) emitModuleGroup(group, log, environment)
  return result
}

function thrownFailure(relativeFile, error) {
  const message = error instanceof Error ? error.message : String(error)
  return { ok: false, failure: { file: relativeFile, firstNotOk: null, message }, error: message }
}

function failedFileOutcome({ relativeFile, reportPath, tapPath, outcome }) {
  if (outcome.code !== 0) {
    const tapText = existsSync(tapPath) ? readFileSync(tapPath, 'utf8') : ''
    const firstNotOk = firstNotOkName(tapText, outcome.output)
    return {
      ok: false,
      failure: { file: relativeFile, firstNotOk, message: `exit ${String(outcome.code)}` },
      error: `unit coverage failed for ${relativeFile} (exit ${String(outcome.code)})\n${failureTail({ stdout: outcome.output })}`,
    }
  }
  const missing = !existsSync(reportPath) ? 'LCOV' : 'TAP'
  const message = `unit coverage for ${relativeFile} wrote no ${missing} report`
  return { ok: false, failure: { file: relativeFile, firstNotOk: null, message }, error: message }
}

function classifyAttempt({ cwd, testFile, reportPath, tapPath, outcome }) {
  const relativeFile = relative(cwd, testFile)
  if (outcome.code === 0 && existsSync(reportPath) && existsSync(tapPath)) {
    return {
      ok: true,
      record: parseLcov(readFileSync(reportPath, 'utf8')),
      tests: tapStatuses(readFileSync(tapPath, 'utf8')),
    }
  }
  return failedFileOutcome({ relativeFile, reportPath, tapPath, outcome })
}

async function measureTestFile({ cwd, rawDir, moduleGroups, argsFor, environment, log, testFile, index, control }) {
  const group = moduleGroups.get(testModuleOf(testFile, cwd))
  const reportPath = join(rawDir, reportSlug(index, testFile, cwd))
  const tapPath = tapPathOf(reportPath)
  const relativeFile = relative(cwd, testFile)
  const startedAt = Date.now()
  let result
  try {
    const outcome = await runTestFile({ cwd, testFile, reportPath, tapPath, argsFor, environment, control, index })
    result = classifyAttempt({ cwd, testFile, reportPath, tapPath, outcome })
  } catch (error) {
    control?.signal.throwIfAborted()
    result = thrownFailure(relativeFile, error)
  }
  updateGroupTiming(group, startedAt, Date.now())
  if (!result.ok) group.failures.push(result.failure)
  return finishAttempt(group, log, environment, result)
}

/** Emit one completed test module block; Actions wraps it in a collapsible group. */
function emitModuleGroup(group, log, environment) {
  const status = group.failures.length === 0 ? 'ok' : 'FAIL'
  const seconds = (group.durationMs / 1000).toFixed(2)
  const summary = `${group.module}  ${String(group.total)} files  ${status}  ${seconds}s`
  const actions = environment.GITHUB_ACTIONS === 'true'
  group.failures.sort((left, right) => left.file.localeCompare(right.file))
  if (actions) log(`::group::${group.module}`)
  log(summary)
  for (const failure of group.failures) {
    const detail = failure.firstNotOk === null
      ? `  FAIL ${failure.file} (${failure.message})`
      : `  FAIL ${failure.file} (first not ok: ${failure.firstNotOk})`
    log(detail)
  }
  if (actions) log('::endgroup::')
}

function publishCoverageFile(rawDir, destination, contents) {
  const temporary = join(rawDir, 'publish.tmp')
  writeFileSync(temporary, contents)
  renameSync(temporary, destination)
}

async function measureFiles({ ordered, jobs, cwd, rawDir, moduleGroups, argsFor, environment, log, isTTY, progressWrite, control }) {
  const showProgress = isTTY && environment.GITHUB_ACTIONS !== 'true' && log === defaultLog
  let progressDone = 0
  let progressShown = false
  const clearProgress = () => {
    if (!progressShown) return
    progressWrite('\r\x1b[K')
    progressShown = false
  }
  const logLine = (line) => {
    clearProgress()
    log(line)
  }
  const renderProgress = () => {
    if (!showProgress) return
    progressWrite(`\r\x1b[Kunit coverage: ${String(progressDone)}/${String(ordered.length)} test files`)
    progressShown = true
  }
  const measured = await workerPool(ordered, jobs, async (testFile, index) => {
    const result = await measureTestFile({
      cwd,
      rawDir,
      moduleGroups,
      argsFor,
      environment,
      log: logLine,
      control,
      testFile,
      index,
    })
    progressDone += 1
    renderProgress()
    return result
  }, control)
  clearProgress()
  return measured
}

async function prepareUnitOutput(cwd, outputDir, attempt, environment) {
  if (outputDir === undefined) {
    attempt ??= await startCoverage(cwd, UNIT, environment)
    outputDir = attempt.dir
    if (!attempt.scheduled) environment = independentEnvironment(environment)
  }
  mkdirSync(outputDir, { recursive: true })
  const reportPath = join(outputDir, 'unit.lcov')
  const metaPath = join(outputDir, 'unit.json')
  rmSync(reportPath, { force: true })
  rmSync(metaPath, { force: true })
  const gateRun = attempt?.ref.runId ?? (environment.DSH_GATE_RUN?.trim() || null)
  const rawDir = join(outputDir, 'unit-raw', gateRun ?? 'local')
  rmSync(rawDir, { recursive: true, force: true })
  mkdirSync(rawDir, { recursive: true })
  rmSync(join(outputDir, 'istanbul'), { recursive: true, force: true })
  return { outputDir, attempt, environment, reportPath, metaPath, rawDir, gateRun }
}

/**
 * Run every test file in its own process and merge the LCOV reports.
 *
 * @param {object} [options]
 * @param {string} [options.cwd] Repository root.
 * @param {string[]} [options.testFiles] Override discovery; order is normalized by sorting.
 * @param {string} [options.outputDir] Report directory, including `unit-raw`.
 * @param {(message: string) => void} [options.log] Progress sink.
 * @param {object|null} [options.gateArtifact] Identity bound by the layered runner.
 * @param {(testFile: string, reportPath: string, tapPath: string) => string[]} [options.argsFor] Argv seam for the missing-report control.
 * @param {number} [options.jobs] Worker count; defaults to {@link resolveJobs}.
 * @param {boolean} [options.isTTY] Show single-line live progress only on a TTY.
 * @param {(text: string) => void} [options.progressWrite] Progress stream sink.
 * @returns {Promise<{reportPath: string, metaPath: string, meta: object, records: Map, tests: Map<string, Map<string, boolean>>}>}
 * @throws {Error} when a test process fails or writes no report.
 */
export async function runUnitCoverage({
  cwd = REPO_ROOT,
  testFiles = testFilesIn(join(cwd, 'tests')),
  outputDir,
  log = defaultLog,
  gateArtifact = gateArtifactFromEnv(),
  argsFor = unitCoverageArgs,
  jobs = resolveJobs(),
  environment = process.env,
  attempt,
  control,
  isTTY = process.stdout.isTTY === true,
  progressWrite = (text) => process.stdout.write(text),
} = {}) {
  control?.signal.throwIfAborted()
  const output = await prepareUnitOutput(cwd, outputDir, attempt, environment)
  const { reportPath, metaPath, rawDir, gateRun } = output
  outputDir = output.outputDir
  attempt = output.attempt
  environment = output.environment
  const startedAt = new Date()
  const started = Date.now()
  const ordered = [...testFiles].sort()
  const moduleGroups = createModuleGroups(ordered, cwd)
  const measured = await measureFiles({ ordered, jobs, cwd, rawDir, moduleGroups, argsFor, environment, log, isTTY, progressWrite, control })
  control?.signal.throwIfAborted()
  const failures = measured.filter((entry) => !entry.ok)
  if (failures.length > 0) throw new Error(failures.map((entry) => entry.error).join('\n'))
  const records = mergeLcovRecords(...measured.map((entry) => entry.record))
  const canonical = canonicalRecords(records)
  const tests = new Map(ordered.map((file, index) => [file, measured[index].tests]))
  const reportText = renderLcov(canonical)
  const diagnostics = totalsOf(records)
  control?.signal.throwIfAborted()
  publishCoverageFile(rawDir, reportPath, reportText)
  const istanbul = istanbulCoverageFromRecords(records, { root: cwd })
  const istanbulEntries = Object.values(istanbul)
  const istanbulBytes = `${JSON.stringify(istanbul)}\n`
  const istanbulPath = join(outputDir, 'istanbul', 'coverage-final.json')
  mkdirSync(dirname(istanbulPath), { recursive: true })
  publishCoverageFile(rawDir, istanbulPath, istanbulBytes)
  const meta = {
    formatVersion: 1,
    lane: 'unit',
    command: 'node scripts/lanes/test-coverage.mjs',
    exitCode: 0,
    testFiles: ordered.length,
    jobs,
    nodeVersion: process.version,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - started,
    artifact: gitState(cwd),
    gateArtifact,
    gateRun,
    report: 'coverage/unit.lcov',
    istanbul: {
      report: ISTANBUL_REPORT_RELATIVE,
      files: istanbulEntries.length,
      functions: istanbulEntries.reduce((total, entry) => total + Object.keys(entry.fnMap).length, 0),
      sha256: sha256(istanbulBytes),
    },
    totals: { lines: totalsOf(canonical).lines },
    diagnostics: {
      branches: diagnostics.branches,
      functions: diagnostics.functions,
      note: 'V8 range numbering varies between processes; recorded for observation, never compared',
    },
    modules: records.size,
  }
  publishCoverageFile(rawDir, metaPath, `${JSON.stringify(meta, null, 2)}\n`)
  rmSync(rawDir, { recursive: true, force: true })
  control?.signal.throwIfAborted()
  const bundle = attempt ? finishCoverage(attempt) : null
  return { reportPath, metaPath, meta, records, tests, bundle, scheduled: attempt?.scheduled }
}
function percentage(covered, total) {
  return total === 0 ? '100.00' : ((covered / total) * 100).toFixed(2)
}

/** The `src/` bucket for one coverage record: first-level subdirectory, or `src`. */
export function srcModuleOf(file) {
  const parts = String(file).split('/')
  if (parts[0] !== 'src') return parts[0] ?? '(unknown)'
  return parts.length > 2 ? `src/${parts[1]}` : 'src'
}

/**
 * Aggregate line, branch, and function totals per `src/` first-level module.
 *
 * @param {Map<string, object>} records Merged LCOV records.
 * @returns {Array<{module: string, files: number, lines: {total: number, covered: number},
 *   branches: {total: number, covered: number}, functions: {total: number, covered: number}}>}
 *   Rows sorted by module name.
 */
export function coverageModuleRows(records) {
  const buckets = new Map()
  for (const [file, record] of records) {
    const module = srcModuleOf(file)
    const row = buckets.get(module) ?? {
      module,
      files: 0,
      lines: { total: 0, covered: 0 },
      branches: { total: 0, covered: 0 },
      functions: { total: 0, covered: 0 },
    }
    row.files += 1
    for (const [key, totals] of [['lines', lineTotals], ['branches', branchTotals], ['functions', functionTotals]]) {
      const value = totals(record)
      row[key].total += value.total
      row[key].covered += value.covered
    }
    buckets.set(module, row)
  }
  return [...buckets.values()].sort((left, right) => left.module.localeCompare(right.module))
}

/** Render the per-module coverage table printed in the console. */
export function formatCoverageModuleTable(rows) {
  const columns = ['module', 'files', 'lines', 'branches', 'functions']
  const widths = [Math.max(6, ...rows.map((row) => row.module.length)), 5, 8, 9, 10]
  const render = (cells) => cells
    .map((cell, index) => (index === 0 ? cell.padEnd(widths[0]) : cell.padStart(widths[index])))
    .join('  ')
  const lines = ['coverage by src module:', `  ${render(columns)}`]
  for (const row of rows) {
    lines.push(`  ${render([
      row.module,
      String(row.files),
      `${percentage(row.lines.covered, row.lines.total)}%`,
      `${percentage(row.branches.covered, row.branches.total)}%`,
      `${percentage(row.functions.covered, row.functions.total)}%`,
    ])}`)
  }
  return lines.join('\n')
}

function recordUnitSummary({ unit, environment = process.env }) {
  if (writeSummaryFragment('test-unit', { job: 'unit', unit }, { environment })) return
  if (environment.DSH_JOB_SUMMARY_EXTERNAL === '1') return
  writeJobSummary(renderUnitSummary({
    unit,
    event: environment.GITHUB_EVENT_NAME ?? 'local',
    base: unit.base ?? null,
    head: unit.head ?? null,
  }), { environment })
}

/** Line totals over the gate's unit-owned files, excluding dev records. */
function ownerTotals(files) {
  const owned = files.filter((file) => file.lane === 'unit' && file.lines !== undefined)
  let total = 0
  let covered = 0
  for (const file of owned) {
    total += file.lines.total
    covered += file.lines.covered
  }
  return { files: owned.length, total, covered }
}

function parseCoverageCli() {
  const { values } = parseArgs({
    options: {
      'update-debt': { type: 'boolean', default: false },
      'accept-regression': { type: 'boolean', default: false },
      summary: { type: 'boolean', default: false },
      jobs: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  return values
}

async function collectUnitRun(jobs, values) {
  try {
    return await runUnitCoverage({
      jobs,
      environment: process.env,
      ...(values.summary ? { log: () => {} } : {}),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    recordUnitSummary({
      unit: { ok: false, jobs, errors: [message], owner: null, modules: [], base: process.env.BASE_SHA ?? null, head: null },
    })
    throw error
  }
}

async function runCoverageResult(values, bundle) {
  const { runCoverageCheck, COVERAGE_PATHS } = await import('../lib/coverage-check.mjs')
  return runCoverageCheck({
    cwd: REPO_ROOT,
    paths: { ...COVERAGE_PATHS, ...coveragePaths(bundle) },
    reports: { unit: bundle, unitMeta: bundle.meta },
    updateDebt: values['update-debt'],
    acceptRegression: values['accept-regression'],
  })
}

function unitOutcome({ meta, records, result, owned, jobs }) {
  return {
    ok: result.ok,
    testFiles: meta.testFiles,
    jobs,
    durationMs: meta.durationMs,
    modules: coverageModuleRows(records),
    owner: {
      ok: result.ok,
      files: owned.files,
      covered: owned.covered,
      total: owned.total,
      failures: result.failures,
    },
    base: meta.gateArtifact?.resolved?.baseSha ?? process.env.BASE_SHA ?? null,
    head: meta.artifact?.head ?? null,
  }
}

function printCoverageReport({ values, meta, jobs, owned, records, totals, diagnostics }) {
  if (values.summary) {
    console.log(
      `unit coverage summary: ${meta.testFiles} test files, ${meta.modules} src modules, `
        + `line ${percentage(totals.covered, totals.total)}%, owner map ${owned.files} files line `
        + `${percentage(owned.covered, owned.total)}%`,
    )
    return
  }
  console.log(
    `all src records: ${meta.modules} modules, line ${percentage(totals.covered, totals.total)}% `
      + `(${totals.covered}/${totals.total}), branch ${percentage(diagnostics.branches.covered, diagnostics.branches.total)}%, `
      + `function ${percentage(diagnostics.functions.covered, diagnostics.functions.total)}% (observed ranges)`,
  )
  console.log(`unit coverage: ${meta.testFiles} test files on ${jobs} worker(s), report ${relative(REPO_ROOT, UNIT_REPORT)} in ${String(meta.durationMs)} ms`)
  console.log(`istanbul coverage: ${meta.istanbul.files} files, ${meta.istanbul.functions} functions -> ${relative(REPO_ROOT, ISTANBUL_REPORT)}`)
  console.log(
    `unit coverage (owner map): ${owned.files} files, line ${percentage(owned.covered, owned.total)}% `
      + `(${owned.covered}/${owned.total})`,
  )
  console.log(formatCoverageModuleTable(coverageModuleRows(records)))
}

function reportCoverageFailures(result, values) {
  for (const failure of result.failures) console.error(`coverage: ${failure}`)
  if (result.ok) return true
  if (values.summary) console.error(`unit coverage: FAIL (${result.failures.length} coverage failures)`)
  process.exitCode = 1
  return false
}

export function writeCoverageLane({ jobs, tests, meta, bundle }) {
  writeLaneResult({
    cwd: REPO_ROOT,
    gateId: 'test-unit',
    identity: laneIdentity(REPO_ROOT),
    runId: bundle.ref.runId,
    command: commandRecord({ cwd: REPO_ROOT }),
    results: {
      jobs,
      coverageRef: bundle.ref,
      testFiles: serializableTests(tests, REPO_ROOT),
      totals: meta.totals,
      diagnostics: meta.diagnostics,
      modules: meta.modules,
      testFileCount: meta.testFiles,
    },
    inputsSha256: hashInputs(REPO_ROOT, ['package.json', 'tools/coverage-map.json', 'tools/coverage-debt.json']),
  })
}

async function main() {
  const values = parseCoverageCli()
  if (values.help) {
    console.log('usage: npm run test:unit [-- --jobs <n>] [--summary] [--update-debt [--accept-regression]]')
    return
  }
  const jobs = resolveJobs({ jobs: values.jobs })
  // Successful child output stays in the test runner, so publish warnings here.
  reportBudgetWarnings('unit', testFileBudgetWarnings(REPO_ROOT))
  const { meta, tests, records, bundle, scheduled } = await collectUnitRun(jobs, values)
  const result = await runCoverageResult(values, bundle)
  const owned = ownerTotals(result.files)
  recordUnitSummary({ unit: unitOutcome({ meta, records, result, owned, jobs }) })
  printCoverageReport({
    values,
    meta,
    jobs,
    owned,
    records,
    totals: meta.totals.lines,
    diagnostics: meta.diagnostics,
  })
  if (!reportCoverageFailures(result, values)) return
  if (values.summary) console.log('unit coverage: PASS')
  if (values['update-debt']) {
    const { measureInputs } = await import('../../tools/gates/coverage-bundle.mjs')
    if (measureInputs(REPO_ROOT).identity.inputs !== bundle.manifest.identity.inputs) {
      console.log('Coverage debt changed. Run test:unit again to measure the updated inputs.')
      return
    }
  }
  writeCoverageLane({ jobs, tests, meta, bundle })
  exportCoverage(REPO_ROOT, bundle)
  if (!scheduled) await publishStandalone(REPO_ROOT, [bundle.ref])
}
runScript(import.meta.url, main, 'test-coverage')
