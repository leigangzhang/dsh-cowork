#!/usr/bin/env node
/**
 * Copy the machine-local visual baselines into the heavy checkout.
 *
 * Visual baselines are darwin-only and untracked by design. The heavy job
 * checks out a fresh clone from origin, so the persistent local checkout must
 * provide them. A missing directory fails with the path and the update command
 * instead of letting the visual lane fail later as a missing snapshot.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function assertBaselinesDirectory(source, localRepo) {
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(`visual baselines are missing; run npm run test:visual:update in ${localRepo}`)
  }
}

function rsyncFailure(result) {
  return String(result.stderr ?? '').trim()
}

function runRsync(source, destination) {
  const result = spawnSync('rsync', ['-a', '--delete', `${source}/`, `${destination}/`], { encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`rsync visual baselines failed: ${rsyncFailure(result)}`)
}

/**
 * Mirror the local baselines into the workspace.
 *
 * @param {{workspace?: string, localRepo: string}} input Paths.
 * @returns {{source: string, destination: string}} Mirror endpoints.
 */
export function prepareVisualBaselines({ workspace = process.cwd(), localRepo }) {
  const source = join(localRepo, 'tests', 'visual', '__screenshots__')
  assertBaselinesDirectory(source, localRepo)
  const destination = resolve(workspace, 'tests', 'visual', '__screenshots__')
  mkdirSync(dirname(destination), { recursive: true })
  runRsync(source, destination)
  return { source, destination }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  try {
    const localRepo = process.env.LOCAL_REPO
    if (localRepo === undefined || localRepo === '') throw new Error('LOCAL_REPO is not set')
    const result = prepareVisualBaselines({ localRepo })
    process.stdout.write(`visual baselines: ${result.source} -> ${result.destination}\n`)
  } catch (error) {
    process.stderr.write(`heavy-visual-baselines: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
