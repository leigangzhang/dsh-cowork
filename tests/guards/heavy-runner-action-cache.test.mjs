import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  actionArchivePath,
  checkActionCache,
  fillActionCache,
  inspectActionArchive,
  parseActionCacheArgs,
  scanSelfHostedActions,
  validateActionArchive,
} from '../../scripts/dev/heavy-runner-action-cache.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const script = resolve(root, 'scripts/dev/heavy-runner-action-cache.mjs')
const CHECKOUT = '3d3c42e5aac5ba805825da76410c181273ba90b1'
const UPLOAD = 'cf430e030ddbb5b0abf93d22962f4752f3646cd9'
const CACHE = '9000827ccba6bdab643e8b6fd33ac0654aef8333'

function tarFixture(dir, archive) {
  const result = spawnSync('tar', ['-czf', archive, '-C', dir, 'action'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
}

async function makeFixtureArchive(dir) {
  const source = join(dir, 'source')
  await mkdir(join(source, 'action'), { recursive: true })
  await writeFile(join(source, 'action', 'action.yml'), 'name: fixture\n')
  const archive = join(dir, 'fixture.tar.gz')
  tarFixture(source, archive)
  return archive
}

test('scanSelfHostedActions reads only actions used by self-hosted jobs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-scan-'))
  try {
    const workflows = join(dir, 'workflows')
    await mkdir(workflows, { recursive: true })
    await writeFile(join(workflows, 'ci.yml'), [
      'name: CI',
      'on: pull_request',
      'jobs:',
      '  hosted:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/cache@0000000000000000000000000000000000000001',
      '  heavy:',
      '    runs-on: [self-hosted, heavy]',
      '    steps:',
      `      - uses: actions/checkout@${CHECKOUT} # v7`,
      '  listed:',
      '    runs-on:',
      '      - self-hosted',
      '      - mutation',
      '    steps:',
      `      - uses: actions/upload-artifact@${UPLOAD}`,
      '',
    ].join('\n'))
    const actions = scanSelfHostedActions({ workflowDir: workflows })
    assert.deepEqual(actions.map((entry) => entry.action), [
      `actions/checkout@${CHECKOUT}`,
      `actions/upload-artifact@${UPLOAD}`,
    ])
    assert.deepEqual(actions[0].usedBy, ['ci.yml#heavy'])
    assert.deepEqual(actions[1].usedBy, ['ci.yml#listed'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scanSelfHostedActions accepts owner/repo/path@sha and caches the repository archive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-subpath-'))
  try {
    const workflows = join(dir, '.github', 'workflows')
    await mkdir(workflows, { recursive: true })
    const subpathSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    await writeFile(join(workflows, 'ci.yml'), [
      'jobs:',
      '  heavy:',
      '    runs-on: [self-hosted, heavy]',
      '    steps:',
      `      - uses: github/codeql-action/upload-sarif@${subpathSha}`,
      '',
    ].join('\n'))
    const actions = scanSelfHostedActions({ workflowDir: workflows, repoRoot: dir })
    assert.deepEqual(actions.map((entry) => entry.action), [`github/codeql-action@${subpathSha}`])
    assert.deepEqual({ owner: actions[0].owner, repo: actions[0].repo, sha: actions[0].sha }, {
      owner: 'github',
      repo: 'codeql-action',
      sha: subpathSha,
    })
    assert.equal(actionArchivePath('/cache', actions[0]), join('/cache', 'github_codeql-action', `${subpathSha}.tar.gz`))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scanSelfHostedActions recursively follows local composite actions and skips docker://', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-composite-'))
  try {
    const workflows = join(dir, '.github', 'workflows')
    const top = join(dir, '.github', 'actions', 'top')
    const nested = join(dir, '.github', 'actions', 'nested')
    await mkdir(workflows, { recursive: true })
    await mkdir(top, { recursive: true })
    await mkdir(nested, { recursive: true })
    const nestedSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    await writeFile(join(top, 'action.yml'), [
      'runs:',
      '  using: composite',
      '  steps:',
      '    - uses: ./.github/actions/nested',
      '    - uses: actions/upload-artifact@' + UPLOAD,
      '    - uses: docker://alpine:3.20',
      '',
    ].join('\n'))
    await writeFile(join(nested, 'action.yaml'), [
      'runs:',
      '  using: composite',
      '  steps:',
      `    - uses: actions/cache/restore@${nestedSha}`,
      '    - uses: ./.github/actions/top',
      '',
    ].join('\n'))
    await writeFile(join(workflows, 'ci.yml'), [
      'jobs:',
      '  heavy:',
      '    runs-on: [self-hosted, heavy]',
      '    steps:',
      '      - uses: ./.github/actions/top',
      '      - uses: docker://alpine:3.20',
      '',
    ].join('\n'))
    const actions = scanSelfHostedActions({ workflowDir: workflows, repoRoot: dir })
    assert.deepEqual(actions.map((entry) => entry.action), [
      `actions/cache@${nestedSha}`,
      `actions/upload-artifact@${UPLOAD}`,
    ])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scanSelfHostedActions skips docker:// references in self-hosted jobs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-docker-'))
  try {
    const workflows = join(dir, '.github', 'workflows')
    await mkdir(workflows, { recursive: true })
    await writeFile(join(workflows, 'ci.yml'), [
      'jobs:',
      '  heavy:',
      '    runs-on: [self-hosted, heavy]',
      '    steps:',
      '      - uses: docker://alpine:3.20',
      '',
    ].join('\n'))
    assert.deepEqual(scanSelfHostedActions({ workflowDir: workflows, repoRoot: dir }), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('scanSelfHostedActions rejects an unpinned action in a self-hosted job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-unpinned-'))
  try {
    const workflows = join(dir, 'workflows')
    await mkdir(workflows, { recursive: true })
    await writeFile(join(workflows, 'ci.yml'), [
      'jobs:',
      '  heavy:',
      '    runs-on: [self-hosted, heavy]',
      '    steps:',
      '      - uses: actions/checkout@main',
      '',
    ].join('\n'))
    assert.throws(() => scanSelfHostedActions({ workflowDir: workflows }), /unsupported action reference/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('validateActionArchive accepts one valid tar.gz and rejects empty, corrupt, or multi-root files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-validate-'))
  try {
    const valid = await makeFixtureArchive(dir)
    assert.equal(validateActionArchive(valid), null)

    const empty = join(dir, 'empty.tar.gz')
    await writeFile(empty, '')
    assert.match(validateActionArchive(empty), /empty/)

    const corrupt = join(dir, 'corrupt.tar.gz')
    await writeFile(corrupt, 'not an archive')
    assert.match(validateActionArchive(corrupt), /tar -tzf failed/)

    const source = join(dir, 'two-roots')
    await mkdir(join(source, 'one'), { recursive: true })
    await mkdir(join(source, 'two'), { recursive: true })
    await writeFile(join(source, 'one', 'a.txt'), '1\n')
    await writeFile(join(source, 'two', 'b.txt'), '2\n')
    const roots = join(dir, 'two-roots.tar.gz')
    const result = spawnSync('tar', ['-czf', roots, '-C', source, 'one', 'two'], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(validateActionArchive(roots), /one root directory/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('fillActionCache downloads and validates missing archives, then reuses them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-fill-'))
  try {
    const fixture = await makeFixtureArchive(dir)
    const bytes = await import('node:fs/promises').then((fs) => fs.readFile(fixture))
    const cacheDir = join(dir, 'cache')
    const actions = [{ owner: 'actions', repo: 'checkout', sha: CHECKOUT, action: `actions/checkout@${CHECKOUT}` }]
    const requests = []
    const fetchImpl = async (url) => {
      requests.push(url)
      return { ok: true, status: 200, arrayBuffer: async () => bytes }
    }
    const logs = []
    const first = await fillActionCache(actions, {
      cacheDir,
      fetchImpl,
      tarCommand: 'tar',
      retryDelayMs: [0],
      log: (line) => logs.push(line),
      error: (line) => logs.push(line),
      sleep: async () => {},
    })
    assert.deepEqual({ present: first.present, downloaded: first.downloaded, failed: first.failed }, { present: 0, downloaded: 1, failed: 0 })
    assert.deepEqual(requests, [`https://codeload.github.com/actions/checkout/tar.gz/${CHECKOUT}`])
    assert.equal(actionArchivePath(cacheDir, actions[0]), join(cacheDir, 'actions_checkout', `${CHECKOUT}.tar.gz`))
    assert.equal(validateActionArchive(actionArchivePath(cacheDir, actions[0])), null)
    assert.match(logs.join('\n'), /downloaded actions\/checkout/)

    const second = await fillActionCache(actions, {
      cacheDir,
      fetchImpl: async () => { throw new Error('must not fetch a present archive') },
      log: () => {},
      error: () => {},
    })
    assert.deepEqual({ present: second.present, downloaded: second.downloaded, failed: second.failed }, { present: 1, downloaded: 0, failed: 0 })
    assert.equal(requests.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('fillActionCache retries a transient download failure and cleans up a final failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-retry-'))
  try {
    const fixture = await makeFixtureArchive(dir)
    const bytes = await import('node:fs/promises').then((fs) => fs.readFile(fixture))
    const cacheDir = join(dir, 'cache')
    const actions = [{ owner: 'actions', repo: 'upload-artifact', sha: UPLOAD, action: `actions/upload-artifact@${UPLOAD}` }]
    let calls = 0
    const recovered = await fillActionCache(actions, {
      cacheDir,
      retries: 2,
      retryDelayMs: [0, 0],
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) throw new Error('transient')
        return { ok: true, status: 200, arrayBuffer: async () => bytes }
      },
      log: () => {},
      error: () => {},
      sleep: async () => {},
    })
    assert.equal(calls, 2)
    assert.equal(recovered.downloaded, 1)

    const badCache = join(dir, 'bad-cache')
    const failed = await fillActionCache(actions, {
      cacheDir: badCache,
      retries: 1,
      retryDelayMs: [0],
      fetchImpl: async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }),
      log: () => {},
      error: () => {},
      sleep: async () => {},
    })
    assert.equal(failed.failed, 1)
    const targetDir = join(badCache, 'actions_upload-artifact')
    assert.equal(existsSync(actionArchivePath(badCache, actions[0])), false)
    if (existsSync(targetDir)) {
      assert.equal(readdirSync(targetDir).some((name) => name.includes('.tmp-')), false)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('checkActionCache and the CLI --check mode report missing and invalid archives with non-zero exit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-action-cache-check-'))
  try {
    const cacheDir = join(dir, 'cache')
    const actions = scanSelfHostedActions()
    const before = checkActionCache(actions, { cacheDir })
    assert.equal(before.missing, actions.length)
    assert.equal(before.present, 0)

    const env = { ...process.env, ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE: '' }
    const red = spawnSync(process.execPath, [script, '--cache-dir', cacheDir, '--check'], { cwd: root, env, encoding: 'utf8' })
    assert.equal(red.status, 1)
    assert.match(red.stdout, /missing actions\/upload-artifact@/u)
    assert.match(red.stdout, /action archive cache: 0 present, [1-9][0-9]* missing, 0 invalid/u)

    const fixture = await makeFixtureArchive(dir)
    for (const action of actions) {
      const path = actionArchivePath(cacheDir, action)
      await mkdir(dirname(path), { recursive: true })
      await copyFile(fixture, path)
    }
    const present = spawnSync(process.execPath, [script, '--cache-dir', cacheDir, '--check'], { cwd: root, env, encoding: 'utf8' })
    assert.equal(present.status, 0, present.stderr)
    assert.match(present.stdout, new RegExp(`action archive cache: ${String(actions.length)} present, 0 missing, 0 invalid`, 'u'))

    await writeFile(actionArchivePath(cacheDir, actions[0]), 'corrupt')
    assert.equal(inspectActionArchive(cacheDir, actions[0]).state, 'invalid')
    const invalid = spawnSync(process.execPath, [script, '--cache-dir', cacheDir, '--check'], { cwd: root, env, encoding: 'utf8' })
    assert.equal(invalid.status, 1)
    assert.match(invalid.stdout, /invalid actions\//u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseActionCacheArgs uses the environment cache by default and validates flags', () => {
  assert.deepEqual(parseActionCacheArgs([], { ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE: '/tmp/cache' }), {
    cacheDir: '/tmp/cache',
    check: false,
    help: false,
  })
  assert.deepEqual(parseActionCacheArgs(['--cache-dir=/tmp/other', '--check'], {}), {
    cacheDir: '/tmp/other',
    check: true,
    help: false,
  })
  assert.throws(() => parseActionCacheArgs(['--cache-dir'], {}), /needs a directory/)
  assert.throws(() => parseActionCacheArgs(['--unknown'], {}), /unknown argument/i)
  assert.deepEqual(parseActionCacheArgs(['--help'], {}), { cacheDir: null, check: false, help: true })
})
