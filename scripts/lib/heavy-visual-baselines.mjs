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
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

function assertBaselinesDirectory(source, localRepo) {
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    throw new Error(`visual baselines are missing; run npm run dev:visual-update in ${localRepo}`)
  }
}

/** Recursively list files; symlinks are followed as files when readable. */
function listFiles(directory, prefix = '') {
  const files = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...listFiles(path, name))
    else files.push({ name, path })
  }
  return files
}

/**
 * Hash every baseline file name with its content hash and summarize the set.
 *
 * Entries are sorted by `name` then content hash, and the total hash covers
 * those sorted pairs so two machines can compare copies deterministically.
 *
 * @param {string} directory Baseline directory.
 * @returns {{count: number, hash: string}} File count and total SHA-256.
 */
export function summarizeVisualBaselines(directory) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error(`visual baselines are missing at ${directory}`)
  }
  const entries = listFiles(directory)
    .map((file) => {
      const name = relative(directory, file.path).split(sep).join('/')
      const hash = createHash('sha256').update(readFileSync(file.path)).digest('hex')
      return { name, hash, key: `${name}\u0000${hash}` }
    })
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
  const lines = entries.map((entry) => `${entry.name}\t${entry.hash}`).join('\n')
  const hash = createHash('sha256').update(lines).digest('hex')
  return { count: entries.length, hash }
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
