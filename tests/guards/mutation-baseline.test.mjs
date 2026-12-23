import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as baseline from '../../scripts/ci/publish-mutation-baseline.mjs'
import * as cache from '../../scripts/evidence/mutation/cache.mjs'

/**
 * Guards for the orphan-branch publisher.
 *
 * The branch is the cache's durable copy: it must only accept a merged cold
 * ledger, a publish must be a fast-forward, an existing verdict must never be
 * replaced, and a manifest that falls out of the retention window must release
 * its envHash. Every case below runs against a real bare repository in a
 * temporary directory, so the git behavior is the one the nightly uses.
 */

/** Git in one directory, returning stdout. */
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' })
}

/** A bare repository usable as a `file://` remote. */
function makeRemote(root) {
  const path = join(root, 'remote.git')
  mkdirSync(path)
  git(path, 'init', '--bare', '--initial-branch=main', '--quiet')
  return `file://${path}`
}

/** One cacheable verdict, written through the real cache writer. */
function writeCache(cacheDir, row) {
  const key = cache.mutantResultKey({ envHash: row.envHash, operator: row.operator, fingerprint: row.fingerprint, ordinal: row.ordinal })
  assert.equal(cache.writeMutantResult({ cacheDir, envHash: row.envHash, key, entry: row }), true)
  return key
}

/** One mutant row shaped like the engine's merged ledger. */
function row({ envHash = 'env-a', index = 0, status = 'killed' } = {}) {
  return { file: `src/file${String(index)}.ts`, line: 1, operator: 'equality', fingerprint: `fp-${String(index)}`, ordinal: 0, status, source: 'run', envHash }
}

/** A merged, complete, cold full-run ledger. */
function mergedLedger(mutants) {
  return {
    formatVersion: 2,
    runId: '2026-12-12T10-05-00Z-merged',
    mode: 'files',
    complete: true,
    shard: { index: null, total: 6, plan: [] },
    summary: { mutants: mutants.length, killed: mutants.length, survived: 0, equivalent: 0, timeout: 0, invalid: 0 },
    perFile: {},
    mutants,
  }
}

/** Read one file from the remote branch without a checkout. */
function branchFile(remotePath, name) {
  return git(remotePath, 'show', `baseline/mutation:${name}`)
}

/** Path-only remote derived from the `file://` URL. */
function remotePath(remote) {
  return remote.slice('file://'.length)
}

test('the first publish creates the orphan branch with the cache, ledger, and manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-baseline-first-'))
  try {
    const remote = makeRemote(root)
    const cacheDir = join(root, 'cache')
    const rowA = row({ envHash: 'env-a', index: 0 })
    writeCache(cacheDir, rowA)
    const ledgerPath = join(root, 'ledger.json')
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([rowA])))
    const lines = []
    const result = baseline.publishBaseline(
      { ...baseline.parsePublishArgs(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', 'a'.repeat(40), '--remote', remote, '--run-id', 'run-1', '--now', '2026-12-12T11:00:00Z'], {}) },
      { log: (line) => lines.push(line) },
    )
    assert.equal(result.pushed, true)
    assert.equal(result.copied, 1)
    assert.equal(result.pruned, 0)
    assert.deepEqual(JSON.parse(branchFile(remotePath(remote), 'ledger/latest.json')).mutants.map((entry) => entry.envHash), ['env-a'])
    assert.equal(branchFile(remotePath(remote), 'results/env-a/' + cache.mutantResultKey({ envHash: 'env-a', operator: 'equality', fingerprint: 'fp-0', ordinal: 0 }) + '.json').length > 0, true)
    const manifest = JSON.parse(branchFile(remotePath(remote), 'manifest.json'))
    assert.equal(manifest.formatVersion, baseline.MANIFEST_FORMAT)
    assert.equal(manifest.sha, 'a'.repeat(40))
    assert.equal(manifest.runId, 'run-1')
    assert.deepEqual(manifest.envHashes, ['env-a'])
    assert.equal(manifest.date, '2026-12-12')
    assert.ok(lines.some((line) => line.startsWith('baseline: pushed')))
    assert.ok(existsSync(join(remotePath(remote), 'refs', 'heads', 'baseline', 'mutation')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a second publish fast-forwards and a repeated publish reports no change', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-baseline-second-'))
  try {
    const remote = makeRemote(root)
    const cacheDir = join(root, 'cache')
    const rowA = row({ envHash: 'env-a', index: 0 })
    writeCache(cacheDir, rowA)
    const ledgerPath = join(root, 'ledger.json')
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([rowA])))
    const workDir = join(root, 'work')
    const args = ['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', 'b'.repeat(40), '--remote', remote, '--now', '2026-12-12T11:00:00Z', '--work-dir', workDir]
    baseline.publishBaseline(baseline.parsePublishArgs(args, {}), { log: () => {} })
    const second = baseline.publishBaseline(baseline.parsePublishArgs(args, {}), { log: () => {} })
    assert.equal(second.pushed, false, 'identical content must not create a commit')
    const rowB = row({ envHash: 'env-a', index: 1 })
    writeCache(cacheDir, rowB)
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([rowA, rowB])))
    const third = baseline.publishBaseline(
      baseline.parsePublishArgs(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', 'c'.repeat(40), '--remote', remote, '--now', '2026-12-13T11:00:00Z', '--work-dir', workDir], {}),
      { log: () => {} },
    )
    assert.equal(third.pushed, true)
    assert.equal(git(remotePath(remote), 'rev-list', '--count', 'baseline/mutation').trim(), '2')
    assert.equal(JSON.parse(branchFile(remotePath(remote), 'manifest.json')).date, '2026-12-13')
    assert.equal(JSON.parse(branchFile(remotePath(remote), 'manifest/2026-12-12.json')).date, '2026-12-12')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a publish never replaces a verdict the branch already carries', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-baseline-union-'))
  try {
    const remote = makeRemote(root)
    const cacheDir = join(root, 'cache')
    const rowA = row({ envHash: 'env-a', index: 0 })
    const key = writeCache(cacheDir, rowA)
    const ledgerPath = join(root, 'ledger.json')
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([rowA])))
    const workDir = join(root, 'work')
    const args = ['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', 'd'.repeat(40), '--remote', remote, '--now', '2026-12-12T11:00:00Z', '--work-dir', workDir]
    baseline.publishBaseline(baseline.parsePublishArgs(args, {}), { log: () => {} })
    const original = branchFile(remotePath(remote), `results/env-a/${key}.json`)
    // A drifted local verdict must not overwrite the published one; the nightly
    // files a drift issue instead of rewriting history.
    const drifted = { ...rowA, status: 'survived' }
    writeCache(cacheDir, drifted)
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([drifted])))
    baseline.publishBaseline(
      baseline.parsePublishArgs(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', 'e'.repeat(40), '--remote', remote, '--now', '2026-12-13T11:00:00Z'], {}),
      { log: () => {} },
    )
    assert.equal(branchFile(remotePath(remote), `results/env-a/${key}.json`), original)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the publisher refuses a partial, changed-line, or shard ledger', () => {
  const partial = mergedLedger([row()])
  partial.complete = false
  assert.ok(baseline.ledgerPublishProblems(partial).some((problem) => problem.includes('partial')))
  const changed = { ...mergedLedger([row()]), mode: 'base' }
  assert.ok(baseline.ledgerPublishProblems(changed).some((problem) => problem.includes('changed-line')))
  const shard = { ...mergedLedger([row()]), shard: { index: 0, total: 6 } }
  assert.ok(baseline.ledgerPublishProblems(shard).some((problem) => problem.includes('merged first')))
  assert.ok(baseline.ledgerPublishProblems({ ...mergedLedger([row()]), mutants: [] }).some((problem) => problem.includes('no mutant rows')))
  const root = mkdtempSync(join(tmpdir(), 'mutation-baseline-refuse-'))
  try {
    const remote = makeRemote(root)
    const ledgerPath = join(root, 'partial.json')
    writeFileSync(ledgerPath, JSON.stringify(partial))
    const cacheDir = join(root, 'cache')
    assert.throws(
      () => baseline.publishBaseline(baseline.parsePublishArgs(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', 'f'.repeat(40), '--remote', remote], {}), { log: () => {} }),
      /partial/u,
    )
    const errors = []
    assert.equal(baseline.main(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', 'f'.repeat(40), '--remote', remote], { log: () => {}, error: (line) => errors.push(line) }), 1)
    assert.ok(errors[0].startsWith('FAIL publish-mutation-baseline:'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('retention releases an envHash no manifest in the window names', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-baseline-gc-'))
  try {
    const remote = makeRemote(root)
    const cacheDir = join(root, 'cache')
    const oldRow = row({ envHash: 'env-old', index: 0 })
    const newRow = row({ envHash: 'env-new', index: 1 })
    writeCache(cacheDir, oldRow)
    writeCache(cacheDir, newRow)
    const ledgerPath = join(root, 'ledger.json')
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([oldRow])))
    const workDir = join(root, 'work')
    baseline.publishBaseline(
      baseline.parsePublishArgs(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', '1'.repeat(40), '--remote', remote, '--now', '2026-01-01T11:00:00Z', '--work-dir', workDir], {}),
      { log: () => {} },
    )
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([newRow])))
    const result = baseline.publishBaseline(
      baseline.parsePublishArgs(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', '2'.repeat(40), '--remote', remote, '--now', '2026-01-20T11:00:00Z'], {}),
      { log: () => {} },
    )
    assert.equal(result.pruned, 1, 'the envHash only the 19-day-old manifest named is pruned')
    const listing = git(remotePath(remote), 'ls-tree', '-r', '--name-only', 'baseline/mutation')
    assert.ok(listing.includes('results/env-new/'), 'the published envHash stays')
    assert.ok(!listing.includes('results/env-old/'), 'the expired envHash tree is gone')
    assert.ok(listing.includes('manifest/2026-01-20.json'))
    assert.ok(!listing.includes('manifest/2026-01-01.json'), 'expired manifests are pruned with the tree')
    assert.equal(JSON.parse(branchFile(remotePath(remote), 'ledger/latest.json')).mutants[0].envHash, 'env-new')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the publisher CLI validates its flags and prints usage', () => {
  assert.throws(() => baseline.parsePublishArgs([], {}), /--ledger is required/u)
  assert.throws(() => baseline.parsePublishArgs(['--ledger', 'x', '--sha', 'zzz'], {}), /--sha needs/u)
  assert.throws(
    () => baseline.parsePublishArgs(['--ledger', 'x', '--sha', 'a'.repeat(40), '--branch=-force'], {}),
    /--branch is not a plain ref name/u,
  )
  assert.throws(
    () => baseline.parsePublishArgs(['--ledger', 'x', '--sha', 'a'.repeat(40), '--branch', 'bad branch'], {}),
    /--branch is not a plain ref name/u,
  )
  const parsed = baseline.parsePublishArgs(['--ledger', 'x', '--sha', 'a'.repeat(40)], { GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: 'run-9' })
  assert.equal(parsed.remote, 'https://github.com/owner/repo.git')
  assert.equal(parsed.branch, 'baseline/mutation')
  assert.equal(parsed.runId, 'run-9')
  assert.throws(() => baseline.parsePublishArgs(['--ledger', 'x', '--sha', 'a'.repeat(40)], {}), /--remote is required/u)
  const lines = []
  assert.equal(baseline.main(['--help'], { log: (line) => lines.push(line) }), 0)
  assert.ok(lines[0].startsWith('usage: node scripts/ci/publish-mutation-baseline.mjs'))
})

test('the publisher isolates the operator global git config, so a personal hook cannot block the data branch', () => {
  const root = mkdtempSync(join(tmpdir(), 'mutation-baseline-hook-'))
  try {
    const remote = makeRemote(root)
    const cacheDir = join(root, 'cache')
    const rowA = row({ envHash: 'env-hook', index: 0 })
    writeCache(cacheDir, rowA)
    const ledgerPath = join(root, 'ledger.json')
    writeFileSync(ledgerPath, JSON.stringify(mergedLedger([rowA])))
    // Simulate a person's global config whose pre-commit scanner always fails,
    // the way a generic secret rule flags the cache's hash-valued `key` fields.
    const hooks = join(root, 'hooks')
    mkdirSync(hooks)
    writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 })
    const globalConfig = join(root, 'gitconfig')
    writeFileSync(globalConfig, `[core]\n\thooksPath = ${hooks}\n`)
    const result = baseline.publishBaseline(
      baseline.parsePublishArgs(['--ledger', ledgerPath, '--cache-dir', cacheDir, '--sha', '9'.repeat(40), '--remote', remote], {}),
      { log: () => {}, environment: { ...process.env, GIT_CONFIG_GLOBAL: globalConfig } },
    )
    assert.equal(result.pushed, true)
    assert.ok(branchFile(remotePath(remote), 'ledger/latest.json').includes('env-hook'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('gitAuthArgs only decorates an http remote with a token', () => {
  assert.deepEqual(baseline.gitAuthArgs('https://github.com/o/r.git', {}), [])
  const args = baseline.gitAuthArgs('https://github.com/o/r.git', { GITHUB_TOKEN: 'tok' })
  assert.equal(args[0], '-c')
  assert.match(args[1], /^http\.extraheader=AUTHORIZATION: basic /u)
  assert.deepEqual(baseline.gitAuthArgs('/tmp/remote.git', { GITHUB_TOKEN: 'tok' }), [])
})

test('the publisher refuses a ledger whose rows came from the cache', () => {
  const warm = mergedLedger([row({ envHash: 'env-a', index: 0 }), { ...row({ index: 1 }), source: 'cache' }])
  const problems = baseline.ledgerPublishProblems(warm)
  assert.ok(problems.some((problem) => problem.includes('came from the cache')), 'a warm row is not a cold full-run record')
  const cold = mergedLedger([row({ envHash: 'env-a', index: 0 })])
  assert.deepEqual(baseline.ledgerPublishProblems(cold), [])
})
