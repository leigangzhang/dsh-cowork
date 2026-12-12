#!/usr/bin/env node
/**
 * `npm run mutation:cache`: the two-machine cache command.
 *
 * `sync <host>` copies missing result and selection files in both directions
 * with `rsync --ignore-existing`, so a union merge can only add a verdict,
 * never replace one. `pull` reads the same shape from the orphan branch
 * `baseline/mutation`, which the nightly collect owns (M7). This command never
 * writes that branch.
 *
 * `snapshot` and `verify` are the nightly cache check (design record §5.2): the
 * plan job snapshots the pre-run cache index, the shards run cold, and collect
 * compares the merged ledger with that index key by key. A different status
 * under the same file environment is drift: either a global input is missing
 * from `tools/mutation-inputs.json` or a test is flaky.
 *
 * [tests/mutation.md](../../tests/mutation.md) owns the cache rules.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'
import { CACHE_FORMAT, mutantResultKey, mutationCacheDir, readJson, unionCopy } from './mutation/cache.mjs'

/** The cache subdirectories the sync moves. */
const CACHE_TREES = Object.freeze(['results', 'selection'])

/** The default remote cache path, relative to the SSH user's home. */
const DEFAULT_REMOTE_CACHE = '.cache/dsh-cowork/mutation'

/** The orphan branch the nightly collect owns. */
const DEFAULT_BRANCH = 'baseline/mutation'

/** The snapshot and drift-report format; bump when the stored shape changes. */
export const SNAPSHOT_FORMAT = 1

const USAGE = [
  'usage: node scripts/evidence/mutation-cache.mjs sync <host> [--cache-dir <path>] [--remote-cache <path>]',
  '       node scripts/evidence/mutation-cache.mjs pull [--root <path>] [--branch <name>] [--cache-dir <path>]',
  '       node scripts/evidence/mutation-cache.mjs snapshot --out <path> [--cache-dir <path>]',
  '       node scripts/evidence/mutation-cache.mjs verify --ledger <path> --snapshot <path> [--out <path>]',
].join('\n')

/**
 * Parse the cache command line.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{command: 'sync' | 'pull' | 'snapshot' | 'verify' | null, host: string | null, cacheDir: string, remoteCache: string, root: string, branch: string, out: string | null, ledger: string | null, snapshot: string | null, help: boolean}} Parsed flags.
 * @throws {Error} When the command is unknown.
 */
export function parseCacheArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'cache-dir': { type: 'string' },
      'remote-cache': { type: 'string' },
      root: { type: 'string' },
      branch: { type: 'string' },
      out: { type: 'string' },
      ledger: { type: 'string' },
      snapshot: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  const command = positionals[0] ?? null
  if (command !== null && !['sync', 'pull', 'snapshot', 'verify'].includes(command)) {
    throw new Error(`unknown command ${command}; expected sync, pull, snapshot, or verify`)
  }
  return {
    command,
    host: positionals[1] ?? null,
    cacheDir: values['cache-dir'] ?? mutationCacheDir(),
    remoteCache: values['remote-cache'] ?? DEFAULT_REMOTE_CACHE,
    root: values.root ?? process.cwd(),
    branch: values.branch ?? DEFAULT_BRANCH,
    out: values.out ?? null,
    ledger: values.ledger ?? null,
    snapshot: values.snapshot ?? null,
    help: values.help,
  }
}

/**
 * Run one child command and fail on its non-zero status.
 *
 * @param {string} command Executable.
 * @param {string[]} args Arguments.
 * @param {typeof spawnSync} [run] Spawner, injectable for tests.
 * @returns {void}
 * @throws {Error} When the command fails.
 */
export function checkedRun(command, args, run = spawnSync) {
  const result = run(command, args, { encoding: 'utf8' })
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim().split('\n').slice(-1)[0] ?? ''
    const label = args.length === 0 ? command : `${command} ${args[0]}`
    throw new Error(`${label} failed${detail === '' ? '' : `: ${detail}`}`)
  }
}

/**
 * Union both machines' result and selection trees.
 *
 * The pull direction runs first, so the push direction also carries the remote
 * verdicts the local machine did not have. `--ignore-existing` is what makes
 * this a union rather than an overwrite.
 *
 * @param {{localDir: string, host: string, remoteCache: string, run?: typeof spawnSync}} input Sync input.
 * @returns {void}
 */
export function syncCache({ localDir, host, remoteCache, run = spawnSync }) {
  if (!/^[A-Za-z0-9._@:-]+$/u.test(host)) throw new Error(`invalid host ${host}`)
  checkedRun('ssh', [host, 'mkdir', '-p', ...CACHE_TREES.map((tree) => `${remoteCache}/${tree}`)], run)
  for (const tree of CACHE_TREES) {
    checkedRun('rsync', ['-a', '--ignore-existing', `${host}:${remoteCache}/${tree}/`, `${localDir}/${tree}/`], run)
  }
  for (const tree of CACHE_TREES) {
    checkedRun('rsync', ['-a', '--ignore-existing', `${localDir}/${tree}/`, `${host}:${remoteCache}/${tree}/`], run)
  }
}

/**
 * Extract missing cache files from the orphan branch into the local cache.
 *
 * @param {{root: string, cacheDir: string, branch: string, run?: typeof spawnSync}} input Pull input.
 * @returns {number} Files copied.
 */
export function pullCache({ root, cacheDir, branch, run = spawnSync }) {
  checkedRun('git', ['-C', root, 'fetch', 'origin', branch], run)
  const temporary = mkdtempSync(join(tmpdir(), 'cowork-mutation-pull-'))
  try {
    const archive = join(temporary, 'cache.tar')
    checkedRun('git', ['-C', root, 'archive', '--format=tar', `--output=${archive}`, `origin/${branch}`, ...CACHE_TREES], run)
    checkedRun('tar', ['-xf', archive, '-C', temporary], run)
    let copied = 0
    for (const tree of CACHE_TREES) copied += unionCopy(join(temporary, tree), join(cacheDir, tree))
    return copied
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

/**
 * Every stored mutant verdict under one cache root, sorted by key.
 *
 * The nightly plan job captures this index before the shards run; the collect
 * job compares it with the merged cold ledger. A cache file that does not parse
 * or that names another format is skipped, the same rule `readMutantResult`
 * applies, so a corrupted file can never look like a pre-run verdict.
 *
 * @param {string} cacheDir Cache root.
 * @returns {Array<{envHash: string, key: string, file: string, operator: string, fingerprint: string, ordinal: number, status: string, writtenAt: string | null}>} Entries.
 */
export function cacheEntries(cacheDir) {
  const resultsDir = join(cacheDir, 'results')
  let environments
  try {
    environments = readdirSync(resultsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return []
  }
  const entries = []
  for (const environment of environments) {
    for (const name of readdirSync(join(resultsDir, environment.name))) {
      if (!name.endsWith('.json')) continue
      const entry = cacheEntryOf({ cacheDir, envHash: environment.name, name })
      if (entry !== null) entries.push(entry)
    }
  }
  return entries.sort((left, right) => left.key.localeCompare(right.key))
}

/** One cache entry, or null when the file is not a current-format verdict. */
function cacheEntryOf({ cacheDir, envHash, name }) {
  const parsed = readJson(join(cacheDir, 'results', envHash, name))
  if (parsed === null || typeof parsed !== 'object') return null
  if (parsed.formatVersion !== CACHE_FORMAT || typeof parsed.key !== 'string' || parsed.key !== name.slice(0, -'.json'.length)) return null
  return {
    envHash: typeof parsed.envHash === 'string' ? parsed.envHash : envHash,
    key: parsed.key,
    file: typeof parsed.file === 'string' ? parsed.file : '',
    operator: typeof parsed.operator === 'string' ? parsed.operator : '',
    fingerprint: typeof parsed.fingerprint === 'string' ? parsed.fingerprint : '',
    ordinal: typeof parsed.ordinal === 'number' ? parsed.ordinal : 0,
    status: typeof parsed.status === 'string' ? parsed.status : '',
    writtenAt: typeof parsed.writtenAt === 'string' ? parsed.writtenAt : null,
  }
}

/**
 * Build the pre-run cache index the collect job compares against.
 *
 * @param {{cacheDir: string, now?: Date}} input Cache root and clock.
 * @returns {{formatVersion: number, createdAt: string, cacheDir: string, entries: object[]}} Snapshot.
 */
export function buildSnapshot({ cacheDir, now = new Date() }) {
  return {
    formatVersion: SNAPSHOT_FORMAT,
    createdAt: now.toISOString(),
    cacheDir,
    entries: cacheEntries(cacheDir),
  }
}

/**
 * Write one JSON file, creating its directory.
 *
 * @param {string} path Target path.
 * @param {unknown} value JSON value.
 * @returns {void}
 */
function writeJsonFile(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Compare one cold ledger with the pre-run cache index, key by key.
 *
 * Only rows that carry a file environment are comparable: an equivalent mutant
 * never reads or writes the result cache, so it has no key. A missing key is a
 * new file environment (nothing to compare); a key whose `envHash` differs
 * cannot happen for the same key and is reported as a shape problem.
 *
 * @param {{ledger: object, snapshot: object, now?: Date}} input Merged ledger and snapshot.
 * @returns {{formatVersion: number, createdAt: string, runId: string, compared: number, missing: number, skipped: number, drift: number, drifts: object[]}} Report.
 */
export function compareWithSnapshot({ ledger, snapshot, now = new Date() }) {
  const byKey = new Map()
  for (const entry of Array.isArray(snapshot?.entries) ? snapshot.entries : []) byKey.set(entry.key, entry)
  const report = {
    formatVersion: SNAPSHOT_FORMAT,
    createdAt: now.toISOString(),
    runId: typeof ledger?.runId === 'string' ? ledger.runId : '',
    compared: 0,
    missing: 0,
    skipped: 0,
    drift: 0,
    drifts: [],
  }
  for (const row of Array.isArray(ledger?.mutants) ? ledger.mutants : []) driftRow({ row, byKey, report })
  report.drift = report.drifts.length
  return report
}

/** Fold one ledger row into the drift report. */
function driftRow({ row, byKey, report }) {
  if (typeof row.envHash !== 'string' || row.status === 'equivalent') {
    report.skipped += 1
    return
  }
  const key = mutantResultKey({
    envHash: row.envHash,
    operator: String(row.operator ?? ''),
    fingerprint: String(row.fingerprint ?? ''),
    ordinal: typeof row.ordinal === 'number' ? row.ordinal : 0,
  })
  const entry = byKey.get(key)
  if (entry === undefined || entry.envHash !== row.envHash) {
    report.missing += 1
    return
  }
  report.compared += 1
  if (entry.status === row.status) return
  report.drifts.push({
    file: row.file,
    line: row.line,
    operator: row.operator,
    fingerprint: row.fingerprint,
    ordinal: row.ordinal,
    envHash: row.envHash,
    cached: entry.status,
    cold: row.status,
    cachedAt: entry.writtenAt,
  })
}

/**
 * Run the cache command.
 *
 * `verify` returns its exit code instead of throwing so the collect job can
 * file the issue before it fails the run; a thrown error would skip the report.
 *
 * @param {string[]} [argv] Arguments after the script path.
 * @param {{log?: (line: string) => void, run?: typeof spawnSync, now?: Date}} [io] Output sink, spawner, and clock.
 * @returns {number} Exit code.
 */
export function main(argv = process.argv.slice(2), io = {}) {
  const log = io.log ?? ((line) => console.log(line))
  const values = parseCacheArgs(argv)
  if (values.help || values.command === null) {
    log(USAGE)
    return 0
  }
  if (values.command === 'sync') {
    if (values.host === null) throw new Error('sync needs a host')
    syncCache({ localDir: resolve(values.cacheDir), host: values.host, remoteCache: values.remoteCache, run: io.run })
    log(`synced ${values.cacheDir} with ${values.host}:${values.remoteCache}`)
    return 0
  }
  if (values.command === 'snapshot') {
    if (values.out === null) throw new Error('snapshot needs --out')
    const snapshot = buildSnapshot({ cacheDir: resolve(values.cacheDir), now: io.now })
    writeJsonFile(resolve(values.out), snapshot)
    log(`snapshot: ${String(snapshot.entries.length)} cache entries -> ${resolve(values.out)}`)
    return 0
  }
  if (values.command === 'verify') return verifyCommand({ values, log, now: io.now })
  const copied = pullCache({ root: resolve(values.root), cacheDir: resolve(values.cacheDir), branch: values.branch, run: io.run })
  log(`pulled ${String(copied)} missing cache file(s) from origin/${values.branch}`)
  return 0
}

/** The `verify` command: print every drift, then return its exit code. */
function verifyCommand({ values, log, now }) {
  if (values.ledger === null || values.snapshot === null) throw new Error('verify needs --ledger and --snapshot')
  const ledger = JSON.parse(readFileSync(resolve(values.ledger), 'utf8'))
  const snapshot = JSON.parse(readFileSync(resolve(values.snapshot), 'utf8'))
  const report = compareWithSnapshot({ ledger, snapshot, now })
  for (const drift of report.drifts) {
    log(`DRIFT ${drift.file}:${String(drift.line)} ${String(drift.operator)} ${String(drift.fingerprint)}#${String(drift.ordinal)}: cache ${String(drift.cached)}, cold ${String(drift.cold)}`)
  }
  if (values.out !== null) writeJsonFile(resolve(values.out), report)
  log(`cache-check: compared ${String(report.compared)}, missing ${String(report.missing)}, skipped ${String(report.skipped)}, drift ${String(report.drift)}`)
  return report.drift === 0 ? 0 : 1
}

runScript(import.meta.url, () => {
  process.exitCode = main()
}, 'mutation-cache')
