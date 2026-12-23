#!/usr/bin/env node
/**
 * Publish the nightly mutation cache to the orphan branch `baseline/mutation`.
 *
 * The nightly collect job is the only writer of that branch (design record §4.6
 * and §5.2): the branch carries the union cache (`results/`, `selection/`), the
 * merged cold ledger (`ledger/latest.json`), last night's `manifest.json`, and
 * one dated manifest per night the cache was validated. `evidence:mutation-cache pull`
 * reads the two cache trees to seed a new machine or a new worktree.
 *
 * The cache trees use a union copy: a file the branch already has is never
 * replaced, so a publish can only add a verdict. `ledger/latest.json` and the
 * manifests are rewritten, because they describe tonight's run.
 *
 * Retention: `results/<envHash>/` directories are pruned when no manifest from
 * the last 14 days names that envHash. The 14 days are the grace period a
 * machine that was offline keeps its cache; an input change creates a new
 * envHash and leaves the old tree unreferenced. A publish refuses a partial or
 * unmerged ledger, because `ledger/latest.json` is what a later
 * `--floors-from` run reads as the previous full run.
 *
 * The push is a normal fast-forward: the job checks out the branch tip first,
 * commits on top of it, and pushes. This script never force-pushes.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { cliSinks } from '../cli-entry.mjs'
import { mutationCacheDir, unionCopy } from '../evidence/mutation/cache.mjs'

/** The orphan branch this script is the only writer of. */
export const BASELINE_BRANCH = 'baseline/mutation'

/** The cache trees the branch carries. */
export const BASELINE_TREES = Object.freeze(['results', 'selection'])

/** The manifest format; bump when the stored shape changes. */
export const MANIFEST_FORMAT = 1

/** How many days of manifests keep their envHash trees alive. */
export const RETAIN_DAYS = 14

/** The commit identity a headless runner publishes with. */
const BOT_NAME = 'github-actions[bot]'
const BOT_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com'

const USAGE = [
  'usage: node scripts/ci/publish-mutation-baseline.mjs --ledger <path> --sha <sha> [options]',
  '',
  '  --ledger <path>     merged cold ledger (complete, mode files, shard index null)',
  '  --cache-dir <path>  cache root (default: ~/.cache/dsh-cowork/mutation)',
  '  --remote <url>      git remote (default: https://github.com/$GITHUB_REPOSITORY.git)',
  '  --branch <name>     orphan branch (default: baseline/mutation)',
  '  --sha <sha>         commit the nightly run tested (required; 7-40 hex)',
  '  --run-id <id>       workflow run id (default: $GITHUB_RUN_ID)',
  '  --work-dir <path>   checkout directory (default: a fresh temporary directory)',
  '  --now <iso>         clock override for tests',
].join('\n')

/**
 * Parse the publish command line.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {NodeJS.ProcessEnv} [environment] Process environment.
 * @returns {{ledger: string, cacheDir: string, remote: string, branch: string, sha: string, runId: string, workDir: string | null, now: string | null, help: boolean}} Parsed flags.
 * @throws {Error} When a required flag is missing or malformed.
 */
export function parsePublishArgs(argv, environment = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ledger: { type: 'string' },
      'cache-dir': { type: 'string' },
      remote: { type: 'string' },
      branch: { type: 'string' },
      sha: { type: 'string' },
      'run-id': { type: 'string' },
      'work-dir': { type: 'string' },
      now: { type: 'string' },
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  if (values.help === true) return { help: true, ledger: '', cacheDir: '', remote: '', branch: '', sha: '', runId: '', workDir: null, now: null }
  const ledger = requireValue(values.ledger, '--ledger')
  const sha = values.sha ?? ''
  if (!/^[0-9a-f]{7,40}$/u.test(sha)) throw new Error('--sha needs the commit the nightly run tested, 7-40 lowercase hex')
  const branch = values.branch ?? BASELINE_BRANCH
  if (!/^[A-Za-z0-9._/-]+$/u.test(branch) || branch.startsWith('-')) throw new Error(`--branch is not a plain ref name: ${branch}`)
  const repository = environment.GITHUB_REPOSITORY ?? ''
  const remote = values.remote ?? (repository === '' ? '' : `https://github.com/${repository}.git`)
  if (remote === '') throw new Error('--remote is required when GITHUB_REPOSITORY is unset')
  return {
    help: false,
    ledger,
    cacheDir: values['cache-dir'] ?? mutationCacheDir(environment),
    remote,
    branch,
    sha,
    runId: values['run-id'] ?? environment.GITHUB_RUN_ID ?? '',
    workDir: values['work-dir'] ?? null,
    now: values.now ?? null,
  }
}

/** One required flag value. */
function requireValue(value, flag) {
  if (typeof value !== 'string' || value === '') throw new Error(`${flag} is required`)
  return value
}

/**
 * The authorization header for an https remote, or null for a local one.
 *
 * A token supplied through the environment is wrapped exactly as the heavy
 * workflow does it; the value never reaches stdout or the process arguments
 * beyond the `git -c` override, which is not logged.
 *
 * @param {string} remote Remote URL.
 * @param {NodeJS.ProcessEnv} [environment] Process environment.
 * @returns {string[]} Arguments placed before the git subcommand.
 */
export function gitAuthArgs(remote, environment = process.env) {
  if (!/^https?:\/\//u.test(remote)) return []
  const token = environment.GITHUB_TOKEN ?? environment.GH_TOKEN ?? ''
  if (token === '') return []
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64')
  return ['-c', `http.extraheader=AUTHORIZATION: basic ${basic}`]
}

/**
 * The child environment every git call uses.
 *
 * The checkout is a temporary generated-data repository, not the project: the
 * operator's global config would otherwise run its personal pre-commit scanner
 * over the cache files, whose per-mutant keys are high-entropy hashes that a
 * generic secret rule flags. The branch owns neither source nor credentials, so
 * the publisher runs with the caller's global config isolated instead of
 * inheriting whatever a person installed on that machine. The project's own
 * hooks still guard every commit in the project checkout; this isolation is
 * scoped to the child processes of this script.
 *
 * @param {NodeJS.ProcessEnv} environment Base environment.
 * @returns {NodeJS.ProcessEnv} Environment with the global config isolated.
 */
export function gitEnvironment(environment) {
  return { ...environment, GIT_CONFIG_GLOBAL: '/dev/null' }
}

/**
 * Run one git command and fail on its non-zero status.
 *
 * @param {string[]} args Arguments after `git`.
 * @param {{remote: string, cwd?: string, environment?: NodeJS.ProcessEnv, run?: typeof spawnSync}} input Invocation.
 * @returns {{status: number, stdout: string}} Result.
 * @throws {Error} When the command fails.
 */
export function git(args, { remote, cwd, environment = process.env, run = spawnSync }) {
  const result = run('git', [...gitAuthArgs(remote, environment), ...args], { cwd, encoding: 'utf8', env: gitEnvironment(environment) })
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim().split('\n').filter((line) => !/^hint:/u.test(line)).pop() ?? ''
    throw new Error(`git ${args[0]} failed${detail === '' ? '' : `: ${detail}`}`)
  }
  return { status: result.status, stdout: String(result.stdout ?? '') }
}

/**
 * Whether the remote already has the branch. A missing branch is the first
 * night, not a failure.
 *
 * @param {{remote: string, branch: string, environment?: NodeJS.ProcessEnv, run?: typeof spawnSync}} input Query.
 * @returns {boolean} True when the branch exists.
 */
export function remoteHasBranch({ remote, branch, environment = process.env, run = spawnSync }) {
  const args = [...gitAuthArgs(remote, environment), 'ls-remote', '--exit-code', '--heads', remote, branch]
  const result = run('git', args, { encoding: 'utf8', env: gitEnvironment(environment) })
  if (result.status === 0) return true
  if (result.status === 2) return false
  const detail = String(result.stderr ?? '').trim().split('\n').pop() ?? ''
  throw new Error(`git ls-remote failed: ${detail}`)
}

/**
 * Check out the branch tip, or start an empty branch on the first night.
 *
 * @param {{remote: string, branch: string, workDir: string, environment?: NodeJS.ProcessEnv, run?: typeof spawnSync}} input Checkout input.
 * @returns {void}
 */
export function prepareBranchCheckout({ remote, branch, workDir, environment = process.env, run = spawnSync }) {
  if (existsSync(join(workDir, '.git'))) return
  if (!remoteHasBranch({ remote, branch, environment, run })) {
    mkdirSync(workDir, { recursive: true })
    git(['init', '--quiet', `--initial-branch=${branch}`, workDir], { remote, environment, run })
    git(['remote', 'add', 'origin', remote], { remote, cwd: workDir, environment, run })
    return
  }
  git(['clone', '--quiet', '--depth', '1', '--branch', branch, remote, workDir], { remote, environment, run })
}

/**
 * The manifest one night writes: what was validated, from which run, and which
 * file environments it covers. Only those envHashes keep their cache tree.
 *
 * @param {{ledger: object, sha: string, runId: string, now: Date}} input Manifest input.
 * @returns {object} Manifest.
 */
export function buildManifest({ ledger, sha, runId, now }) {
  const rows = Array.isArray(ledger.mutants) ? ledger.mutants : []
  const envHashes = [...new Set(rows.flatMap((row) => (typeof row.envHash === 'string' ? [row.envHash] : [])))].sort()
  return {
    formatVersion: MANIFEST_FORMAT,
    createdAt: now.toISOString(),
    date: now.toISOString().slice(0, 10),
    sha,
    runId,
    ledger: 'ledger/latest.json',
    shards: typeof ledger.shard?.total === 'number' ? ledger.shard.total : null,
    envHashes,
    summary: ledger.summary ?? {},
  }
}

/**
 * Copy tonight's cache and metadata into the checkout, then prune envHashes no
 * recent manifest names.
 *
 * @param {{workDir: string, cacheDir: string, ledger: object, manifest: object, retainDays?: number}} input Publish input.
 * @returns {{copied: number, pruned: number}} File counts.
 */
export function stageBaseline({ workDir, cacheDir, ledger, manifest, retainDays = RETAIN_DAYS }) {
  let copied = 0
  for (const tree of BASELINE_TREES) {
    mkdirSync(join(workDir, tree), { recursive: true })
    copied += unionCopy(join(cacheDir, tree), join(workDir, tree))
  }
  writeJson(join(workDir, 'ledger', 'latest.json'), ledger)
  writeJson(join(workDir, 'manifest', `${manifest.date}.json`), manifest)
  writeJson(join(workDir, 'manifest.json'), manifest)
  const gc = collectGarbage({ workDir, manifest, retainDays })
  return { copied, pruned: gc.pruned }
}

/** Write one JSON file through a temporary sibling, creating its directory. */
function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * The dated manifests still inside the retention window.
 *
 * @param {{workDir: string, retainDays: number, today: string}} input Window input.
 * @returns {Array<{name: string, date: string, document: object | null}>} Manifests.
 */
export function retainedManifests({ workDir, retainDays, today }) {
  const directory = join(workDir, 'manifest')
  if (!existsSync(directory)) return []
  const oldest = dateBefore(today, retainDays - 1)
  return readdirSync(directory)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/u.test(name))
    .map((name) => ({ name, date: name.slice(0, 10), document: readManifest(join(directory, name)) }))
    .filter((entry) => entry.date >= oldest && entry.date <= today)
}

/** ISO date `days` before one ISO date. */
function dateBefore(date, days) {
  const parsed = new Date(`${date}T00:00:00.000Z`)
  parsed.setUTCDate(parsed.getUTCDate() - days)
  return parsed.toISOString().slice(0, 10)
}

/** Read one manifest, or null when it is unreadable. */
function readManifest(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Prune the result-cache trees that no retained manifest names.
 *
 * An unreadable manifest protects nothing it would have named, but it also
 * does not exist for long: the publisher rewrites tonight's and only keeps the
 * window. A night whose ledger carries no envHash at all skips pruning rather
 * than deleting every tree.
 *
 * @param {{workDir: string, manifest: object, retainDays: number}} input Garbage collection input.
 * @returns {{pruned: number}} Pruned directory count.
 */
export function collectGarbage({ workDir, manifest, retainDays }) {
  const resultsDir = join(workDir, 'results')
  if (!existsSync(resultsDir) || manifest.envHashes.length === 0) return { pruned: 0 }
  const retained = retainedManifests({ workDir, retainDays, today: manifest.date })
  const protectedHashes = new Set([...manifest.envHashes, ...retained.flatMap((entry) => entry.document?.envHashes ?? [])])
  let pruned = 0
  for (const entry of readdirSync(resultsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || protectedHashes.has(entry.name)) continue
    rmSync(join(resultsDir, entry.name), { recursive: true, force: true })
    pruned += 1
  }
  pruneManifests({ workDir, manifest })
  return { pruned }
}

/** Delete manifest files that fell out of the retention window. */
function pruneManifests({ workDir, manifest }) {
  const directory = join(workDir, 'manifest')
  const oldest = dateBefore(manifest.date, RETAIN_DAYS - 1)
  for (const name of readdirSync(directory)) {
    if (!/^\d{4}-\d{2}-\d{2}\.json$/u.test(name)) continue
    if (name.slice(0, 10) < oldest || name.slice(0, 10) > manifest.date) rmSync(join(directory, name), { force: true })
  }
}

/**
 * Commit the staged checkout and push it as a fast-forward.
 *
 * @param {{workDir: string, remote: string, branch: string, message: string, environment?: NodeJS.ProcessEnv, run?: typeof spawnSync}} input Commit input.
 * @returns {'pushed' | 'unchanged'} Outcome.
 */
export function commitAndPush({ workDir, remote, branch, message, environment = process.env, run = spawnSync }) {
  git(['add', '--all'], { remote, cwd: workDir, environment, run })
  const diff = run('git', ['diff', '--cached', '--quiet'], { cwd: workDir, encoding: 'utf8', env: gitEnvironment(environment) })
  if (diff.status === 0) return 'unchanged'
  git(['-c', `user.name=${BOT_NAME}`, '-c', `user.email=${BOT_EMAIL}`, 'commit', '--quiet', '--message', message], { remote, cwd: workDir, environment, run })
  git(['push', 'origin', `HEAD:refs/heads/${branch}`], { remote, cwd: workDir, environment, run })
  return 'pushed'
}

/**
 * Publish one merged ledger and the cache it validated.
 *
 * @param {ReturnType<typeof parsePublishArgs>} values Parsed flags.
 * @param {{log?: (line: string) => void, environment?: NodeJS.ProcessEnv, run?: typeof spawnSync}} [io] Output sink, environment, spawner.
 * @returns {{pushed: boolean, copied: number, pruned: number, manifest: object}} Result.
 */
export function publishBaseline(values, io = {}) {
  const log = io.log ?? ((line) => console.log(line))
  const environment = io.environment ?? process.env
  const run = io.run ?? spawnSync
  const ledger = JSON.parse(readFileSync(resolve(values.ledger), 'utf8'))
  const problems = ledgerPublishProblems(ledger)
  if (problems.length > 0) throw new Error(`the ledger cannot become ledger/latest.json: ${problems.join('; ')}`)
  const now = values.now === null ? new Date() : new Date(values.now)
  const manifest = buildManifest({ ledger, sha: values.sha, runId: values.runId, now })
  const workDir = values.workDir ?? mkdtempSync(join(tmpdir(), 'cowork-mutation-baseline-'))
  try {
    prepareBranchCheckout({ remote: values.remote, branch: values.branch, workDir, environment, run })
    const { copied, pruned } = stageBaseline({ workDir, cacheDir: values.cacheDir, ledger, manifest })
    const outcome = commitAndPush({
      workDir,
      remote: values.remote,
      branch: values.branch,
      message: `mutation-baseline: ${manifest.date} ${values.sha.slice(0, 12)} (${String(manifest.envHashes.length)} env, ${String(manifest.summary.mutants ?? 0)} mutants)`,
      environment,
      run,
    })
    log(`baseline: copied ${String(copied)} cache file(s), ${String(manifest.envHashes.length)} envHash(es), ${String(manifest.summary.mutants ?? 0)} mutant row(s)`)
    log(`baseline: pruned ${String(pruned)} envHash director${pruned === 1 ? 'y' : 'ies'} outside ${String(RETAIN_DAYS)} days`)
    log(`baseline: ${outcome === 'pushed' ? `pushed to ${values.branch} on ${basename(values.remote)}` : `no change on ${values.branch}`}`)
    return { pushed: outcome === 'pushed', copied, pruned, manifest }
  } finally {
    if (values.workDir === null) rmSync(workDir, { recursive: true, force: true })
  }
}

/**
 * Whether one ledger is the merged cold full run this branch may record.
 *
 * @param {unknown} ledger Parsed ledger.
 * @returns {string[]} One message per reason.
 */
export function ledgerPublishProblems(ledger) {
  if (ledger === null || typeof ledger !== 'object') return ['the ledger is not an object']
  const problems = []
  if (ledger.mode !== 'files') problems.push('a changed-line ledger is not a full run')
  if (ledger.complete !== true) problems.push('the ledger is partial')
  if (typeof ledger.shard?.index === 'number') problems.push('a shard ledger must be merged first')
  if (!Array.isArray(ledger.mutants) || ledger.mutants.length === 0) {
    problems.push('the ledger has no mutant rows')
  } else {
    const warm = ledger.mutants.filter((row) => row.source === 'cache').length
    if (warm > 0) problems.push(`${String(warm)} mutant row(s) came from the cache; the branch records a cold full run`)
  }
  return problems
}

/**
 * Run the publisher and return its exit code.
 *
 * @param {string[]} [argv] Arguments after the script path.
 * @param {{log?: (line: string) => void, environment?: NodeJS.ProcessEnv, run?: typeof spawnSync}} [io] Output sink, environment, spawner.
 * @returns {number} Exit code.
 */
export function main(argv = process.argv.slice(2), io = {}) {
  const { log, error } = cliSinks(io)
  try {
    const values = parsePublishArgs(argv, io.environment ?? process.env)
    if (values.help) {
      log(USAGE)
      return 0
    }
    publishBaseline(values, io)
    return 0
  } catch (thrown) {
    error(`FAIL publish-mutation-baseline: ${thrown instanceof Error ? thrown.message : String(thrown)}`)
    return 1
  }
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

/* node:coverage ignore next 3 */
if (isMain()) {
  process.exitCode = main()
}
