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

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { EMPTY_BASELINE, mutationGateProblems, ratchetProblems, readMutationBaseline, scoreOf } from './baseline.mjs'
import {
  appendProgress,
  clearProgress,
  completeProgress,
  hashParts,
  isCacheable,
  mutantResultKey,
  mutationCacheDir,
  readMutantResult,
  readProgress,
  writeMutantResult,
} from './cache.mjs'
import { applyMutation, collectMutants, hasParseErrors, inChangedLines, parseSource } from './operators.mjs'
import {
  buildSelection,
  candidateTests,
  childEnvironment,
  copyProject,
  fileEnvironmentHash,
  filesMatching,
  gitChangedLineRanges,
  gitShowText,
  loadMutationInputs,
  machineFacts,
  removeProjectCopy,
} from './project.mjs'
import { assignOrdinals, identityKey, shardMutants, validateShardPlan } from './shards.mjs'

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

/**
 * The default worker count. The 2026-12-12 calibration on two 10-core Macs
 * (requests + store sample, 43 mutants) chose 6: at 8 and 10 the first pass
 * reported 13 and 17 timeouts and the recheck made the run slower, while 6
 * reported none and finished fastest.
 */
const MAX_WORKERS = 6

/**
 * The floor under a rechecked timeout. A mutant that still runs out of a full
 * minute with almost no other load is a hang the tests detect, not load noise.
 */
const RECHECK_MIN_TIMEOUT_MS = 60_000

/** The workers that recheck timeouts: few, so the recheck does not recreate the load. */
const RECHECK_WORKERS = 2

/** The exit code of a run stopped by its own deadline with a partial ledger. */
export const DEADLINE_EXIT_CODE = 3

/** How many recent mutant durations the adaptive timeout follows. */
const ADAPTIVE_WINDOW = 64

/** How many samples before the adaptive timeout leaves the baseline alone. */
const ADAPTIVE_MIN_SAMPLES = 8

/** The largest factor the adaptive timeout may apply, so a hang cannot inflate it forever. */
const ADAPTIVE_MAX_FACTOR = 4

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
 * The arguments of one child test process.
 *
 * `--test-concurrency=1` is the design record's first fix for the first-pass
 * timeouts: the parent already runs several mutants at once, so a child that
 * also forks one process per test file oversubscribes the machine. The probe
 * flags stay opt-in because each one is enabled only after its per-key results
 * match a normal run.
 *
 * @param {{testFiles: string[], isolation?: string | null}} input Child options.
 * @returns {string[]} Node arguments.
 */
export function testChildArgs({ testFiles, isolation = null }) {
  const args = ['--test', '--test-concurrency=1', '--test-reporter=dot']
  if (isolation !== null) args.push(`--experimental-test-isolation=${isolation}`)
  return [...args, ...testFiles]
}

/**
 * The median of a numeric sample, or 0 for an empty one.
 *
 * @param {number[]} values Samples.
 * @returns {number} Median.
 */
export function median(values) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

/**
 * A sliding-median multiplier for the first-pass timeout.
 *
 * Under load a normal mutant takes several times its unloaded baseline; the
 * first pass then reports a slow test as a timeout, and the recheck has to run
 * it again. The scaler follows the recent measured/baseline ratio so the first
 * pass stops wasting a full timeout on load. The recheck rule is untouched: it
 * still uses the plain baseline and a full minute.
 *
 * @param {{window?: number, minSamples?: number, maxFactor?: number}} [options] Scaler shape.
 * @returns {{record: (sample: {baselineMs: number, durationMs: number, status: string}) => void, factor: () => number, samples: () => number[]}} Scaler.
 */
export function createTimeoutScaler({ window = ADAPTIVE_WINDOW, minSamples = ADAPTIVE_MIN_SAMPLES, maxFactor = ADAPTIVE_MAX_FACTOR } = {}) {
  const samples = []
  return {
    record({ baselineMs, durationMs, status }) {
      if (status === 'timeout' || baselineMs <= 0 || durationMs <= 0) return
      samples.push(durationMs / baselineMs)
      if (samples.length > window) samples.shift()
    },
    factor() {
      if (samples.length < minSamples) return 1
      return Math.min(maxFactor, Math.max(1, median(samples)))
    },
    samples: () => [...samples],
  }
}

/**
 * Run a set of test files against one copy and classify the outcome.
 *
 * @param {{copyRoot: string, testFiles: string[], timeoutMs: number, isolation?: string | null, compileCache?: string | null}} options Child run.
 * @returns {Promise<{status: string, exitCode: number | null, durationMs: number}>} Outcome.
 */
function runSelectedTests({ copyRoot, testFiles, timeoutMs, isolation = null, compileCache = null }) {
  return new Promise((resolveRun) => {
    const started = Date.now()
    const environment = childEnvironment()
    if (compileCache !== null) environment.NODE_COMPILE_CACHE = compileCache
    const child = spawn(process.execPath, testChildArgs({ testFiles, isolation }), {
      cwd: copyRoot,
      env: environment,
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
 * @param {string | null} [options.isolation] Test isolation probe.
 * @param {string | null} [options.compileCache] Node compile-cache probe.
 * @returns {Promise<{status: string, durationMs: number}>} Outcome.
 */
async function runMutant({ copyRoot, mutant, testFiles, timeoutMs, isolation = null, compileCache = null }) {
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
    return await runSelectedTests({ copyRoot, testFiles, timeoutMs, isolation, compileCache })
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
 * forces a short timeout stays short. The adaptive scaler does not apply here:
 * the recheck deliberately runs without load.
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
  const summary = { mutants: mutants.length, killed: 0, survived: 0, equivalent: 0, timeout: 0, invalid: 0, rechecked: 0, executed: 0, cacheHits: 0, resumed: 0, durationMs: 0, mutantDurationMs: 0, score: 100 }
  for (const mutant of mutants) {
    const row = perFile[mutant.file] ?? { mutants: 0, killed: 0, survived: 0, equivalent: 0, timeout: 0, invalid: 0, durationMs: 0 }
    perFile[mutant.file] = row
    row.mutants += 1
    row[mutant.status] += 1
    row.durationMs += mutant.durationMs
    summary[mutant.status] += 1
    if (mutant.recheckedFrom !== undefined) summary.rechecked += 1
    if (mutant.source === 'cache') summary.cacheHits += 1
    else if (['killed', 'survived', 'timeout'].includes(mutant.status) && mutant.resumed !== true) summary.executed += 1
    if (mutant.resumed === true) summary.resumed += 1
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
  const scope = applyShardScope({ config, scope: buildMutationScope(config) })
  const selection = scope.runnable.length === 0 ? emptySelection() : selectTests({ config, options, scope })
  const environmentHashes = resolveEnvironmentHashes({ config, runnable: scope.runnable, selection })
  const outcome = await classifyScope({ config, options, scope, selection, environmentHashes })
  const { summary, perFile } = summarizeMutants(outcome.classified)
  summary.durationMs = Date.now() - config.startedMs
  const ledger = assembleLedger({ config, scope, selection, summary, perFile, classified: outcome.classified, concurrency: outcome.concurrency, complete: outcome.complete })
  const problems = outcome.complete && config.shard === null
    ? [
      ...mutationGateProblems({ baseline: config.baseline, perFile, changedOnly: config.base !== null }),
      ...baseRatchetProblems(config),
    ]
    : []
  const ledgerPath = config.writeLedger ? writeLedgerFile({ ledgerDir: config.ledgerDir, ledger }) : null
  const exitCode = outcome.complete ? (problems.length === 0 ? 0 : 1) : DEADLINE_EXIT_CODE
  return { ledger, ledgerPath, problems, exitCode, complete: outcome.complete }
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
  const shard = options.shard ?? null
  return {
    root,
    startedMs: Date.now(),
    sha: gitHead(root),
    filePatterns,
    testPatterns,
    base,
    log,
    now,
    writeLedger,
    ledgerDir,
    baseline: readMutationBaseline(baselinePath),
    cacheDir: options.cacheDir ?? mutationCacheDir(),
    noCacheRead: options.noCacheRead === true || options.recheckTimeouts === false,
    deadlineAt: options.deadlineAt ?? null,
    shard,
    adaptiveTimeout: options.adaptiveTimeout !== false,
    selectionCache: options.selectionCache !== false,
    recheck: options.recheckTimeouts !== false,
    testIsolation: options.testIsolation ?? null,
    compileCache: options.compileCache ?? null,
    inputs: loadMutationInputs(root),
    runId: shard === null ? mutationRunId(now) : `${mutationRunId(now)}-s${String(shard.index)}`,
  }
}

/**
 * The current commit's sha, or `no-git` outside a repository.
 *
 * @param {string} root Repository root.
 * @returns {string} Commit sha.
 */
function gitHead(root) {
  const shown = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  return shown.status === 0 ? shown.stdout.trim() : 'no-git'
}

/**
 * The identity of one cold run's journal: its sha plus its scope and shard.
 *
 * @param {object} config Resolved configuration.
 * @returns {string} Hex scope key.
 */
function coldScopeKey(config) {
  return hashParts([
    config.filePatterns.join(','),
    config.testPatterns.join(','),
    config.base ?? 'none',
    String(config.shard?.index ?? 'all'),
    String(config.shard?.total ?? 1),
  ])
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
  return { selection: {}, baselineMs: {}, lineSelection: {}, lineBaseline: {}, cacheHit: false, hits: 0, candidates: {} }
}

/**
 * Generate the mutants of one scope and separate the registered equivalents.
 *
 * @param {object} config Resolved configuration.
 * @returns {{sourceFiles: string[], mutants: object[], inScope: object[], equivalent: Set<string>, runnable: object[]}} Scope.
 */
function buildMutationScope(config) {
  const sourceFiles = scopeFiles({ root: config.root, patterns: config.filePatterns })
  const mutants = assignOrdinals(sourceFiles.flatMap((file) => collectMutants({ file, source: readFileSync(join(config.root, file), 'utf8') })))
  const inScope = config.base === null ? mutants : mutantsByChangedLines({ root: config.root, base: config.base, mutants })
  const equivalent = new Set((Array.isArray(config.baseline.equivalent) ? config.baseline.equivalent : []).map((entry) => equivalentKey(entry)))
  const runnable = inScope.filter((mutant) => !equivalent.has(equivalentKey(mutant)))
  return { sourceFiles, mutants, inScope, equivalent, runnable }
}

/**
 * The full scope `plan --shards` assigns, without running any mutant.
 *
 * @param {{root: string, filePatterns: string[], base?: string | null, baselinePath?: string}} input Scope query.
 * @returns {object} Scope with ordinals.
 */
export function mutationScopeForPlan({ root, filePatterns, base = null, baselinePath = join(root, 'tools', 'mutation-baseline.json') }) {
  return buildMutationScope({ root, filePatterns, base, baseline: readMutationBaseline(baselinePath) })
}

/**
 * Restrict one scope to the planned shard, refusing a plan that does not match
 * the scope: a shard silently missing or duplicating a mutant would make the
 * merged run lie about the score.
 *
 * @param {{config: object, scope: object}} input Config and full scope.
 * @returns {object} Scope restricted to the shard.
 * @throws {Error} When the plan does not partition this scope exactly.
 */
function applyShardScope({ config, scope }) {
  if (config.shard === null) return scope
  const problems = validateShardPlan({ plan: config.shard.plan, mutants: scope.mutants })
  if (problems.length > 0) throw new Error(`shard plan does not match the scope: ${problems[0]}`)
  const selected = new Set(shardMutants({ plan: config.shard.plan, index: config.shard.index, mutants: scope.inScope }).map(identityKey))
  const inScope = scope.inScope.filter((mutant) => selected.has(identityKey(mutant)))
  return { ...scope, inScope, runnable: scope.runnable.filter((mutant) => selected.has(identityKey(mutant))) }
}

/**
 * The environment hash of every file that has a runnable mutant.
 *
 * @param {{config: object, runnable: object[], selection: object}} input Query.
 * @returns {Map<string, string>} File to `E(file)`.
 */
function resolveEnvironmentHashes({ config, runnable, selection }) {
  const hashes = new Map()
  for (const file of new Set(runnable.map((mutant) => mutant.file))) {
    hashes.set(file, fileEnvironmentHash({
      root: config.root,
      file,
      testFiles: selection.candidates[file] ?? [],
      inputs: config.inputs,
    }))
  }
  return hashes
}

/**
 * The cache identity of one mutant.
 *
 * @param {{environmentHashes: Map<string, string>, mutant: object}} input Query.
 * @returns {{envHash: string, key: string} | null} Identity, or null without an environment hash.
 */
function cacheIdentity({ environmentHashes, mutant }) {
  const envHash = environmentHashes.get(mutant.file)
  if (envHash === undefined) return null
  return {
    envHash,
    key: mutantResultKey({ envHash, operator: mutant.operator, fingerprint: mutant.fingerprint, ordinal: mutant.ordinal }),
  }
}

/**
 * Resolve the already-final verdicts: the shared cache, then a cold run's
 * journal, then the mutants that still have to run.
 *
 * @param {{config: object, scope: object, environmentHashes: Map<string, string>, progress: {entries: Map<string, object>}}} input Resolve input.
 * @returns {{classified: Array<object | undefined>, pending: object[]}} Rows and the mutants left to run.
 */
function resolveKnownVerdicts({ config, scope, environmentHashes, progress, log = () => {} }) {
  const classified = new Array(scope.inScope.length)
  const pending = []
  scope.inScope.forEach((mutant, index) => {
    if (scope.equivalent.has(equivalentKey(mutant))) {
      log(`equivalent ${mutant.file}:${String(mutant.line)} ${mutant.operator}`)
      classified[index] = { ...mutant, status: 'equivalent', durationMs: 0, tests: [] }
      return
    }
    const identity = cacheIdentity({ environmentHashes, mutant })
    /* node:coverage ignore next 4 */
    if (identity === null) {
      pending.push({ index, mutant, identity })
      return
    }
    if (!config.noCacheRead) {
      const cached = readMutantResult({ cacheDir: config.cacheDir, envHash: identity.envHash, key: identity.key })
      if (cached !== null) {
        classified[index] = { ...mutant, ...cachedRow(cached), source: 'cache', envHash: identity.envHash }
        return
      }
    }
    const resumed = progress.entries.get(identity.key)
    if (resumed !== undefined) {
      classified[index] = { ...mutant, ...resumed, source: 'run', resumed: true, envHash: identity.envHash }
      return
    }
    pending.push({ index, mutant, identity })
  })
  return { classified, pending }
}

/** The ledger fields a cached or journal row contributes. */
function cachedRow(entry) {
  return {
    status: entry.status,
    durationMs: typeof entry.durationMs === 'number' ? entry.durationMs : 0,
    tests: Array.isArray(entry.tests) ? entry.tests : [],
    killer: entry.killer ?? null,
    ...(entry.recheckedFrom === undefined ? {} : { recheckedFrom: entry.recheckedFrom }),
  }
}

/**
 * Write one final verdict to the result cache (when cacheable) and, on a cold
 * run, append it to the journal so a killed cold run can finish the same sha.
 *
 * @param {{config: object, identity: object, mutant: object, outcome: object}} input Verdict.
 * @returns {void}
 */
function persistVerdict({ config, identity, mutant, outcome }) {
  if (identity.envHash === null || !config.recheck) return
  const entry = {
    file: mutant.file,
    operator: mutant.operator,
    fingerprint: mutant.fingerprint,
    ordinal: mutant.ordinal,
    status: outcome.status,
    durationMs: outcome.durationMs,
    tests: outcome.tests ?? [],
    killer: outcome.killer ?? null,
    ...(outcome.recheckedFrom === undefined ? {} : { recheckedFrom: outcome.recheckedFrom }),
    machine: machineFacts(),
    runId: config.runId,
  }
  if (isCacheable(entry)) writeMutantResult({ cacheDir: config.cacheDir, envHash: identity.envHash, key: identity.key, entry })
  if (config.noCacheRead && isFinalProgress(entry)) {
    appendProgress({ cacheDir: config.cacheDir, sha: config.sha, scopeKey: coldScopeKey(config), key: identity.key, entry })
  }
}

/**
 * Whether a verdict is final enough for the cold-run journal. An unrechecked
 * timeout is not: it still needs the recheck the next run must perform.
 *
 * @param {object} entry Verdict.
 * @returns {boolean} True for every status except a plain first-pass timeout.
 */
function isFinalProgress(entry) {
  return entry.status !== 'timeout' || entry.recheckedFrom !== undefined
}

/**
 * Run the whole scope across the worker copies, cleaning every copy afterwards.
 *
 * @param {{config: object, options: object, scope: object, selection: object, environmentHashes: Map<string, string>}} input Run input.
 * @returns {Promise<{classified: object[], concurrency: number, complete: boolean}>} Classified mutants and worker count.
 */
async function classifyScope({ config, options, scope, selection, environmentHashes }) {
  const progress = coldProgress(config)
  const { classified, pending } = resolveKnownVerdicts({ config, scope, environmentHashes, progress, log: config.log })
  if (pending.length === 0) return knownVerdictsResult({ config, classified })
  const concurrency = Math.max(1, Math.min(options.concurrency ?? defaultConcurrency(), pending.length))
  const copies = Array.from({ length: concurrency }, () => copyProject({ root: config.root }))
  try {
    return await runTwoPasses({ config, options, scope, selection, environmentHashes, classified, pending, copies, concurrency })
  } finally {
    for (const copyRoot of copies) removeProjectCopy(copyRoot)
  }
}

/** The result when every mutant already had a final verdict. */
function knownVerdictsResult({ config, classified }) {
  const complete = classified.every(Boolean)
  if (complete && config.noCacheRead) markColdComplete(config)
  return { classified: classified.filter(Boolean), concurrency: 1, complete }
}

/**
 * Run the first pass, then the unchanged timeout recheck, sharing one
 * classified array and one scaler.
 */
async function runTwoPasses({ config, options, scope, selection, environmentHashes, classified, pending, copies, concurrency }) {
  const scaler = createTimeoutScaler()
  const timeoutMs = options.timeoutMs ?? null
  const record = (entry) => recordVerdict({ config, environmentHashes, classified, scaler, selection, entry })
  const first = await classifyMutants({
    entries: pending,
    equivalent: scope.equivalent,
    selection,
    copies,
    timeoutFor: createTimeoutFor({ selection, timeoutMs, scaler, adaptive: config.adaptiveTimeout }),
    concurrency,
    log: config.log,
    deadlineAt: config.deadlineAt,
    isolation: config.testIsolation,
    compileCache: config.compileCache,
    onClassified: record,
  })
  if (first.stopped) return { classified: classified.filter(Boolean), concurrency, complete: false }
  if (options.recheckTimeouts === false) {
    const unchecked = classified.filter(Boolean)
    return { classified: unchecked, concurrency, complete: unchecked.length === scope.inScope.length }
  }
  return recheckPass({ config, options, scope, selection, classified, copies, timeoutMs, record, concurrency })
}

/** The timeout recheck, which uses the plain baseline and never the scaler. */
async function recheckPass({ config, options, scope, selection, classified, copies, timeoutMs, record, concurrency }) {
  const recheck = await recheckTimeouts({
    classified,
    selection,
    copies,
    timeoutMs,
    recheckMs: options.recheckTimeoutMs ?? null,
    log: config.log,
    deadlineAt: config.deadlineAt,
    isolation: config.testIsolation,
    compileCache: config.compileCache,
    onRechecked: record,
  })
  const complete = !recheck.stopped && recheck.classified.filter(Boolean).length === scope.inScope.length
  if (complete && config.noCacheRead) markColdComplete(config)
  return { classified: recheck.classified.filter(Boolean), concurrency, complete }
}

/** Mark the cold journal complete after a finished run. */
function markColdComplete(config) {
  completeProgress({ cacheDir: config.cacheDir, sha: config.sha, scopeKey: coldScopeKey(config) })
}

/**
 * The cold-run journal to resume, resetting one from an already completed run.
 *
 * @param {object} config Resolved configuration.
 * @returns {{complete: boolean, entries: Map<string, object>}} Journal.
 */
function coldProgress(config) {
  if (!config.noCacheRead) return { complete: false, entries: new Map() }
  const identity = { cacheDir: config.cacheDir, sha: config.sha, scopeKey: coldScopeKey(config) }
  const progress = readProgress(identity)
  if (!progress.complete) return progress
  clearProgress(identity)
  return { complete: false, entries: new Map() }
}

/**
 * The timeout function of the first pass: the explicit override, or the
 * baseline scaled by the current load sample.
 *
 * @param {{selection: object, timeoutMs: number | null, scaler: object, adaptive: boolean}} input Query.
 * @returns {(mutant: object) => number} Timeout in milliseconds.
 */
function createTimeoutFor({ selection, timeoutMs, scaler, adaptive }) {
  return (mutant) => {
    if (timeoutMs !== null) return timeoutMs
    const baseline = baselineForMutant(selection, mutant)
    return mutantTimeoutMs(adaptive ? baseline * scaler.factor() : baseline)
  }
}

/**
 * Record one finished mutant: copy the row into the classified array, feed the
 * scaler, and persist the final verdict.
 *
 * @param {{config: object, environmentHashes: Map<string, string>, classified: object[], scaler: object, selection: object, entry: {index: number, mutant: object, identity: object, outcome: object}}} input Finished mutant.
 * @returns {void}
 */
function recordVerdict({ config, environmentHashes, classified, scaler, selection, entry }) {
  const { index, mutant, identity, outcome } = entry
  const resolved = identity ?? cacheIdentity({ environmentHashes, mutant })
  classified[index] = {
    ...mutant,
    ...outcome,
    source: 'run',
    ...(resolved === null ? {} : { envHash: resolved.envHash }),
  }
  scaler.record({ baselineMs: baselineForMutant(selection, mutant), durationMs: outcome.durationMs, status: outcome.status })
  persistVerdict({ config, identity: resolved ?? { envHash: null, key: null }, mutant, outcome })
}

/**
 * Assemble the ledger one run writes.
 *
 * @param {{config: object, scope: object, selection: object, summary: object, perFile: object, classified: object[], concurrency: number, complete: boolean}} input Ledger input.
 * @returns {object} Ledger.
 */
function assembleLedger({ config, scope, selection, summary, perFile, classified, concurrency, complete }) {
  return {
    formatVersion: 2,
    runId: config.runId,
    mode: config.base === null ? 'files' : 'base',
    base: config.base,
    startedAt: new Date(config.startedMs).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - config.startedMs,
    complete,
    deadline: config.deadlineAt === null ? null : { at: new Date(config.deadlineAt).toISOString(), reached: !complete },
    shard: config.shard === null ? null : { index: config.shard.index, total: config.shard.total, plan: config.shard.planPath ?? null },
    cache: { dir: config.cacheDir, hits: summary.cacheHits, resumed: summary.resumed, executed: summary.executed },
    scope: { files: config.filePatterns, tests: config.testPatterns, filesScanned: scope.sourceFiles.length, mutantsInScope: scope.inScope.length },
    machine: { ...machineFacts(), concurrency },
    selection: selection.selection,
    selectionCacheHit: selection.cacheHit,
    summary,
    perFile,
    staleEquivalent: config.shard === null ? registeredStale(config.baseline, classified) : [],
    mutants: classified.map(ledgerMutant),
  }
}

/**
 * Build the per-line baseline selection for the files that still have runnable
 * mutants.
 *
 * @param {{config: object, options: object, scope: object}} input Selection inputs.
 * @returns {object} Selection with `selection`, `baselineMs`, `lineSelection`, `lineBaseline`, and `cacheHit`.
 */
function selectTests({ config, options, scope }) {
  const sourceFiles = [...new Set(scope.runnable.map((mutant) => mutant.file))]
  const testFiles = filesMatching(config.root, config.testPatterns).filter((file) => /\.test\.(?:mjs|js|ts)$/u.test(file))
  const candidates = candidateTests({ root: config.root, sourceFiles, testFiles })
  return buildSelection({
    root: config.root,
    sourceFiles,
    testFiles,
    candidates,
    nodeVersion: options.nodeVersion ?? process.version,
    cacheDir: config.cacheDir,
    inputs: config.inputs,
    noCacheRead: config.noCacheRead || !config.selectionCache,
    log: config.log,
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
 * @param {number | null} [input.deadlineAt] Absolute deadline in milliseconds.
 * @param {string | null} [input.isolation] Test isolation probe.
 * @param {string | null} [input.compileCache] Node compile-cache probe.
 * @param {(line: string) => void} [input.log] Progress sink.
 * @param {(entry: {index: number, mutant: object, outcome: object}) => void} [input.onRechecked] Callback per rechecked mutant.
 * @returns {Promise<{classified: object[], stopped: boolean}>} Mutants in the same order, timeouts reclassified.
 */
export async function recheckTimeouts({
  classified,
  selection,
  copies,
  timeoutMs = null,
  recheckMs = null,
  log = () => {},
  deadlineAt = null,
  isolation = null,
  compileCache = null,
  onRechecked = () => {},
}) {
  const indices = classified.flatMap((mutant, index) => (mutant.status === 'timeout' ? [index] : []))
  if (indices.length === 0) return { classified, stopped: false }
  const concurrency = Math.min(RECHECK_WORKERS, copies.length)
  log(`recheck    ${String(indices.length)} timeout(s) with ${String(concurrency)} worker(s)`)
  const result = [...classified]
  const run = await classifyMutants({
    entries: indices.map((index) => ({ index, mutant: classified[index] })),
    equivalent: new Set(),
    selection,
    copies,
    timeoutFor: (mutant) => recheckMs ?? recheckTimeoutMs(baselineForMutant(selection, mutant), timeoutMs),
    concurrency,
    log,
    deadlineAt,
    isolation,
    compileCache,
    onClassified: ({ index, mutant, outcome }) => {
      const row = { ...mutant, ...outcome, recheckedFrom: 'timeout' }
      result[index] = row
      onRechecked({ index, mutant, outcome: row })
    },
  })
  return { classified: result, stopped: run.stopped }
}

/**
 * Run every pending mutant across the worker copies until the pool is empty or
 * the deadline stops new dispatch. Every taken mutant finishes, so a partial
 * run never records a half-run child.
 *
 * @param {object} input Classification inputs.
 * @returns {Promise<{stopped: boolean}>} Whether mutants were left unrun.
 */
async function classifyMutants({
  entries,
  equivalent,
  selection,
  copies,
  timeoutFor,
  concurrency,
  log,
  deadlineAt = null,
  isolation = null,
  compileCache = null,
  onClassified = () => {},
}) {
  let next = 0
  const take = () => {
    const position = next
    next += 1
    return position
  }
  const worker = async (copyRoot) => {
    for (;;) {
      if (deadlineAt !== null && Date.now() >= deadlineAt) return
      const position = take()
      if (position >= entries.length) return
      const { index, mutant } = entries[position]
      const outcome = await classifyOne({ mutant, selection, copyRoot, timeoutFor, log, isolation, compileCache })
      onClassified({ index, mutant, outcome })
    }
  }
  await Promise.all(copies.slice(0, concurrency).map((copyRoot) => worker(copyRoot)))
  return { stopped: next < entries.length }
}

/**
 * Classify one mutant.
 *
 * @param {object} input Classification input.
 * @returns {Promise<object>} Classified mutant.
 */
async function classifyOne({ mutant, selection, copyRoot, timeoutFor, log, isolation, compileCache }) {
  const tests = testsForMutant(selection, mutant)
  if (tests.length === 0) {
    log(`survived   ${mutant.file}:${String(mutant.line)} ${mutant.operator} (no test executes this line)`)
    return { ...mutant, status: 'survived', durationMs: 0, tests: [] }
  }
  const { status, durationMs } = await runMutant({
    copyRoot,
    mutant,
    testFiles: tests,
    timeoutMs: timeoutFor(mutant),
    isolation,
    compileCache,
  })
  log(`${status.padEnd(10)} ${mutant.file}:${String(mutant.line)} ${mutant.operator} ${String(durationMs)}ms`)
  return { ...mutant, status, durationMs, tests, killer: status === 'killed' && tests.length === 1 ? tests[0] : null }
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
    ordinal: mutant.ordinal,
    status: mutant.status,
    source: mutant.source ?? 'run',
    // The file environment that produced this verdict. The nightly cache check
    // compares these rows with the cache entries captured before the run, so it
    // needs the hash the cache key was built from. Equivalent mutants never read
    // or write the result cache, so they carry no hash.
    ...(mutant.envHash === undefined ? {} : { envHash: mutant.envHash }),
    ...(mutant.resumed === true ? { resumed: true } : {}),
    ...(mutant.killer === undefined || mutant.killer === null ? {} : { killer: mutant.killer }),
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
