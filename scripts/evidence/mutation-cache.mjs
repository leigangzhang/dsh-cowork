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
 * [tests/mutation.md](../../tests/mutation.md) owns the cache rules.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'
import { mutationCacheDir, unionCopy } from './mutation/cache.mjs'

/** The cache subdirectories the sync moves. */
const CACHE_TREES = Object.freeze(['results', 'selection'])

/** The default remote cache path, relative to the SSH user's home. */
const DEFAULT_REMOTE_CACHE = '.cache/dsh-cowork/mutation'

/** The orphan branch the nightly collect owns. */
const DEFAULT_BRANCH = 'baseline/mutation'

const USAGE = [
  'usage: node scripts/evidence/mutation-cache.mjs sync <host> [--cache-dir <path>] [--remote-cache <path>]',
  '       node scripts/evidence/mutation-cache.mjs pull [--root <path>] [--branch <name>] [--cache-dir <path>]',
].join('\n')

/**
 * Parse the cache command line.
 *
 * @param {string[]} argv Arguments after the script path.
 * @returns {{command: 'sync' | 'pull' | null, host: string | null, cacheDir: string, remoteCache: string, root: string, branch: string, help: boolean}} Parsed flags.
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
      help: { type: 'boolean', default: false },
    },
    strict: true,
  })
  const command = positionals[0] ?? null
  if (command !== null && command !== 'sync' && command !== 'pull') {
    throw new Error(`unknown command ${command}; expected sync or pull`)
  }
  return {
    command,
    host: positionals[1] ?? null,
    cacheDir: values['cache-dir'] ?? mutationCacheDir(),
    remoteCache: values['remote-cache'] ?? DEFAULT_REMOTE_CACHE,
    root: values.root ?? process.cwd(),
    branch: values.branch ?? DEFAULT_BRANCH,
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
 * Run the cache command.
 *
 * @param {string[]} [argv] Arguments after the script path.
 * @param {{log?: (line: string) => void, run?: typeof spawnSync}} [io] Output sink and spawner.
 * @returns {void}
 */
export function main(argv = process.argv.slice(2), io = {}) {
  const log = io.log ?? ((line) => console.log(line))
  const values = parseCacheArgs(argv)
  if (values.help || values.command === null) {
    log(USAGE)
    return
  }
  if (values.command === 'sync') {
    if (values.host === null) throw new Error('sync needs a host')
    syncCache({ localDir: resolve(values.cacheDir), host: values.host, remoteCache: values.remoteCache, run: io.run })
    log(`synced ${values.cacheDir} with ${values.host}:${values.remoteCache}`)
    return
  }
  const copied = pullCache({ root: resolve(values.root), cacheDir: resolve(values.cacheDir), branch: values.branch, run: io.run })
  log(`pulled ${String(copied)} missing cache file(s) from origin/${values.branch}`)
}

runScript(import.meta.url, () => main(), 'mutation-cache')
