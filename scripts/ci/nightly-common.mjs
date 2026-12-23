#!/usr/bin/env node
/**
 * Shared helpers for the nightly workflow scripts.
 *
 * The nightly YAML keeps only triggers, permissions, needs, if expressions,
 * and script calls; runner checks, cache setup, and staged-worktree copying
 * live here so heavy-nightly and mutation-nightly cannot drift. The inline
 * checkout in heavy-nightly is the only pre-checkout bootstrap exception.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** npm cache ceiling before the nightly clears it (2 GiB). */
export const NPM_CACHE_LIMIT_KB = 2_097_152

/** The machine-local mutation cache root. */
export const MUTATION_CACHE_ROOT = '.cache/dsh-cowork/mutation'

/** The machine-local staged mutation worktree. */
export const MUTATION_STAGE_REPO = '.cache/dsh-cowork/mutation/repo'

/**
 * Run one child command and fail with a bounded stderr detail.
 *
 * @param {string} command Executable.
 * @param {string[]} args Arguments.
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, encoding?: BufferEncoding, spawn?: typeof spawnSync}} [options] Spawn options.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} Result.
 */
export function checkedRun(command, args, options = {}) {
  const spawn = options.spawn ?? spawnSync
  const result = spawn(command, args, { cwd: options.cwd, env: options.env, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim().split('\n').slice(-1)[0] ?? ''
    throw new Error(`${command} ${args[0] ?? ''} failed${detail === '' ? ` (exit ${String(result.status)})` : `: ${detail}`}`)
  }
  return result
}

/** Run one command without checking its exit status. */
export function runRaw(command, args, options = {}) {
  const spawn = options.spawn ?? spawnSync
  const result = spawn(command, args, { cwd: options.cwd, env: options.env, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  return result
}

/**
 * Check that the runner Node matches `.node-version`.
 *
 * @param {{cwd?: string, version?: string}} [input] Workspace and reported version.
 * @returns {void}
 * @throws {Error} When the versions differ.
 */
export function verifyNodeVersion({ cwd = process.cwd(), version = process.version } = {}) {
  const expected = `v${readFileSync(join(cwd, '.node-version'), 'utf8').trim()}`
  if (version !== expected) throw new Error(`runner Node ${version} does not match .node-version ${expected}`)
}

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
 * @param {{cwd?: string, env?: NodeJS.ProcessEnv, home?: string, spawn?: typeof spawnSync}} [input] Run context.
 * @returns {string} Cache directory.
 */
export function configureNpmCache({ cwd = process.cwd(), env = process.env, home = env.HOME ?? homedir(), spawn = spawnSync } = {}) {
  const cacheDir = join(home, '.cache', 'dsh-cowork', 'npm')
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
 * Copy the staged mutation worktree into a job workspace and verify its HEAD.
 *
 * @param {{workspace: string, stage: string, sha: string, missingMessage: string, mismatchMessage?: string, env?: NodeJS.ProcessEnv, spawn?: typeof spawnSync}} input Copy input.
 * @returns {void}
 */
export function copyStagedWorktree({ workspace, stage, sha, missingMessage, mismatchMessage = `the staged worktree is not at ${sha}`, env = process.env, spawn = spawnSync }) {
  if (!existsSync(join(stage, '.git'))) throw new Error(missingMessage)
  checkedRun('rsync', ['-a', '--delete', '--exclude', 'node_modules', '--exclude', '.dsh-cowork', `${stage}/`, `${workspace}/`], { env, spawn })
  const result = checkedRun('git', ['-C', workspace, 'rev-parse', 'HEAD'], { env, spawn })
  if (String(result.stdout).trim() !== sha) throw new Error(mismatchMessage)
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

/**
 * Run one CLI only when its file is the process entry point, annotating errors.
 *
 * @param {string} importMetaUrl `import.meta.url` of the calling script.
 * @param {() => Promise<void>|void} main Entry function.
 * @returns {void}
 */
export function runCli(importMetaUrl, main) {
  if (process.argv[1] === undefined || resolve(process.argv[1]) !== fileURLToPath(importMetaUrl)) return
  Promise.resolve().then(main).then((code) => {
    if (typeof code === 'number') process.exitCode = code
  }).catch((error) => {
    process.stderr.write(`::error::${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  })
}
