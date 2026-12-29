import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HEAVY_NPM_CACHE_NAME,
  MUTATION_NPM_CACHE_NAME,
  NPM_CACHE_LIMIT_KB,
  configureGitDefaults,
  configureNpmCache,
} from '../../scripts/ci/nightly-common.mjs'
import {
  checkedRun,
  copyStagedWorktree,
  runRaw,
  verifyNodeVersion,
} from '../../scripts/lib/nightly-support.mjs'

function tempDir(prefix = 'cowork-nightly-common-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function stubSpawn(handler) {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    return handler(command, args, options)
  }
  return { calls, spawn }
}

test('verifyNodeVersion accepts the pinned version and rejects a mismatch', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, '.node-version'), `${process.version.slice(1)}\n`)
    assert.doesNotThrow(() => verifyNodeVersion({ cwd: dir, version: process.version }))
    assert.throws(
      () => verifyNodeVersion({ cwd: dir, version: 'v0.0.0' }),
      /runner Node v0\.0\.0 does not match \.node-version/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('configureNpmCache writes GITHUB_ENV, trims only over the ceiling, and fails without GITHUB_ENV', () => {
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const githubEnv = join(dir, 'github-env')
    mkdirSync(home)
    writeFileSync(githubEnv, '')
    const cacheDir = join(home, '.cache', 'dsh-cowork', 'npm')
    const env = { HOME: home, GITHUB_ENV: githubEnv }

    const large = stubSpawn((command) => command === 'du'
      ? { status: 0, stdout: `${String(NPM_CACHE_LIMIT_KB + 1)} ${cacheDir}\n`, stderr: '' }
      : { status: 0, stdout: '', stderr: '' })
    assert.equal(configureNpmCache({ env, home, spawn: large.spawn }), cacheDir)
    assert.equal(existsSync(cacheDir), true)
    assert.match(readFileSync(githubEnv, 'utf8'), new RegExp(`^npm_config_cache=${cacheDir.replaceAll('/', '\\/')}$`, 'm'))
    assert.deepEqual(large.calls.map((call) => call.command), ['du', 'npm'])
    assert.match(large.calls[1].args.join(' '), /cache clean --force --cache/u)

    const small = stubSpawn((command) => command === 'du'
      ? { status: 0, stdout: `10 ${cacheDir}\n`, stderr: '' }
      : { status: 0, stdout: '', stderr: '' })
    configureNpmCache({ env, home, spawn: small.spawn })
    assert.deepEqual(small.calls.map((call) => call.command), ['du'], 'a cache under the ceiling is kept')
    assert.throws(
      () => configureNpmCache({ env: { HOME: home }, home, spawn: small.spawn }),
      /GITHUB_ENV is not set/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mutation npm cache is isolated from the heavy cache and trims only its own directory', () => {
  assert.notEqual(HEAVY_NPM_CACHE_NAME, MUTATION_NPM_CACHE_NAME)
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const githubEnv = join(dir, 'github-env')
    mkdirSync(home)
    writeFileSync(githubEnv, '')
    const heavyCache = join(home, '.cache', 'dsh-cowork', HEAVY_NPM_CACHE_NAME)
    const mutationCache = join(home, '.cache', 'dsh-cowork', MUTATION_NPM_CACHE_NAME)
    mkdirSync(heavyCache, { recursive: true })
    const env = { HOME: home, GITHUB_ENV: githubEnv }
    const spawn = stubSpawn((command) => command === 'du'
      ? { status: 0, stdout: `${String(NPM_CACHE_LIMIT_KB + 1)} ${mutationCache}\n`, stderr: '' }
      : { status: 0, stdout: '', stderr: '' })
    assert.equal(configureNpmCache({ env, home, spawn: spawn.spawn, cacheName: MUTATION_NPM_CACHE_NAME }), mutationCache)
    assert.equal(existsSync(mutationCache), true)
    assert.match(readFileSync(githubEnv, 'utf8'), new RegExp(`^npm_config_cache=${mutationCache.replaceAll('/', '\\/')}$`, 'm'))
    assert.deepEqual(spawn.calls.map((call) => call.command), ['du', 'npm'])
    assert.deepEqual(spawn.calls[0].args, ['-sk', mutationCache], 'only the mutation cache is measured')
    assert.equal(spawn.calls[1].args.includes(heavyCache), false, 'the heavy cache is never cleaned by the mutation job')
    assert.equal(existsSync(heavyCache), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('configureGitDefaults pins main and surfaces a failed git command', () => {
  const ok = stubSpawn(() => ({ status: 0, stdout: '', stderr: '' }))
  configureGitDefaults({ env: {}, spawn: ok.spawn })
  assert.deepEqual(ok.calls[0].args, ['config', '--global', 'init.defaultBranch', 'main'])
  const failed = stubSpawn(() => ({ status: 3, stdout: '', stderr: 'fatal: permission denied\n' }))
  assert.throws(
    () => configureGitDefaults({ env: {}, spawn: failed.spawn }),
    /git config failed: fatal: permission denied/,
  )
})

test('copyStagedWorktree copies the stage, verifies HEAD, and rejects a missing stage or shifted HEAD', () => {
  const dir = tempDir()
  try {
    const stage = join(dir, 'stage')
    const workspace = join(dir, 'workspace')
    mkdirSync(join(stage, '.git'), { recursive: true })
    mkdirSync(workspace)
    const sha = 'a'.repeat(40)
    const ok = stubSpawn((command) => ({
      status: 0,
      stdout: command === 'git' ? `${sha}\n` : '',
      stderr: '',
    }))
    copyStagedWorktree({ workspace, stage, sha, missingMessage: 'stage missing', env: {}, spawn: ok.spawn })
    assert.deepEqual(ok.calls.map((call) => call.command), ['rsync', 'git'])
    assert.match(ok.calls[0].args.join(' '), /--delete --exclude node_modules --exclude \.dsh-cowork/u)

    assert.throws(
      () => copyStagedWorktree({ workspace, stage: join(dir, 'absent'), sha, missingMessage: 'stage missing', spawn: ok.spawn }),
      /stage missing/,
    )
    const shifted = stubSpawn((command) => ({
      status: 0,
      stdout: command === 'git' ? `${'b'.repeat(40)}\n` : '',
      stderr: '',
    }))
    assert.throws(
      () => copyStagedWorktree({ workspace, stage, sha, missingMessage: 'stage missing', mismatchMessage: 'wrong head', spawn: shifted.spawn }),
      /wrong head/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkedRun and runRaw propagate child errors and status', () => {
  const failed = stubSpawn(() => ({ status: 2, stdout: '', stderr: 'line one\nlast line\n' }))
  assert.throws(() => checkedRun('git', ['fetch'], { spawn: failed.spawn }), /git fetch failed: last line/)
  const erroring = stubSpawn(() => ({ error: new Error('spawn git ENOENT') }))
  assert.throws(() => checkedRun('git', ['fetch'], { spawn: erroring.spawn }), /spawn git ENOENT/)
  const raw = runRaw('git', ['status'], { spawn: failed.spawn })
  assert.equal(raw.status, 2)
  assert.throws(() => runRaw('git', ['status'], { spawn: erroring.spawn }), /spawn git ENOENT/)
})
