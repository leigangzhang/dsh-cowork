import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import '../../support/ts-hook.mjs'
import {
  CHECKOUT_ERROR,
  CHECKOUT_ROOT_RELATIVE,
  STDERR_DETAIL_LIMIT,
  createCheckout,
  inspectCheckout,
  mergeCheckout,
  nodeGitRunner,
  resolveIsolationTarget,
  workItemIsolationTarget,
} from '../../../src/domains/isolation/checkout.ts'

/**
 * Degradation and boundary behavior of the checkout guard: git failures that
 * carry misleading stdout must not be read as success, the stderr bound is
 * inclusive, an unusable selector is a value not a crash, and the runner maps
 * real exit codes and streams. Happy paths live in `checkout.test.mjs`.
 */

function makeRepo(t) {
  const repo = mkdtempSync(join(tmpdir(), 'cowork-checkout-boundary-'))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  return realpathSync(repo)
}

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' })
const failed = (stdout = '', stderr = 'boom', code = 1) => ({ code, stdout, stderr })

function fakeGit(...responses) {
  const calls = []
  let next = 0
  const runGit = async (args, cwd) => {
    calls.push({ args: [...args], cwd })
    if (next >= responses.length) throw new Error(`unexpected git call: git ${args.join(' ')}`)
    const response = responses[next++]
    return { code: 0, stdout: '', stderr: '', ...(typeof response === 'function' ? response({ args, cwd }) : response) }
  }
  return { calls, runGit }
}

test('a failed branch, head or rev-list probe reads as unknown, not its stdout', async (t) => {
  const repo = makeRepo(t)
  mkdirSync(join(repo, '.dsh-cowork', 'threads', 't1'), { recursive: true })
  const git = fakeGit(
    ok(''),
    failed('fake-branch', 'fatal: branch'),
    failed('fake-head', 'fatal: head'),
    failed('7', 'fatal: count'),
  )
  const status = await inspectCheckout(
    { runGit: git.runGit },
    { repoPath: repo, threadId: 't1', baseCommit: 'base123' },
  )
  assert.deepEqual(status, {
    exists: true,
    dirty: false,
    branch: null,
    head: null,
    commitsAhead: null,
  })
})

test('an unparseable rev-list count reads as unknown', async (t) => {
  const repo = makeRepo(t)
  mkdirSync(join(repo, '.dsh-cowork', 'threads', 't2'), { recursive: true })
  const git = fakeGit(ok(''), ok('cowork/t2\n'), ok('deadbeef\n'), ok('not-a-number\n'))
  const status = await inspectCheckout(
    { runGit: git.runGit },
    { repoPath: repo, threadId: 't2', baseCommit: 'base123' },
  )
  assert.equal(status.commitsAhead, null)
})

test('an unusable selector is a path-guard failure with no target details', async (t) => {
  const repo = makeRepo(t)
  const git = fakeGit()
  const result = await mergeCheckout({ runGit: git.runGit }, { repoPath: repo })
  assert.equal(result.ok, false)
  assert.equal(result.code, CHECKOUT_ERROR.pathGuard)
  assert.deepEqual(result.details, {})
  assert.deepEqual(git.calls, [])
})

test('a prefix-sharing sibling directory is not inside the isolation root', (t) => {
  const repo = makeRepo(t)
  const target = { ...workItemIsolationTarget('wi-1'), rootRelative: '../sibling/.dsh-cowork/workitems' }
  const resolved = resolveIsolationTarget(repo, target)
  assert.equal(resolved.ok, false)
  assert.match(resolved.message, /escapes the repository root/)
})

test('the clone-failure stderr bound is inclusive', async (t) => {
  const repo = makeRepo(t)
  const exact = createCheckout(
    { runGit: fakeGit(ok('abc123\n'), failed('', 'e'.repeat(STDERR_DETAIL_LIMIT))).runGit },
    { repoPath: repo, threadId: 't3' },
  )
  const exactResult = await exact
  assert.equal(exactResult.ok, false)
  assert.equal(exactResult.details.stderrTruncated, false)
  assert.equal(exactResult.details.stderr.length, STDERR_DETAIL_LIMIT)

  const repo2 = makeRepo(t)
  const over = await createCheckout(
    { runGit: fakeGit(ok('abc123\n'), failed('', 'e'.repeat(STDERR_DETAIL_LIMIT + 1))).runGit },
    { repoPath: repo2, threadId: 't4' },
  )
  assert.equal(over.ok, false)
  assert.equal(over.details.stderrTruncated, true)
})

test('an empty git stderr is described by its exit code', async (t) => {
  const repo = makeRepo(t)
  const result = await createCheckout(
    { runGit: fakeGit(ok('abc123\n'), failed('', '', 7)).runGit },
    { repoPath: repo, threadId: 't5' },
  )
  assert.equal(result.ok, false)
  assert.equal(result.message, 'git clone --local failed: git exited with code 7')
})

test('a successful cleanup leaves no cleanupError key', async (t) => {
  const repo = makeRepo(t)
  const result = await createCheckout(
    { runGit: fakeGit(ok('abc123\n'), failed('', 'clone refused')).runGit },
    { repoPath: repo, threadId: 't6' },
  )
  assert.equal(result.ok, false)
  assert.equal('cleanupError' in result.details, false)
})

test('an empty custom merge message falls back to the default', async (t) => {
  const repo = makeRepo(t)
  mkdirSync(join(repo, '.dsh-cowork', 'threads', 't7'), { recursive: true })
  const git = fakeGit(ok(''), failed('', 'no branch', 1), ok(''), ok(''), ok('merge123\n'))
  const result = await mergeCheckout({ runGit: git.runGit }, { repoPath: repo, threadId: 't7', message: '' })
  assert.equal(result.ok, true)
  assert.deepEqual(git.calls[3].args, ['merge', '--no-ff', 'cowork/t7', '-m', 'cowork: merge t7'])
})

test('a failed merge head probe still reports a merge without a commit id', async (t) => {
  const repo = makeRepo(t)
  mkdirSync(join(repo, '.dsh-cowork', 'threads', 't8'), { recursive: true })
  const git = fakeGit(ok(''), failed('', 'no branch', 1), ok(''), ok(''), failed('fake-merge', 'fatal'))
  const result = await mergeCheckout({ runGit: git.runGit }, { repoPath: repo, threadId: 't8' })
  assert.equal(result.ok, true)
  assert.equal(result.commit, null)
})

test('a failed unmerged-file probe is not read as a conflict list', async (t) => {
  const repo = makeRepo(t)
  mkdirSync(join(repo, '.dsh-cowork', 'threads', 't9'), { recursive: true })
  const git = fakeGit(
    ok(''),
    failed('', 'no branch', 1),
    ok(''),
    failed('', 'merge refused', 1),
    failed('src/a.ts\n', 'fatal: diff'),
    failed('', 'no merge head', 1),
  )
  const result = await mergeCheckout({ runGit: git.runGit }, { repoPath: repo, threadId: 't9' })
  assert.equal(result.ok, false)
  assert.equal(result.code, CHECKOUT_ERROR.mergeFailed)
  assert.equal(result.details.conflictFiles, undefined)
})

test('nodeGitRunner keeps the real exit code and both streams of a failing git', async (t) => {
  const repo = makeRepo(t)
  const result = await nodeGitRunner(['-c', 'alias.fail=!printf out; printf err >&2; exit 3', 'fail'], repo)
  assert.equal(result.code, 3)
  assert.equal(result.stdout, 'out')
  assert.equal(result.stderr, 'err')
})

test('nodeGitRunner reports a successful command with both streams', async (t) => {
  const repo = makeRepo(t)
  const result = await nodeGitRunner(['--version'], repo)
  assert.equal(result.code, 0)
  assert.match(result.stdout, /^git version/)
  assert.equal(result.stderr, '')
})

test('createCheckout reports the raw directory-failure message, without an Error prefix', async (t) => {
const repo = makeRepo(t)
const root = join(repo, CHECKOUT_ROOT_RELATIVE)
mkdirSync(dirname(root), { recursive: true })
// A file where the checkout root belongs: mkdir rejects it with EEXIST.
writeFileSync(root, 'not a directory')
const git = fakeGit(ok('abc123\n'))

const result = await createCheckout({ runGit: git.runGit }, { repoPath: repo, threadId: 't40' })

assert.equal(result.ok, false)
assert.equal(result.code, CHECKOUT_ERROR.createFailed)
assert.match(result.message, /cannot create checkout directory/)
assert.match(result.message, /EEXIST|ENOTDIR/)
assert.doesNotMatch(result.message, /: Error:/)
assert.match(result.details.reason, /EEXIST|ENOTDIR/)
assert.doesNotMatch(result.details.reason, /^Error: /)
})

test('a cleanup that cannot remove the checkout reports the raw filesystem message', async (t) => {
const repo = makeRepo(t)
const root = join(repo, CHECKOUT_ROOT_RELATIVE)
const target = join(root, 't41')
const git = fakeGit(ok('abc123\n'), () => {
  // The clone lands, then the root turns read-only so the cleanup rm fails.
  mkdirSync(target, { recursive: true })
  chmodSync(root, 0o555)
  return failed('', 'fatal: clone failed')
})

try {
  const result = await createCheckout({ runGit: git.runGit }, { repoPath: repo, threadId: 't41' })

  assert.equal(result.ok, false)
  assert.equal(result.code, CHECKOUT_ERROR.createFailed)
  assert.equal(typeof result.details.cleanupError, 'string')
  assert.match(result.details.cleanupError, /EACCES|EPERM|permission denied/i)
  assert.doesNotMatch(result.details.cleanupError, /^Error: /)
} finally {
  chmodSync(root, 0o755)
}
})
