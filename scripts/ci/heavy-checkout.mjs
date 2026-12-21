#!/usr/bin/env node
/**
 * Check out the CI merge commit in the heavy runner's workspace.
 *
 * The heavy runner keeps a persistent checkout of the repository, but the job
 * workspace starts empty (or with a previous run's files). The step clones the
 * local checkout without checkout, then fetches the exact merge commit from the
 * real origin. A local checkout advertises only its own refs, so a merge commit
 * created on origin after the last fetch is not present in the clone; fetching
 * the commit by SHA from origin is what makes the checkout work (KI-88).
 *
 * Inputs are environment variables: `LOCAL_REPO`, `MERGE_REF`, `SOURCE_TOKEN`,
 * `GITHUB_REPOSITORY`, optional `SOURCE_URL`, and `GITHUB_WORKSPACE` (defaults
 * to the current directory). The token reaches git only through an extra
 * header, never through a logged command line.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function requiredEnv(env, name) {
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`${name} is not set`)
  return value
}

function runGit(args, { cwd, env, label }) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || `git exited with status ${String(result.status)}`
    throw new Error(`${label}: ${detail}`)
  }
  return result.stdout
}

/**
 * Replace the workspace contents and check out the merge commit.
 *
 * @param {{workspace: string, localRepo: string, sourceUrl: string,
 *   sourceToken: string, ref: string, env?: Record<string, string | undefined>}} input
 *   Checkout inputs.
 * @returns {{head: string}} The checked-out commit.
 */
export function checkoutMergeCommit({ workspace, localRepo, sourceUrl, sourceToken, ref, env = process.env }) {
  const root = resolve(workspace)
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`workspace does not exist: ${root}`)
  }
  if (resolve(localRepo) === root) throw new Error('LOCAL_REPO must not be the job workspace')
  if (!existsSync(join(localRepo, '.git'))) {
    throw new Error(`local repository not found at ${localRepo}`)
  }
  for (const entry of readdirSync(root)) rmSync(join(root, entry), { recursive: true, force: true })
  runGit(['clone', '--no-hardlinks', '--no-checkout', localRepo, '.'], { cwd: root, env, label: 'git clone' })
  const auth = Buffer.from(`x-access-token:${sourceToken}`, 'utf8').toString('base64')
  runGit(['-c', `http.extraheader=AUTHORIZATION: basic ${auth}`, 'fetch', '--no-tags', sourceUrl, ref], {
    cwd: root,
    env,
    label: 'git fetch',
  })
  runGit(['checkout', '--detach', 'FETCH_HEAD'], { cwd: root, env, label: 'git checkout' })
  return { head: runGit(['rev-parse', 'HEAD'], { cwd: root, env, label: 'git rev-parse' }).trim() }
}

function main(env = process.env) {
  const workspace = env.GITHUB_WORKSPACE ?? process.cwd()
  const localRepo = requiredEnv(env, 'LOCAL_REPO')
  const ref = requiredEnv(env, 'MERGE_REF')
  const sourceToken = requiredEnv(env, 'SOURCE_TOKEN')
  const repository = requiredEnv(env, 'GITHUB_REPOSITORY')
  const sourceUrl = env.SOURCE_URL ?? `https://github.com/${repository}.git`
  const { head } = checkoutMergeCommit({ workspace, localRepo, sourceUrl, sourceToken, ref, env })
  process.stdout.write(`checked out ${head}\n`)
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`heavy-checkout: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
