#!/usr/bin/env node
/**
 * `npm run test:visual` / `npm run test:visual:update`.
 *
 * The heavy aggregate's `build` gate already produced `lib/client.js`, so this
 * runner only rebuilds it when it is missing or older than `src/client` (a
 * first local run, or a source edit without a build). It then starts Playwright
 * with the visual config; `--update` rewrites the local baselines, which stay
 * out of git.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../../..')
const CLIENT_BUNDLE = join(ROOT, 'lib', 'client.js')
const BUILD_SCRIPT = join(ROOT, 'scripts', 'build', 'build-client.mjs')
const CLI = join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js')
const CONFIG = join(HERE, '..', 'playwright.config.ts')

/** Run one child process from the repository root and return its exit code. */
function run(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' })
  if (result.error !== undefined) throw new Error(`${command} failed to start: ${result.error.message}`)
  return result.status ?? 1
}

/** The newest modification time under one directory, recursively. */
function newestMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs)
  }
  return newest
}

/** Whether the built bundle is missing or predates the sources that produce it. */
function clientBundleStale() {
  if (!existsSync(CLIENT_BUNDLE)) return true
  const builtAt = statSync(CLIENT_BUNDLE).mtimeMs
  const sourcesAt = Math.max(newestMtime(join(ROOT, 'src', 'client')), statSync(BUILD_SCRIPT).mtimeMs)
  return builtAt < sourcesAt
}

if (clientBundleStale()) {
  const built = run(process.execPath, [BUILD_SCRIPT])
  if (built !== 0) process.exit(built)
}

const update = process.argv.slice(2).includes('--update')
const args = [CLI, 'test', '--config', CONFIG]
if (update) args.push('--update-snapshots')
process.exit(run(process.execPath, args))
