#!/usr/bin/env node
/**
 * Prepare the heavy runner before installing dependencies.
 *
 * The job requires the runner's Node to match `.node-version`, points npm at
 * the persistent machine cache through `GITHUB_ENV`, resolves the runner's dsh
 * binary for the host gates, sets the default branch for temporary test
 * repositories, and starts an empty command-results file for the heavy
 * publisher.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { resolveDshBinary } from '../lib/runner-paths.mjs'

function requiredEnv(env, name) {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}

function expectedNodeVersion(cwd) {
  return `v${readFileSync(join(cwd, '.node-version'), 'utf8').trim()}`
}

function assertNodeVersion(nodeVersion, expected) {
  if (nodeVersion !== expected) {
    throw new Error(`runner Node ${nodeVersion} does not match .node-version (${expected})`)
  }
}

function runnerEnv(env) {
  return {
    githubEnv: requiredEnv(env, 'GITHUB_ENV'),
    commandsFile: requiredEnv(env, 'HEAVY_COMMANDS_FILE'),
  }
}

function npmCacheDir(env) {
  const home = env.HOME ?? homedir()
  return join(home, '.cache', 'dsh-cowork', 'npm')
}

function configureGitBranch(cwd, env) {
  const git = spawnSync('git', ['config', '--global', 'init.defaultBranch', 'main'], { cwd, env, encoding: 'utf8' })
  if (git.error !== undefined) throw git.error
  if (git.status !== 0) {
    throw new Error(`git config --global init.defaultBranch main: ${String(git.stderr ?? '').trim()}`)
  }
}

/**
 * Verify the Node version and write the runner defaults.
 *
 * @param {{cwd?: string, env?: Record<string, string | undefined>,
 *   nodeVersion?: string}} [input] Injectable environment for tests.
 * @returns {{cacheDir: string, nodeVersion: string, dsh: {value: string, variable: string, source: string}}} Prepared values.
 */
export function prepareRunner({ cwd = process.cwd(), env = process.env, nodeVersion = process.version } = {}) {
  assertNodeVersion(nodeVersion, expectedNodeVersion(cwd))
  const { githubEnv, commandsFile } = runnerEnv(env)
  const dsh = resolveDshBinary({ environment: env })
  const cacheDir = npmCacheDir(env)
  appendFileSync(
    githubEnv,
    `npm_config_cache=${cacheDir}\nDSH_BIN_PATH=${dsh.value}\nDSH_BIN_LATEST=${dsh.value}\nDSH_BIN=${dsh.value}\n`,
  )
  configureGitBranch(cwd, env)
  writeFileSync(commandsFile, '')
  return { cacheDir, nodeVersion, dsh }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    const prepared = prepareRunner()
    process.stdout.write(`prepared runner: Node ${prepared.nodeVersion}, npm cache ${prepared.cacheDir}, dsh ${prepared.dsh.value} (${prepared.dsh.source})\n`)
  } catch (error) {
    process.stderr.write(`heavy-prepare: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
