/**
 * The mutation run: generate mutants for a scope, run only the tests that
 * executed each mutated line, classify every mutant, and write the run ledger.
 *
 * Mutants run in a small worker pool, one project copy per worker. M1 measured
 * the `node --test` process start as the dominant cost, so a single sequential
 * loop cannot finish the M2 scope inside the plan's time budget; the copies keep
 * the workers independent, and the ledger records the concurrency so no later
 * reader compares these timings with a serial run.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { EMPTY_BASELINE, mutationGateProblems, ratchetProblems, readMutationBaseline, scoreOf } from './baseline.mjs'
import { applyMutation, collectMutants, hasParseErrors, inChangedLines, parseSource } from './operators.mjs'
import {
  buildSelection,
  candidateTests,
  childEnvironment,
  copyProject,
  filesMatching,
  gitChangedLineRanges,
  gitShowText,
  machineFacts,
  removeProjectCopy,
} from './project.mjs'

/** The default M2 scope: the domain and store trees M1 §4 names. */
export const DEFAULT_FILE_PATTERNS = Object.freeze(['src/domains/**', 'src/store/**'])

/** The default test glob; `--tests` replaces it for the lab run. */
export const DEFAULT_TEST_PATTERNS = Object.freeze(['tests/**'])

/** The floor under a per-file timeout, so a tiny baseline still boots Node. */
const MIN_TIMEOUT_MS = 2_000

/** How much slower than the baseline one mutant may be before it counts as a timeout. */
const TIMEOUT_RATIO = 3

/** How much slack the timeout adds on top of the scaled baseline. */
const TIMEOUT_SLACK_MS = 2_000

/** The default worker count: leave the machine room for the test children. */
const MAX_WORKERS = 8

/**
 * The floor under a rechecked timeout. A mutant that still runs out of a full
 * minute with almost no other load is a hang the tests detect, not load noise.
 */
const RECHECK_MIN_TIMEOUT_MS = 60_000

/** The workers that recheck timeouts: few, so the recheck does not recreate the load. */
const RECHECK_WORKERS = 2

/**
 * The ledger id: the UTC start stamp M1 §5 uses, with `:` and fractional
 * seconds replaced so the file name is portable.
 *
 * @param {Date} [now] Clock.
 * @returns {string} Run id.
 */
export function mutationRunId(now = new Date()) {
  return now.toISOString().replace(/\.\d+Z$/u, 'Z').replaceAll(':', '-')
}

/**
 * The worker count for one run.
 *
 * The heavy lock already guarantees this is the only heavy job on the machine;
 * the pool keeps the CPU busy without starving the test child processes, and the
 * ledger records the worker count because timings are not comparable across it.
 *
 * @param {number} [availableCpus] CPU count, injectable for tests.
 * @returns {number} Worker count.
 */
export function defaultConcurrency(availableCpus = cpus().length) {
  return Math.max(1, Math.min(MAX_WORKERS, availableCpus - 1))
}

/**
 * The relative files under `root` that match the scope patterns.
 *
 * TypeScript sources only: a `.d.ts` file has no runtime behavior to mutate.
 *
 * @param {{root: string, patterns: string[]}} options Scope.
 * @returns {string[]} Sorted relative files.
 */
export function scopeFiles({ root, patterns }) {
  return filesMatching(root, patterns).filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts'))
}

/**
 * Apply the changed-line scope of one base ref to a file's mutants.
 *
 * @param {{root: string, base: string, file: string, mutants: object[]}} options File query.
 * @returns {object[]} Mutants on changed lines.
 */
export function mutantsOnChangedLines({ root, base, file, mutants }) {
  const ranges = gitChangedLineRanges({ cwd: root, base, file })
  return ranges === null ? mutants : mutants.filter((mutant) => inChangedLines(mutant, ranges))
}

/**
 * The registered equivalent key of one mutant site.
 *
 * @param {{file: string, operator: string, fingerprint: string}} site Site identity.
 * @returns {string} Registry key.
 */
export function equivalentKey({ file, operator, fingerprint }) {
  return `${file}\0${operator}\0${fingerprint}`
}

/**
 * Apply the changed-line scope of one base ref, one file at a time.
 *
 * @param {{root: string, base: string, mutants: object[]}} options Query.
 * @returns {object[]} Mutants on changed lines.
 */
function mutantsByChangedLines({ root, base, mutants }) {
  const byFile = new Map()
  for (const mutant of mutants) {
    const fileMutants = byFile.get(mutant.file) ?? []
    fileMutants.push(mutant)
    byFile.set(mutant.file, fileMutants)
  }
  return [...byFile].flatMap(([file, fileMutants]) => mutantsOnChangedLines({ root, base, file, mutants: fileMutants }))
}

/**
 * The tests that can observe one mutant.
 *
 * Coverage is recorded per executed line, so a test that imports a file but
 * never executes the mutated line cannot detect the mutation. A line without
 * its own coverage (a multi-line expression reports one line) falls back to the
 * tests covering the enclosing statement, then to every test the file has, so
 * the fallback can only add survivors, never hide one.
 *
 * @param {object} selection Selection from `buildSelection`.
 * @param {object} mutant Mutant record.
 * @returns {string[]} Test files to run.
 */
export function testsForMutant(selection, mutant) {
  const byLine = selection.lineSelection?.[mutant.file] ?? {}
  const exact = byLine[String(mutant.line)]
  if (Array.isArray(exact) && exact.length > 0) return exact
  const inStatement = new Set()
  const start = mutant.statementStartLine ?? mutant.line
  const end = mutant.statementEndLine ?? mutant.line
  for (let line = start; line <= end; line += 1) {
    for (const test of byLine[String(line)] ?? []) inStatement.add(test)
  }
  if (inStatement.size > 0) return [...inStatement]
  return selection.selection?.[mutant.file] ?? []
}

/**
 * The baseline duration one mutant's timeout is derived from.
 *
 * @param {object} selection Selection from `buildSelection`.
 * @param {object} mutant Mutant record.
 * @returns {number} Baseline milliseconds.
 */
export function baselineForMutant(selection, mutant) {
  return selection.lineBaseline?.[mutant.file]?.[String(mutant.line)] ?? selection.baselineMs?.[mutant.file] ?? 0
}

/**
 * Signal one process group, forgiving a group that can no longer be signalled.
 *
 * A timed-out test runner may have exited between the timer firing and the
 * signal arriving (`ESRCH`), or on macOS its group may already belong to a
 * process the runner may not signal once the leader is gone (`EPERM`); neither
 * is a broken sweep, and the mutant is still classified as a timeout. Every
 * other failure is rethrown so a broken sweep is visible instead of silently
 * leaking child processes.
 *
 * @param {number} pid Process group leader pid.
 * @param {string} signal Signal name.
 * @param {(pid: number, signal: string) => void} [kill] Signal sender, injectable for tests.
 * @returns {void}
 */
export function killGroup(pid, signal, kill = (target, name) => process.kill(target, name)) {
  try {
    kill(-pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH' && error?.code !== 'EPERM') throw error
  }
}

/**
 * Run a set of test files against one copy and classify the outcome.
 *
 * @param {{copyRoot: string, testFiles: string[], timeoutMs: number}} options Child run.
 * @returns {Promise<{status: string, exitCode: number | null, durationMs: number}>} Outcome.
 */
function runSelectedTests({ copyRoot, testFiles, timeoutMs }) {
  return new Promise((resolveRun) => {
    const started = Date.now()
    const child = spawn(process.execPath, ['--test', '--test-reporter=dot', ...testFiles], {
      cwd: copyRoot,
      env: childEnvironment(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let timedOut = false
    child.stdout.resume()
    child.stderr.resume()
    const timer = setTimeout(() => {
      timedOut = true
      killGroup(child.pid, 'SIGKILL')
    }, timeoutMs)
    // A spawn failure still emits `close` with a null code, so the close
    // handler is the single settlement point; there is no second error path.
    child.once('close', (code) => {
      clearTimeout(timer)
      const durationMs = Date.now() - started
      if (timedOut) {
        resolveRun({ status: 'timeout', exitCode: null, durationMs })
        return
      }
      resolveRun({ status: code === 0 ? 'survived' : 'killed', exitCode: code, durationMs })
    })
  })
}

/**
 * Run one mutant against a copy and put the file back afterwards.
 *
 * @param {object} options Mutant query.
 * @param {string} options.copyRoot Copy root owned by one worker.
 * @param {object} options.mutant Mutant record.
 * @param {string[]} options.testFiles Selected tests, relative to the copy.
 * @param {number} options.timeoutMs Child timeout.
 * @returns {Promise<{status: string, durationMs: number}>} Outcome.
 */
async function runMutant({ copyRoot, mutant, testFiles, timeoutMs }) {
  const path = join(copyRoot, mutant.file)
  const original = readFileSync(path, 'utf8')
  const mutated = applyMutation(original, mutant)
  // The operator table only deletes nodes whose parent can lose them, so this
  // parse failure is a generator defect no fixture reaches; the branch stays so
  // such a mutant is refused instead of counted as killed.
  /* node:coverage ignore next */
  if (hasParseErrors(parseSource(mutant.file, mutated))) return { status: 'invalid', durationMs: 0 }
  writeFileSync(path, mutated)
  try {
    return await runSelectedTests({ copyRoot, testFiles, timeoutMs })
  } finally {
    writeFileSync(path, original)
  }
}

/**
 * The timeout one mutant gets: three times the selected tests' baseline, plus
 * two seconds, never below the boot floor (M1 §3).
 *
 * @param {number} baselineMs Baseline duration of the selected tests.
 * @returns {number} Timeout in milliseconds.
 */
export function mutantTimeoutMs(baselineMs) {
  return Math.max(MIN_TIMEOUT_MS, Math.round(baselineMs * TIMEOUT_RATIO) + TIMEOUT_SLACK_MS)
}

/**
 * The timeout a rechecked mutant gets: twice its first timeout, never below a
 * minute. A timeout override (tests) is doubled instead, so a fixture that
 * forces a short timeout stays short.
 *
 * @param {number} baselineMs Baseline duration of the selected tests.
 * @param {number | null} [overrideMs] The run's timeout override.
 * @returns {number} Timeout in milliseconds.
 */
export function recheckTimeoutMs(baselineMs, overrideMs = null) {
  if (overrideMs !== null) return overrideMs * 2
  return Math.max(RECHECK_MIN_TIMEOUT_MS, mutantTimeoutMs(baselineMs) * 2)
}

/**
 * Summarise classified mutants into the ledger shape.
 *
 * `mutants` is every generated mutant in scope; the score denominator removes
 * the registered equivalents. A timeout counts as detected but stays listed
 * separately; a run rechecks every timeout first (`recheckTimeouts`), so one
 * that remains is a hang, not load noise. `rechecked` counts the mutants the
 * recheck ran. An invalid mutant (a mutation that no longer parses) stays in
 * the denominator because the operator table itself has to be fixed.
 *
 * @param {object[]} mutants Classified mutants.
 * @returns {{summary: object, perFile: Record<string, object>}} Ledger summary and per-file rows.
 */
export function summarizeMutants(mutants) {
  const perFile = {}
  const summary = { mutants: mutants.length, killed: 0, survived: 0, equivalent: 0, timeout: 0, invalid: 0, rechecked: 0, durationMs: 0, mutantDurationMs: 0, score: 100 }
  for (const mutant of mutants) {
    const row = perFile[mutant.file] ?? { mutants: 0, killed: 0, survived: 0, equivalent: 0, timeout: 0, invalid: 0, durationMs: 0 }
    perFile[mutant.file] = row
    row.mutants += 1
    row[mutant.status] += 1
    row.durationMs += mutant.durationMs
    summary[mutant.status] += 1
    if (mutant.recheckedFrom !== undefined) summary.rechecked += 1
    summary.mutantDurationMs += mutant.durationMs
  }
  for (const row of Object.values(perFile)) {
    row.score = scoreOf({ mutants: row.mutants - row.equivalent, killed: row.killed + row.timeout })
  }
  summary.score = mutants.length === 0
    ? 100
    : scoreOf({ mutants: summary.mutants - summary.equivalent, killed: summary.killed + summary.timeout })
  return { summary, perFile }
}

/**
 * Classify every mutant for one scope and write the run ledger.
 *
 * @param {object} options Run options.
 * @param {string} [options.root] Absolute repository root (default: cwd).
 * @param {string[]} [options.filePatterns] Source globs.
 * @param {string[]} [options.testPatterns] Test globs.
 * @param {string | null} [options.base] Base ref for changed-line mode.
 * @param {number | null} [options.concurrency] Worker count (default: `defaultConcurrency()`).
 * @param {string | null} [options.baselinePath] Baseline path (default: `<root>/tools/mutation-baseline.json`).
 * @param {string | null} [options.ledgerDir] Ledger dir (default: `<root>/.dsh-cowork/mutation`).
 * @param {number | null} [options.timeoutMs] Timeout override, for tests.
 * @param {boolean} [options.recheckTimeouts] Rerun every timeout with fewer workers and a longer timeout (default true).
 * @param {number | null} [options.recheckTimeoutMs] Recheck timeout override, for tests.
 * @param {string} [options.nodeVersion] Node version for the selection key.
 * @param {Date} [options.now] Clock.
 * @param {(line: string) => void} [options.log] Progress sink.
 * @param {boolean} [options.writeLedger] Write the ledger file (default true).
 * @param {boolean} [options.selectionCache] Reuse a matching selection cache (default true).
 * @returns {Promise<{ledger: object, ledgerPath: string | null, problems: string[], exitCode: number}>} Run result.
 */
export async function runMutation(options = {}) {
  const config = resolveMutationConfig(options)
  const scope = buildMutationScope(config)
  const selection = scope.runnable.length === 0
    ? emptySelection()
    : selectTests({ root: config.root, runnable: scope.runnable, testPatterns: config.testPatterns, ledgerDir: config.ledgerDir, options, log: config.log })
  const { classified, concurrency } = await classifyScope({ config, options, scope, selection })
  const { summary, perFile } = summarizeMutants(classified)
  summary.durationMs = Date.now() - config.startedMs
  const ledger = assembleLedger({ config, scope, selection, summary, perFile, classified, concurrency })
  const problems = [
    ...mutationGateProblems({ baseline: config.baseline, perFile, changedOnly: config.base !== null }),
    ...baseRatchetProblems(config),
  ]
  const ledgerPath = config.writeLedger ? writeLedgerFile({ ledgerDir: config.ledgerDir, ledger }) : null
  return { ledger, ledgerPath, problems, exitCode: problems.length === 0 ? 0 : 1 }
}

/**
 * Resolve the run's scalar options, defaults, and committed baseline.
 *
 * @param {object} options Run options.
 * @returns {object} Resolved configuration.
 */
function resolveMutationConfig(options) {
  const {
    root = process.cwd(),
    filePatterns = [...DEFAULT_FILE_PATTERNS],
    testPatterns = [...DEFAULT_TEST_PATTERNS],
    base = null,
    log = () => {},
    now = new Date(),
    writeLedger = true,
    ledgerDir = join(root, '.dsh-cowork', 'mutation'),
    baselinePath = join(root, 'tools', 'mutation-baseline.json'),
  } = options
  return {
    root,
    startedMs: Date.now(),
    filePatterns,
    testPatterns,
    base,
    log,
    now,
    writeLedger,
    ledgerDir,
    baseline: readMutationBaseline(baselinePath),
  }
}

/**
 * The ratchet verdict of a changed-line run: the committed baseline against the
 * one at the base ref. A full run has no base and returns nothing.
 *
 * @param {object} config Resolved configuration.
 * @returns {string[]} Ratchet problems.
 */
function baseRatchetProblems(config) {
  if (config.base === null) return []
  const text = gitShowText({ cwd: config.root, ref: config.base, path: 'tools/mutation-baseline.json' })
  const base = text === null ? EMPTY_BASELINE : JSON.parse(text)
  return ratchetProblems({ base, head: config.baseline, fileExists: (file) => existsSync(join(config.root, file)) })
}

/** The selection a run with nothing to mutate carries. */
function emptySelection() {
  return { selection: {}, baselineMs: {}, lineSelection: {}, lineBaseline: {}, cacheHit: false }
}

/**
 * Generate the mutants of one scope and separate the registered equivalents.
 *
 * @param {object} config Resolved configuration.
 * @returns {{sourceFiles: string[], mutants: object[], inScope: object[], equivalent: Set<string>, runnable: object[]}} Scope.
 */
function buildMutationScope(config) {
  const sourceFiles = scopeFiles({ root: config.root, patterns: config.filePatterns })
  const mutants = sourceFiles.flatMap((file) => collectMutants({ file, source: readFileSync(join(config.root, file), 'utf8') }))
  const inScope = config.base === null ? mutants : mutantsByChangedLines({ root: config.root, base: config.base, mutants })
  const equivalent = new Set((Array.isArray(config.baseline.equivalent) ? config.baseline.equivalent : []).map((entry) => equivalentKey(entry)))
  const runnable = inScope.filter((mutant) => !equivalent.has(equivalentKey(mutant)))
  return { sourceFiles, mutants, inScope, equivalent, runnable }
}

/**
 * Run the whole scope across the worker copies, cleaning every copy afterwards.
 *
 * @param {{config: object, options: object, scope: object, selection: object}} input Run input.
 * @returns {Promise<{classified: object[], concurrency: number}>} Classified mutants and worker count.
 */
async function classifyScope({ config, options, scope, selection }) {
  const concurrency = scope.runnable.length === 0
    ? 1
    : Math.max(1, Math.min(options.concurrency ?? defaultConcurrency(), scope.runnable.length))
  const copies = Array.from({ length: concurrency }, () => copyProject({ root: config.root }))
  try {
    const timeoutMs = options.timeoutMs ?? null
    const classified = await classifyMutants({
      mutants: scope.inScope,
      equivalent: scope.equivalent,
      selection,
      copies,
      timeoutFor: (mutant) => timeoutMs ?? mutantTimeoutMs(baselineForMutant(selection, mutant)),
      concurrency,
      log: config.log,
    })
    if (options.recheckTimeouts === false) return { classified, concurrency }
    const rechecked = await recheckTimeouts({ classified, selection, copies, timeoutMs, recheckMs: options.recheckTimeoutMs ?? null, log: config.log })
    return { classified: rechecked, concurrency }
  } finally {
    for (const copyRoot of copies) removeProjectCopy(copyRoot)
  }
}

/**
 * Assemble the ledger one run writes.
 *
 * @param {{config: object, scope: object, selection: object, summary: object, perFile: object, classified: object[]}} input Ledger input.
 * @returns {object} Ledger.
 */
function assembleLedger({ config, scope, selection, summary, perFile, classified, concurrency }) {
  return {
    formatVersion: 1,
    runId: mutationRunId(config.now),
    mode: config.base === null ? 'files' : 'base',
    base: config.base,
    startedAt: new Date(config.startedMs).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - config.startedMs,
    scope: { files: config.filePatterns, tests: config.testPatterns, filesScanned: scope.sourceFiles.length, mutantsInScope: scope.mutants.length },
    machine: { ...machineFacts(), concurrency },
    selection: selection.selection,
    selectionCacheHit: selection.cacheHit,
    summary,
    perFile,
    staleEquivalent: registeredStale(config.baseline, classified),
    mutants: classified.map(ledgerMutant),
  }
}

/**
 * Build the per-line baseline selection for the files that still have runnable
 * mutants.
 *
 * @param {object} input Selection inputs.
 * @returns {object} Selection with `selection`, `baselineMs`, `lineSelection`, `lineBaseline`, and `cacheHit`.
 */
function selectTests({ root, runnable, testPatterns, ledgerDir, options, log }) {
  const sourceFiles = [...new Set(runnable.map((mutant) => mutant.file))]
  const testFiles = filesMatching(root, testPatterns).filter((file) => /\.test\.(?:mjs|js|ts)$/u.test(file))
  const candidates = candidateTests({ root, sourceFiles, testFiles })
  return buildSelection({
    root,
    sourceFiles,
    testFiles,
    candidates,
    nodeVersion: options.nodeVersion ?? process.version,
    cachePath: options.selectionCache === false ? null : join(ledgerDir, 'selection-cache.json'),
    log,
  })
}

/**
 * Rerun every timed-out mutant with at most two workers and a longer timeout.
 *
 * Under a loaded machine the first pass turns slow tests into timeouts (M2
 * recorded 743 of 6,452, M3a 664 of 4,301 at eight workers). A rechecked
 * mutant takes the recheck's status; one that still times out is a hang the
 * tests detect. Every rechecked row keeps `recheckedFrom: 'timeout'`.
 *
 * @param {object} input Recheck input.
 * @param {object[]} input.classified Mutants after the first pass.
 * @param {object} input.selection Test selection.
 * @param {string[]} input.copies Worker copies.
 * @param {number | null} [input.timeoutMs] The run's timeout override.
 * @param {number | null} [input.recheckMs] The recheck's own timeout override.
 * @param {(line: string) => void} [input.log] Progress sink.
 * @returns {Promise<object[]>} Mutants in the same order, timeouts reclassified.
 */
export async function recheckTimeouts({ classified, selection, copies, timeoutMs = null, recheckMs = null, log = () => {} }) {
  const indices = classified.flatMap((mutant, index) => (mutant.status === 'timeout' ? [index] : []))
  if (indices.length === 0) return classified
  const concurrency = Math.min(RECHECK_WORKERS, copies.length)
  log(`recheck    ${String(indices.length)} timeout(s) with ${String(concurrency)} worker(s)`)
  const retried = await classifyMutants({
    mutants: indices.map((index) => classified[index]),
    equivalent: new Set(),
    selection,
    copies,
    timeoutFor: (mutant) => recheckMs ?? recheckTimeoutMs(baselineForMutant(selection, mutant), timeoutMs),
    concurrency,
    log,
  })
  const result = [...classified]
  indices.forEach((index, position) => {
    result[index] = { ...retried[position], recheckedFrom: 'timeout' }
  })
  return result
}

/**
 * Run every in-scope mutant across the worker copies, or mark it equivalent.
 *
 * @param {object} input Classification inputs.
 * @returns {Promise<object[]>} Mutants with `status`, `durationMs`, and `tests`.
 */
async function classifyMutants({ mutants, equivalent, selection, copies, timeoutFor, concurrency, log }) {
  const results = new Array(mutants.length)
  let next = 0
  const take = () => {
    const index = next
    next += 1
    return index
  }
  const worker = async (copyRoot) => {
    for (let index = take(); index < mutants.length; index = take()) {
      results[index] = await classifyOne({ mutant: mutants[index], equivalent, selection, copyRoot, timeoutFor, log })
    }
  }
  await Promise.all(copies.slice(0, concurrency).map((copyRoot) => worker(copyRoot)))
  return results
}

/**
 * Classify one mutant.
 *
 * @param {object} input Classification input.
 * @returns {Promise<object>} Classified mutant.
 */
async function classifyOne({ mutant, equivalent, selection, copyRoot, timeoutFor, log }) {
  if (equivalent.has(equivalentKey(mutant))) {
    log(`equivalent ${mutant.file}:${String(mutant.line)} ${mutant.operator}`)
    return { ...mutant, status: 'equivalent', durationMs: 0, tests: [] }
  }
  const tests = testsForMutant(selection, mutant)
  if (tests.length === 0) {
    log(`survived   ${mutant.file}:${String(mutant.line)} ${mutant.operator} (no test executes this line)`)
    return { ...mutant, status: 'survived', durationMs: 0, tests: [] }
  }
  const { status, durationMs } = await runMutant({ copyRoot, mutant, testFiles: tests, timeoutMs: timeoutFor(mutant) })
  log(`${status.padEnd(10)} ${mutant.file}:${String(mutant.line)} ${mutant.operator} ${String(durationMs)}ms`)
  return { ...mutant, status, durationMs, tests }
}

/**
 * Registered equivalents that no generated mutant matched.
 *
 * @param {object} baseline Baseline file.
 * @param {object[]} classified Classified mutants.
 * @returns {Array<{file: string, operator: string, fingerprint: string}>} Stale registrations.
 */
function registeredStale(baseline, classified) {
  const present = new Set(classified.map((mutant) => equivalentKey(mutant)))
  return (Array.isArray(baseline.equivalent) ? baseline.equivalent : [])
    .filter((entry) => !present.has(equivalentKey(entry)))
    .map(({ file, operator, fingerprint }) => ({ file, operator, fingerprint }))
}

/**
 * The ledger row of one mutant.
 *
 * @param {object} mutant Classified mutant.
 * @returns {object} Ledger row.
 */
function ledgerMutant(mutant) {
  return {
    id: `${mutant.file}#${String(mutant.line)}:${String(mutant.column)}:${mutant.operator}`,
    file: mutant.file,
    line: mutant.line,
    column: mutant.column,
    endLine: mutant.endLine,
    endColumn: mutant.endColumn,
    operator: mutant.operator,
    fingerprint: mutant.fingerprint,
    status: mutant.status,
    ...(mutant.recheckedFrom === undefined ? {} : { recheckedFrom: mutant.recheckedFrom }),
    durationMs: mutant.durationMs,
    tests: mutant.tests,
  }
}

/**
 * Write one ledger under `.dsh-cowork/mutation/`.
 *
 * @param {{ledgerDir: string, ledger: object}} input Ledger and directory.
 * @returns {string} Ledger path.
 */
function writeLedgerFile({ ledgerDir, ledger }) {
  mkdirSync(ledgerDir, { recursive: true })
  const path = join(ledgerDir, `${ledger.runId}.json`)
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`)
  return path
}
