/**
 * Pure process helpers shared by the nightly workflow commands.
 *
 * Runner environment setup that writes `GITHUB_ENV` stays in
 * `scripts/ci/nightly-common.mjs`; these commands and checks have no GitHub
 * side effects.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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
