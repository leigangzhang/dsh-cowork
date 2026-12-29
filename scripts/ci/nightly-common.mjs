/**
 * GitHub Actions nightly runner setup.
 *
 * The pure child-process, Node-version, and staged-worktree helpers live in
 * `scripts/lib/nightly-support.mjs`; this module keeps only the `GITHUB_ENV`
 * cache wiring and the git default setup that the nightly job steps call.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { checkedRun } from '../lib/nightly-support.mjs'

/** npm cache ceiling before the nightly clears it (2 GiB). */
export const NPM_CACHE_LIMIT_KB = 2_097_152

/** The machine-local mutation cache root. */
export const MUTATION_CACHE_ROOT = '.cache/dsh-cowork/mutation'

/** npm cache directory shared by heavy jobs on one machine. */
export const HEAVY_NPM_CACHE_NAME = 'npm'

/** npm cache directory used by mutation jobs, separate from heavy's. */
export const MUTATION_NPM_CACHE_NAME = 'mutation-npm'

/** The machine-local staged mutation worktree. */
export const MUTATION_STAGE_REPO = '.cache/dsh-cowork/mutation/repo'

/** Read a directory's disk usage in KiB. */
function directoryKb(directory, spawn) {
  const result = checkedRun('du', ['-sk', directory], { spawn })
  const kb = Number(String(result.stdout).trim().split(/\s+/u)[0])
  if (!Number.isSafeInteger(kb) || kb < 0) throw new Error(`du -sk ${directory} returned an unusable size`)
  return kb
}

/** Clear the npm cache when it is over the nightly ceiling. */
function trimNpmCache({ cacheDir, sizeKb, cwd, env, spawn }) {
  if (sizeKb <= NPM_CACHE_LIMIT_KB) return
  console.log(`npm cache is ${String(sizeKb)}KB; clearing it before install`)
  checkedRun('npm', ['cache', 'clean', '--force', '--cache', cacheDir], { cwd, env, spawn })
}

/**
 * Create the npm cache directory, trim it at the ceiling, and export its path.
 *
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, home?: string, spawn?: typeof spawnSync, cacheName?: string}} [input] Run context.
 * @returns {string} Cache directory.
 */
export function configureNpmCache({
  cwd = process.cwd(),
  env = process.env,
  home = env.HOME ?? homedir(),
  spawn = spawnSync,
  cacheName = HEAVY_NPM_CACHE_NAME,
} = {}) {
  const cacheDir = join(home, '.cache', 'dsh-cowork', cacheName)
  mkdirSync(cacheDir, { recursive: true })
  trimNpmCache({ cacheDir, sizeKb: directoryKb(cacheDir, spawn), cwd, env, spawn })
  const target = env.GITHUB_ENV
  if (typeof target !== 'string' || target === '') throw new Error('GITHUB_ENV is not set')
  appendFileSync(target, `npm_config_cache=${cacheDir}\n`, 'utf8')
  return cacheDir
}

/**
 * Pin the temporary-test default branch for local git commands.
 *
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, spawn?: typeof spawnSync}} [input] Run context.
 * @returns {void}
 */
export function configureGitDefaults({ cwd = process.cwd(), env = process.env, spawn = spawnSync } = {}) {
  checkedRun('git', ['config', '--global', 'init.defaultBranch', 'main'], { cwd, env, spawn })
}

/**
 * Parse the GitHub `steps` context JSON passed as STEP_OUTCOMES.
 *
 * @param {string|undefined} raw Serialized steps context.
 * @returns {Record<string, object>} Step entries, or an empty object when invalid.
 */
export function parseStepOutcomes(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return {}
  try {
    const parsed = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    console.error('::warning::STEP_OUTCOMES is not valid JSON; the summary lists no step results')
    return {}
  }
}
