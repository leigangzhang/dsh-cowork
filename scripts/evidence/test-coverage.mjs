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
 * `npm run test:coverage` collects and then runs `coverage-check.mjs`; use
 * `--update-debt` after an intentional coverage change to refresh the reviewed
 * baseline. `--summary` suppresses the per-10-file progress and prints only the
 * final counts plus any coverage failures. The gate itself never writes the
 * baseline.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { mergeLcovRecords, parseLcov, renderLcov, totalsOf } from './coverage-lcov.mjs'
import { writeIstanbulCoverage } from './coverage-istanbul.mjs'
import { failureTail, runScript } from './cli-support.mjs'
import { gitState } from './git-state.mjs'
import { filesIn } from './file-walk.mjs'
import { commandRecord, hashInputs, resolveRunId, serializableTests, tapStatuses, writeLaneResult } from './lane-result.mjs'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root, used as the coverage working directory. */
export const REPO_ROOT = resolve(here, '../..')

/** Directory holding generated reports; it is gitignored. */
const COVERAGE_DIR = join(REPO_ROOT, 'coverage')

/** Merged unit report consumed by `coverage:check`. */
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

/**
 * Environment for one child test process.
 *
 * A collector can itself run inside `node --test` (the guard tests do); the
 * child runner must start fresh instead of inheriting the parent's
 * `NODE_TEST_*` context. A parent coverage run's `NODE_V8_COVERAGE` must not
 * receive the child's raw files either; the child writes its own LCOV report.
 */
export function childTestEnvironment(environment = process.env) {
  return Object.fromEntries(Object.entries(environment).filter(
    ([key]) => !key.startsWith('NODE_TEST_') && key !== 'NODE_V8_COVERAGE',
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
  return filesIn(directory, (name) => name.endsWith('.test.mjs'))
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
 * Read the layered identity passed by `test:coverage:layered`.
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
 * @returns {Promise<{code: number|null, output: string}>} Exit status and combined output.
 */
function runTestFile({ cwd, testFile, reportPath, tapPath, argsFor }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, argsFor(testFile, reportPath, tapPath), {
      cwd,
      env: childTestEnvironment(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    let overflow = false
    let timedOut = false
    let settled = false
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      callback(value)
    }
    const collect = (chunk) => {
      output += chunk.toString('utf8')
      if (Buffer.byteLength(output, 'utf8') > MAX_CHILD_OUTPUT_BYTES) {
        overflow = true
        child.kill('SIGKILL')
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, TEST_FILE_TIMEOUT_MS)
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
 * The first failure stops new work but lets in-flight children finish, so a
 * failing file does not leave orphan processes behind.
 *
 * @template T, R
 * @param {T[]} items Work items.
 * @param {number} limit Concurrency ceiling.
 * @param {(item: T, index: number) => Promise<R>} worker Work function.
 * @returns {Promise<R[]>} Results in item order.
 */
async function workerPool(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  let firstError = null
  const consume = async () => {
    while (firstError === null) {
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
  return results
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
 * @returns {Promise<{reportPath: string, metaPath: string, meta: object, records: Map, tests: Map<string, Map<string, boolean>>}>}
 * @throws {Error} when a test process fails or writes no report.
 */
export async function runUnitCoverage({
  cwd = REPO_ROOT,
  testFiles = testFilesIn(join(cwd, 'tests')),
  outputDir = COVERAGE_DIR,
  log = (message) => console.log(message),
  gateArtifact = gateArtifactFromEnv(),
  argsFor = unitCoverageArgs,
  jobs = resolveJobs(),
} = {}) {
  mkdirSync(outputDir, { recursive: true })
  const reportPath = join(outputDir, 'unit.lcov')
  const metaPath = join(outputDir, 'unit.json')
  rmSync(reportPath, { force: true })
  rmSync(metaPath, { force: true })
  const rawDir = join(outputDir, 'unit-raw')
  rmSync(rawDir, { recursive: true, force: true })
  mkdirSync(rawDir, { recursive: true })
  rmSync(join(outputDir, 'istanbul'), { recursive: true, force: true })
  const startedAt = new Date()
  const started = Date.now()
  const ordered = [...testFiles].sort()
  let completed = 0
  const measured = await workerPool(ordered, jobs, async (testFile, index) => {
    const reportPath = join(rawDir, reportSlug(index, testFile, cwd))
    const tapPath = tapPathOf(reportPath)
    const outcome = await runTestFile({ cwd, testFile, reportPath, tapPath, argsFor })
    if (outcome.code !== 0) {
      throw new Error(
        `unit coverage failed for ${relative(cwd, testFile)} (exit ${String(outcome.code)})\n${failureTail({ stdout: outcome.output })}`,
      )
    }
    if (!existsSync(reportPath)) {
      throw new Error(`unit coverage for ${relative(cwd, testFile)} wrote no LCOV report`)
    }
    if (!existsSync(tapPath)) {
      throw new Error(`unit coverage for ${relative(cwd, testFile)} wrote no TAP report`)
    }
    const record = parseLcov(readFileSync(reportPath, 'utf8'))
    const tests = tapStatuses(readFileSync(tapPath, 'utf8'))
    completed += 1
    if (completed % 10 === 0 || completed === ordered.length) log(`unit coverage: ${completed}/${ordered.length} test files`)
    return { record, tests }
  })
  const records = mergeLcovRecords(...measured.map((entry) => entry.record))
  const canonical = canonicalRecords(records)
  const tests = new Map(ordered.map((file, index) => [file, measured[index].tests]))
  const reportText = renderLcov(canonical)
  const diagnostics = totalsOf(records)
  writeFileSync(`${reportPath}.tmp`, reportText)
  renameSync(`${reportPath}.tmp`, reportPath)
  const istanbul = writeIstanbulCoverage({
    records,
    outputPath: join(outputDir, 'istanbul', 'coverage-final.json'),
    root: cwd,
  })
  const meta = {
    formatVersion: 1,
    lane: 'unit',
    command: 'node scripts/evidence/test-coverage.mjs',
    exitCode: 0,
    testFiles: ordered.length,
    jobs,
    nodeVersion: process.version,
    startedAt: startedAt.toISOString(),
    durationMs: Date.now() - started,
    artifact: gitState(cwd),
    gateArtifact,
    report: 'coverage/unit.lcov',
    istanbul: {
      report: ISTANBUL_REPORT_RELATIVE,
      files: istanbul.files,
      functions: istanbul.functions,
    },
    totals: { lines: totalsOf(canonical).lines },
    diagnostics: {
      branches: diagnostics.branches,
      functions: diagnostics.functions,
      note: 'V8 range numbering varies between processes; recorded for observation, never compared',
    },
    modules: records.size,
  }
  writeFileSync(`${metaPath}.tmp`, `${JSON.stringify(meta, null, 2)}\n`)
  renameSync(`${metaPath}.tmp`, metaPath)
  return { reportPath, metaPath, meta, records, tests }
}

function percentage(covered, total) {
  return total === 0 ? '100.00' : ((covered / total) * 100).toFixed(2)
}

/** Line totals over the gate's unit-owned files, excluding dev records. */
function ownerTotals(files) {
  const owned = files.filter((file) => file.lane === 'unit' && file.lines !== undefined)
  const total = owned.reduce((sum, file) => sum + file.lines.total, 0)
  const covered = owned.reduce((sum, file) => sum + file.lines.covered, 0)
  return { files: owned.length, total, covered }
}

async function main() {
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
  if (values.help) {
    console.log('usage: npm run test:coverage [-- --jobs <n>] [--summary] [--update-debt [--accept-regression]]')
    return
  }
  const jobs = resolveJobs({ jobs: values.jobs })
  const { meta, tests } = await runUnitCoverage({ jobs, ...(values.summary ? { log: () => {} } : {}) })
  const totals = meta.totals.lines
  const diagnostics = meta.diagnostics
  const { runCoverageCheck } = await import('./coverage-check.mjs')
  const result = runCoverageCheck({ cwd: REPO_ROOT, updateDebt: values['update-debt'], acceptRegression: values['accept-regression'] })
  const owned = ownerTotals(result.files)
  if (values.summary) {
    console.log(
      `unit coverage summary: ${meta.testFiles} test files, ${meta.modules} src modules, `
        + `line ${percentage(totals.covered, totals.total)}%, owner map ${owned.files} files line `
        + `${percentage(owned.covered, owned.total)}%`,
    )
  } else {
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
  }
  for (const failure of result.failures) console.error(`coverage: ${failure}`)
  if (!result.ok) {
    if (values.summary) console.error(`unit coverage: FAIL (${result.failures.length} coverage failures)`)
    process.exitCode = 1
    return
  }
  if (values.summary) console.log('unit coverage: PASS')
  writeLaneResult({
    cwd: REPO_ROOT,
    gateId: 'unit-coverage',
    runId: resolveRunId(),
    command: commandRecord({ cwd: REPO_ROOT }),
    results: {
      jobs,
      testFiles: serializableTests(tests, REPO_ROOT),
      totals: meta.totals,
      diagnostics: meta.diagnostics,
      modules: meta.modules,
      testFileCount: meta.testFiles,
    },
    inputsSha256: hashInputs(REPO_ROOT, ['package.json', 'tools/coverage-map.json', 'tools/coverage-debt.json']),
  })
}

runScript(import.meta.url, main, 'test-coverage')
