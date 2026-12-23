#!/usr/bin/env node
/**
 * `npm run test:mutation`: the mutation-testing CLI.
 *
 * [tests/mutation.md](../../tests/mutation.md) owns the scope, statuses, score,
 * baseline, cache, shard, gates, and ratchet; this file owns only the command
 * line.
 *
 * Usage:
 *   npm run test:mutation                              # full scope, cache on
 *   npm run test:mutation -- --files 'src/domains/routing/**'
 *   npm run test:mutation -- --base origin/main         # changed lines only
 *   npm run test:mutation -- --root <lab> --tests 'tests/**'
 *   npm run test:mutation -- --json .dsh-cowork/gates/<run>/mutation.json
 *   npm run test:mutation -- --concurrency 6 --no-recheck
 *   npm run test:mutation -- --no-cache-read
 *   npm run test:mutation -- --deadline-minutes 15
 *   npm run test:mutation -- plan --shards 4
 *   npm run test:mutation -- --shard 1/4
 *   npm run test:mutation -- merge .dsh-cowork/mutation/<a>-s0.json ...
 *   npm run test:mutation -- --floors-from .dsh-cowork/mutation/<run-id>.json [--write]
 *
 * Every run writes `.dsh-cowork/mutation/<run-id>.json`; a deadline run writes
 * `complete: false` and exits 3, and a shard plan/merge never writes the
 * committed baseline.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { cliSinks } from '../cli-entry.mjs'
import { floorsFromLedger, mutationGateProblems, readMutationBaseline } from './mutation/baseline.mjs'
import {
  DEADLINE_EXIT_CODE,
  DEFAULT_FILE_PATTERNS,
  DEFAULT_TEST_PATTERNS,
  mutationRunId,
  mutationScopeForPlan,
  runMutation,
  summarizeMutants,
} from './mutation/engine.mjs'
import { buildShardPlan, mergeShardLedgers, validateShardPlan } from './mutation/shards.mjs'

const USAGE = [
  'usage: node scripts/evidence/mutation.mjs [--files <glob>]... [--base <ref>]',
  '                                            [--root <path>] [--tests <glob>]...',
  '                                            [--json <path>] [--concurrency <n>] [--no-recheck]',
  '                                            [--no-cache-read] [--deadline-minutes <n> | --deadline-at <iso>]',
  '       node scripts/evidence/mutation.mjs plan --shards <n> [--from <ledger>] [--out <plan>]',
  '       node scripts/evidence/mutation.mjs --shard <k>/<n> [--plan <plan>]',
  '       node scripts/evidence/mutation.mjs merge <ledger>... [--plan <plan>]',
  '       node scripts/evidence/mutation.mjs --floors-from <ledger> [--write] [--root <path>]',
].join('\n')

/** The default shard plan path, under the gitignored mutation ledger dir. */
const DEFAULT_PLAN_PATH = ['.dsh-cowork', 'mutation', 'shard-plan.json']

/**
 * Parse the mutation CLI flags and subcommand positionals.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{files: string[], tests: string[], base?: string, root?: string, json?: string, concurrency?: number, recheck: boolean, floorsFrom?: string, write: boolean, help: boolean, noCacheRead: boolean, cacheDir?: string, adaptiveTimeout: boolean, deadlineAt: number | null, shard?: {index: number, total: number}, plan?: string, positionals: string[], shards?: number, from?: string, out?: string, testIsolation?: string, compileCache?: string}} Parsed flags.
 * @throws {Error} When a numeric flag, a shard, or a deadline is invalid.
 */
export function parseMutationArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      files: { type: 'string', multiple: true },
      base: { type: 'string' },
      root: { type: 'string' },
      tests: { type: 'string', multiple: true },
      json: { type: 'string' },
      concurrency: { type: 'string' },
      'no-recheck': { type: 'boolean', default: false },
      'floors-from': { type: 'string' },
      write: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      'no-cache-read': { type: 'boolean', default: false },
      'no-adaptive-timeout': { type: 'boolean', default: false },
      'cache-dir': { type: 'string' },
      'deadline-minutes': { type: 'string' },
      'deadline-at': { type: 'string' },
      shard: { type: 'string' },
      plan: { type: 'string' },
      shards: { type: 'string' },
      from: { type: 'string' },
      out: { type: 'string' },
      'test-isolation': { type: 'string' },
      'compile-cache': { type: 'string' },
    },
    strict: true,
  })
  const {
    concurrency,
    'no-recheck': noRecheck,
    'floors-from': floorsFrom,
    'no-cache-read': noCacheRead,
    'no-adaptive-timeout': noAdaptiveTimeout,
    'cache-dir': cacheDir,
    'deadline-minutes': deadlineMinutes,
    'deadline-at': deadlineAt,
    plan,
    shards,
    from,
    out,
    'test-isolation': testIsolation,
    'compile-cache': compileCache,
    ...rest
  } = values
  const parsed = {
    ...rest,
    recheck: !noRecheck,
    noCacheRead,
    adaptiveTimeout: !noAdaptiveTimeout,
    positionals,
    ...(floorsFrom === undefined ? {} : { floorsFrom }),
    ...(cacheDir === undefined ? {} : { cacheDir }),
    ...(plan === undefined ? {} : { plan }),
    ...(from === undefined ? {} : { from }),
    ...(out === undefined ? {} : { out }),
    ...(testIsolation === undefined ? {} : { testIsolation }),
    ...(compileCache === undefined ? {} : { compileCache }),
    ...(shards === undefined ? {} : { shards: positiveInteger(shards, '--shards') }),
    ...(values.shard === undefined ? {} : { shard: parseShard(values.shard) }),
    ...deadlineOf(deadlineMinutes, deadlineAt),
  }
  if (concurrency === undefined) return parsed
  return { ...parsed, concurrency: positiveInteger(concurrency, '--concurrency') }
}

/**
 * Parse one positive integer flag.
 *
 * @param {string} value CLI value.
 * @param {string} flag Flag name for the error.
 * @returns {number} Parsed value.
 * @throws {Error} When the value is not a positive integer.
 */
function positiveInteger(value, flag) {
  if (!/^[1-9]\d*$/u.test(value)) throw new Error(`${flag} needs a positive integer, got ${value}`)
  return Number(value)
}

/**
 * Parse `--shard <k>/<n>` into a zero-based index and its total.
 *
 * @param {string} value CLI value.
 * @returns {{index: number, total: number}} Shard selection.
 * @throws {Error} When the value is malformed or the index is out of range.
 */
export function parseShard(value) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value)
  if (match === null) throw new Error(`--shard needs <k>/<n>, got ${value}`)
  const index = Number(match[1]) - 1
  const total = Number(match[2])
  if (index >= total) throw new Error(`--shard ${value}: k must not exceed n`)
  return { index, total }
}

/**
 * Resolve the deadline flags into one absolute millisecond timestamp.
 *
 * @param {string | undefined} minutes `--deadline-minutes` value.
 * @param {string | undefined} at `--deadline-at` value.
 * @returns {{deadlineAt: number | null}} Deadline.
 * @throws {Error} When both flags are given or one is invalid.
 */
function deadlineOf(minutes, at) {
  if (minutes !== undefined && at !== undefined) throw new Error('pass only one of --deadline-minutes and --deadline-at')
  if (minutes !== undefined) {
    const parsed = Number(minutes)
    if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`--deadline-minutes needs a non-negative number, got ${minutes}`)
    return { deadlineAt: Date.now() + parsed * 60_000 }
  }
  if (at === undefined) return { deadlineAt: null }
  const parsed = Date.parse(at)
  if (Number.isNaN(parsed)) throw new Error(`--deadline-at needs an ISO timestamp, got ${at}`)
  return { deadlineAt: parsed }
}

/**
 * The one-line-per-file score report.
 *
 * @param {Record<string, {score: number, mutants: number, killed: number, survived: number}>} perFile Per-file rows.
 * @returns {string[]} Report lines, file-name order.
 */
export function fileScoreLines(perFile) {
  return Object.entries(perFile).map(([file, row]) => {
    const denominator = row.mutants - (row.equivalent ?? 0)
    return `  ${row.score.toFixed(1).padStart(5)}%  ${file} (${String(row.killed)}/${String(denominator)})`
  })
}

/**
 * The final one-line verdict for one run.
 *
 * @param {object} summary Ledger summary.
 * @returns {string} Summary line.
 */
export function summaryLine(summary) {
  const denominator = summary.mutants - summary.equivalent
  const seconds = (summary.durationMs / 1000).toFixed(1)
  return `PASS test:mutation: ${String(summary.mutants)} mutants, ${String(summary.killed)} killed, `
    + `${String(summary.survived)} survived, ${String(summary.equivalent)} equivalent, `
    + `${String(summary.timeout)} timeout (${String(summary.rechecked ?? 0)} rechecked), ${String(summary.invalid)} invalid `
    + `(${summary.score.toFixed(1)}% on ${String(denominator)} mutants) in ${seconds}s`
}

/**
 * Run the CLI and return its exit code; never calls `process.exit`.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {object} [io] Output sinks and clock, injectable for tests.
 * @param {(line: string) => void} [io.log] Standard output sink.
 * @param {(line: string) => void} [io.error] Standard error sink.
 * @param {Date} [io.now] Clock.
 * @returns {Promise<number>} Exit code.
 */
export async function main(argv, io = {}) {
  const { log, error } = cliSinks(io)
  try {
    const values = parseMutationArgs(argv)
    if (values.help) {
      log(USAGE)
      return 0
    }
    return await dispatchCommand({ values, io, log, error })
  } catch (thrown) {
    error(`FAIL test:mutation: ${thrown instanceof Error ? thrown.message : String(thrown)}`)
    return 1
  }
}

/** Dispatch one parsed command to its handler. */
async function dispatchCommand({ values, io, log, error }) {
  const root = resolve(values.root ?? process.cwd())
  const command = values.positionals[0]
  if (command === 'plan') return planCommand({ values, root, now: io.now ?? new Date(), log, error })
  if (command === 'merge') return mergeCommand({ values, root, now: io.now ?? new Date(), log, error })
  if (values.floorsFrom !== undefined) return proposeFloors({ values, now: io.now ?? new Date(), log, error })
  return runCommand({ values, root, io, log, error })
}

/** Run one mutation scope and report it. */
async function runCommand({ values, root, io, log, error }) {
  const result = await runMutation(runOptions({ values, root, io }))
  return reportRun({ values, result, log, error })
}

/** The `runMutation` options named by one parsed command line. */
function runOptions({ values, root, io }) {
  return {
    root,
    filePatterns: (values.files ?? []).length > 0 ? values.files : [...DEFAULT_FILE_PATTERNS],
    testPatterns: (values.tests ?? []).length > 0 ? values.tests : [...DEFAULT_TEST_PATTERNS],
    base: values.base ?? null,
    concurrency: values.concurrency ?? null,
    recheckTimeouts: values.recheck,
    now: io.now,
    log: (line) => (io.log ?? console.log)(line),
    noCacheRead: values.noCacheRead,
    cacheDir: values.cacheDir,
    adaptiveTimeout: values.adaptiveTimeout,
    deadlineAt: values.deadlineAt,
    shard: loadShard({ values, root }),
    testIsolation: values.testIsolation ?? null,
    compileCache: values.compileCache ?? null,
  }
}

/**
 * Load the shard plan named by `--shard`, verifying its total.
 *
 * @param {{values: object, root: string}} input Parsed flags and repository root.
 * @returns {{index: number, total: number, plan: object, planPath: string} | null} Shard selection.
 * @throws {Error} When the plan is missing, malformed, or names another shard count.
 */
function loadShard({ values, root }) {
  if (values.shard === undefined) return null
  const planPath = resolve(values.plan ?? join(root, ...DEFAULT_PLAN_PATH))
  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  if (!Array.isArray(plan.shards) || plan.shards.length !== values.shard.total) {
    throw new Error(`${planPath}: the plan has ${String(plan.shards?.length)} shard(s), but --shard names ${String(values.shard.total)}`)
  }
  const head = currentHead(root)
  if (plan.sha !== head) throw new Error(`${planPath}: the plan was made for ${String(plan.sha)}, but HEAD is ${head}`)
  return { ...values.shard, plan, planPath }
}

/**
 * The current commit, or `no-git` outside a repository.
 *
 * @param {string} root Repository root.
 * @returns {string} Commit sha.
 */
function currentHead(root) {
  const shown = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })
  return shown.status === 0 ? shown.stdout.trim() : 'no-git'
}

/**
 * `plan --shards <n>`: build the shard plan from the previous ledger's timings.
 *
 * @param {{values: object, root: string, now: Date, log: (line: string) => void, error: (line: string) => void}} input Command input.
 * @returns {number} Exit code.
 */
function planCommand({ values, root, now, log, error }) {
  const options = planOptions({ values, root })
  const scope = mutationScopeForPlan({ root, filePatterns: options.files, base: options.base })
  const plan = buildShardPlan({
    mutants: scope.inScope,
    shards: options.shards,
    durations: options.durations,
    scope: { files: options.files, base: options.base },
    sha: currentHead(root),
    previousLedger: options.previousLedger,
    now,
  })
  const problems = validateShardPlan({ plan, mutants: scope.inScope })
  /* node:coverage ignore next 4 */
  if (problems.length > 0) {
    for (const problem of problems) error(`FAIL test:mutation plan: ${problem}`)
    return 1
  }
  return writeShardPlan({ plan, outPath: options.outPath, log })
}

/** The scope and ledger inputs of one `plan` command. */
function planOptions({ values, root }) {
  if (values.shards === undefined) throw new Error('plan needs --shards <n>')
  const previousLedger = values.from === undefined ? latestLedger(root) : resolve(values.from)
  return {
    shards: values.shards,
    files: (values.files ?? []).length > 0 ? values.files : [...DEFAULT_FILE_PATTERNS],
    base: values.base ?? null,
    previousLedger,
    durations: previousLedger === null ? {} : readDurations(previousLedger),
    outPath: resolve(values.out ?? join(root, ...DEFAULT_PLAN_PATH)),
  }
}

/** Write one shard plan and print its shard sizes. */
function writeShardPlan({ plan, outPath, log }) {
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, `${JSON.stringify(plan, null, 2)}\n`)
  for (const shard of plan.shards) {
    log(`shard ${String(shard.index + 1)}/${String(plan.shards.length)}: ${String(shard.mutants.length)} mutant(s), ${String(shard.files.length)} file(s), ~${(shard.estimatedDurationMs / 60_000).toFixed(1)} min`)
  }
  log(`plan: ${outPath}`)
  return 0
}

/**
 * The newest ledger under the mutation ledger directory, or null.
 *
 * @param {string} root Repository root.
 * @returns {string | null} Absolute ledger path.
 */
function latestLedger(root) {
  const directory = join(root, '.dsh-cowork', 'mutation')
  let names
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json') && !name.includes('-merged'))
  } catch {
    return null
  }
  const newest = names
    .map((name) => ({ path: join(directory, name), mtime: statSync(join(directory, name)).mtimeMs }))
    .sort((left, right) => right.mtime - left.mtime)[0]
  return newest === undefined ? null : newest.path
}

/**
 * The per-file durations of one ledger.
 *
 * @param {string} path Ledger path.
 * @returns {Record<string, number>} File to summed duration.
 */
function readDurations(path) {
  const ledger = JSON.parse(readFileSync(path, 'utf8'))
  return Object.fromEntries(Object.entries(ledger.perFile ?? {}).map(([file, row]) => [file, Number(row.durationMs) || 0]))
}

/**
 * `merge <ledger>...`: verify the shards partition the plan, then score them.
 *
 * @param {{values: object, root: string, now: Date, log: (line: string) => void, error: (line: string) => void}} input Command input.
 * @returns {number} Exit code.
 */
function mergeCommand({ values, root, now, log, error }) {
  const { plan, ledgers, ledgerPaths } = readMergeInputs({ values, root })
  const { rows, problems } = mergeShardLedgers({ plan, ledgers })
  if (problems.length > 0) return reportProblems({ problems, error, prefix: 'FAIL test:mutation merge:' })
  const gate = mergedProblems({ root, rows })
  const { summary, perFile } = summarizeMutants(rows)
  summary.durationMs = ledgers.reduce((sum, ledger) => sum + (Number(ledger.durationMs) || 0), 0)
  const ledger = mergedLedger({ plan, ledgers, ledgerPaths, rows, summary, perFile, baseline: readMutationBaseline(join(root, 'tools', 'mutation-baseline.json')), now })
  const outPath = writeLedgerFile({ root, ledger })
  if (values.json !== undefined) writeJsonMirror(values.json, ledger, log)
  for (const line of fileScoreLines(perFile)) log(line)
  if (gate.length > 0) return reportProblems({ problems: gate, error, prefix: 'FAIL test:mutation merge:' })
  log(summaryLine(summary))
  log(`ledger: ${outPath}`)
  return 0
}

/** The plan and shard ledgers one `merge` command names. */
function readMergeInputs({ values, root }) {
  const ledgerPaths = values.positionals.slice(1).map((path) => resolve(path))
  if (ledgerPaths.length === 0) throw new Error('merge needs at least one shard ledger')
  const planPath = resolve(values.plan ?? join(root, ...DEFAULT_PLAN_PATH))
  return {
    plan: JSON.parse(readFileSync(planPath, 'utf8')),
    ledgers: ledgerPaths.map((path) => JSON.parse(readFileSync(path, 'utf8'))),
    ledgerPaths,
  }
}

/** Print one list of problems and return the failure exit code. */
function reportProblems({ problems, error, prefix }) {
  for (const problem of problems) error(`${prefix} ${problem}`)
  return 1
}

/**
 * The gate verdict of a merged ledger: every file is now whole.
 *
 * @param {{root: string, rows: object[]}} input Merge input.
 * @returns {string[]} Problems.
 */
function mergedProblems({ root, rows }) {
  const baseline = readMutationBaseline(join(root, 'tools', 'mutation-baseline.json'))
  const { perFile } = summarizeMutants(rows)
  return mutationGateProblems({ baseline, perFile })
}

/**
 * Build the merged ledger row from its shard ledgers.
 *
 * @param {{plan: object, ledgers: object[], ledgerPaths: string[], rows: object[], summary: object, perFile: object, baseline: object, now: Date}} input Merge input.
 * @returns {object} Merged ledger.
 */
function mergedLedger({ plan, ledgers, ledgerPaths, rows, summary, perFile, baseline, now }) {
  const startedAt = ledgers.map((ledger) => Date.parse(ledger.startedAt)).filter((time) => !Number.isNaN(time))
  const present = new Set(rows.map((row) => `${row.file}\0${row.operator}\0${row.fingerprint}`))
  return {
    formatVersion: 2,
    runId: `${mutationRunId(now)}-merged`,
    mode: 'files',
    base: null,
    startedAt: (startedAt.length === 0 ? new Date() : new Date(Math.min(...startedAt))).toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: summary.durationMs,
    complete: true,
    deadline: null,
    shard: { index: null, total: plan.shards.length, plan: ledgerPaths },
    cache: { dir: null, hits: 0, resumed: 0, executed: 0 },
    scope: { files: plan.scope?.files ?? [], tests: plan.scope?.tests ?? [], filesScanned: plan.scope?.filesScanned ?? 0, mutantsInScope: rows.length },
    machine: { platform: process.platform, arch: process.arch, cpus: 0, concurrency: 0 },
    selection: {},
    selectionCacheHit: false,
    summary,
    perFile,
    staleEquivalent: (Array.isArray(baseline.equivalent) ? baseline.equivalent : [])
      .filter((entry) => !present.has(`${entry.file}\0${entry.operator}\0${entry.fingerprint}`))
      .map(({ file, operator, fingerprint }) => ({ file, operator, fingerprint })),
    mutants: rows,
  }
}

/**
 * Write one ledger under `.dsh-cowork/mutation/`.
 *
 * @param {{root: string, ledger: object}} input Ledger and root.
 * @returns {string} Ledger path.
 */
function writeLedgerFile({ root, ledger }) {
  const directory = join(root, '.dsh-cowork', 'mutation')
  mkdirSync(directory, { recursive: true })
  const path = join(directory, `${ledger.runId}.json`)
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`)
  return path
}

/**
 * Report one run: the optional JSON mirror, per-file scores, and the verdict.
 *
 * @param {{values: object, result: object, log: (line: string) => void, error: (line: string) => void}} input Report input.
 * @returns {number} Exit code.
 */
function reportRun({ values, result, log, error }) {
  writeJsonMirror(values.json, result.ledger, log)
  for (const line of fileScoreLines(result.ledger.perFile)) log(line)
  if (result.problems.length > 0) {
    for (const problem of result.problems) error(`FAIL test:mutation: ${problem}`)
    return 1
  }
  if (result.complete === false) {
    log(`PARTIAL test:mutation: ${String(result.ledger.summary.mutants)} mutant(s) judged before the deadline; rerun the same command to continue`)
    if (result.ledgerPath !== null) log(`ledger: ${result.ledgerPath}`)
    return DEADLINE_EXIT_CODE
  }
  log(summaryLine(result.ledger.summary))
  if (result.ledger.summary.mutants > 0 && result.ledger.staleEquivalent.length > 0) {
    log(`NOTE ${String(result.ledger.staleEquivalent.length)} registered equivalent(s) matched no mutant; remove or re-register them`)
  }
  if (result.ledgerPath !== null) log(`ledger: ${result.ledgerPath}`)
  return 0
}

/**
 * `--floors-from`: merge one full-scope ledger's floors into the baseline.
 *
 * Without `--write` the command only prints the changes. A floor never drops:
 * a lower ledger value is printed as kept, because lowering needs a structured
 * exception a person writes.
 *
 * @param {{values: object, now: Date, log: (line: string) => void, error: (line: string) => void}} input Parsed flags and sinks.
 * @returns {number} Exit code.
 */
function proposeFloors({ values, now, log, error }) {
  const root = resolve(values.root ?? process.cwd())
  const baselinePath = resolve(root, 'tools', 'mutation-baseline.json')
  const baseline = readMutationBaseline(baselinePath)
  const ledger = JSON.parse(readFileSync(resolve(values.floorsFrom), 'utf8'))
  const { floors, changes, problems } = floorsFromLedger({ baseline, ledger })
  if (problems.length > 0) {
    for (const problem of problems) error(`FAIL test:mutation --floors-from: ${problem}`)
    return 1
  }
  for (const change of changes) {
    const from = change.from === null ? 'new' : String(change.from)
    log(change.kept
      ? `KEEP  ${change.file}: ledger ${String(change.to)} is below the floor ${from}; lowering needs a floorException`
      : `RAISE ${change.file}: ${from} -> ${String(change.to)}`)
  }
  if (!values.write) {
    log(`${String(changes.filter((change) => !change.kept).length)} floor change(s); pass --write to update ${baselinePath}`)
    return 0
  }
  const updatedAt = now.toISOString().slice(0, 10)
  writeFileSync(baselinePath, `${JSON.stringify({ ...baseline, updatedAt, floors }, null, 2)}\n`)
  log(`wrote ${baselinePath}`)
  return 0
}

/**
 * Write the `--json` mirror of one ledger, when the flag is present.
 *
 * @param {string | undefined} jsonPath Requested path, or undefined.
 * @param {object} ledger Ledger to write.
 * @param {(line: string) => void} log Output sink.
 * @returns {void}
 */
function writeJsonMirror(jsonPath, ledger, log) {
  if (jsonPath === undefined) return
  const path = resolve(jsonPath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(ledger, null, 2)}\n`)
  log(`ledger mirror: ${path}`)
}

/**
 * Whether this module is the process entry point.
 *
 * @param {string | undefined} argv1 The first process argument, injectable for tests.
 * @returns {boolean} True when the module was started directly.
 */
export function isMain(argv1 = process.argv[1]) {
  return argv1 !== undefined && resolve(argv1) === fileURLToPath(import.meta.url)
}

/* node:coverage ignore next 5 */
if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
