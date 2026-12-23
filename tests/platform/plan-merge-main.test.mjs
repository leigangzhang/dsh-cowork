import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import '../support/ts-hook.mjs'

const { nodeGitRunner } = await import('../../src/domains/isolation/checkout.ts')
const {
  MERGE_MAIN_ERROR,
  mergeTopicToMain,
  topicBranch,
  topicIsolationTarget,
} = await import('../../src/domains/isolation/merge-main.ts')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function repository(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cowork-merge-main-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'cowork-test@example.invalid'])
  git(dir, ['config', 'user.name', 'Cowork Test'])
  writeFileSync(join(dir, '.gitignore'), '.dsh-cowork/\n')
  writeFileSync(join(dir, 'app.ts'), 'export const value = 1\n')
  git(dir, ['add', '.gitignore', 'app.ts'])
  git(dir, ['commit', '-q', '-m', 'base'])
  return { dir, base: git(dir, ['rev-parse', 'HEAD']) }
}

/** A topic branch with one commit, created directly in the repository. */
function topicBranchWithCommit(dir, branch, file = 'topic.ts') {
  git(dir, ['checkout', '-q', '-b', branch])
  writeFileSync(join(dir, file), 'export const topic = 1\n')
  git(dir, ['add', file])
  git(dir, ['commit', '-q', '-m', 'topic change'])
  const head = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['checkout', '-q', 'main'])
  return head
}

function fakeRunner(overrides = {}) {
  const calls = []
  const state = { mergeHeadAfterFailure: false, failed: false }
  const run = async (args) => {
    calls.push([...args])
    const key = args.join(' ')
    if (overrides[key] !== undefined) return overrides[key](state, calls)
    return { code: 1, stdout: '', stderr: `unexpected git ${key}` }
  }
  return { run, calls, state }
}

test('topic clones map to one directory and branch under .dsh-cowork/topics', () => {
  assert.deepEqual(topicIsolationTarget('topic-1'), {
    id: 'topic-1',
    rootRelative: '.dsh-cowork/topics',
    branchPrefix: 'cowork/topic-',
  })
  assert.deepEqual(topicBranch('/repo', 'topic-1'), {
    path: '/repo/.dsh-cowork/topics/topic-1',
    branch: 'cowork/topic-topic-1',
  })
})

test('a matching branch head merges into main with a merge commit', async (t) => {
  const { dir } = repository(t)
  const branch = 'cowork/topic-a'
  const head = topicBranchWithCommit(dir, branch)
  const outcome = await mergeTopicToMain({ repoPath: dir, branch, expectedHead: head, runGit: nodeGitRunner })
  assert.equal(outcome.status, 'merged')
  assert.equal(git(dir, ['rev-parse', 'HEAD']), outcome.commit)
  assert.equal(git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length, 3)
  assert.equal(git(dir, ['show', 'HEAD:topic.ts']), 'export const topic = 1')
  assert.equal(git(dir, ['rev-parse', 'HEAD^1']), git(dir, ['rev-parse', 'main^1']))
})

/** A topic clone under `.dsh-cowork/topics/<topicId>` with one commit on its branch. */
function topicCloneWithCommit(dir, topicId, branch, file = 'topic.ts') {
  const clonePath = join(dir, '.dsh-cowork', 'topics', topicId)
  mkdirSync(dirname(clonePath), { recursive: true })
  git(dir, ['clone', '-q', dir, clonePath])
  git(clonePath, ['config', 'user.email', 'cowork-test@example.invalid'])
  git(clonePath, ['config', 'user.name', 'Cowork Test'])
  git(clonePath, ['checkout', '-q', '-b', branch])
  writeFileSync(join(clonePath, file), 'export const topic = 1\n')
  git(clonePath, ['add', file])
  git(clonePath, ['commit', '-q', '-m', 'topic change'])
  return { clonePath, head: git(clonePath, ['rev-parse', 'HEAD']) }
}

test('a topic clone branch is fetched into the repository and merged at its reviewed head', async (t) => {
  const { dir } = repository(t)
  const branch = 'cowork/topic-topic-a'
  const { clonePath, head } = topicCloneWithCommit(dir, 'topic-a', branch)
  const outcome = await mergeTopicToMain({
    repoPath: dir,
    branch,
    expectedHead: head,
    sourcePath: clonePath,
    runGit: nodeGitRunner,
  })
  assert.equal(outcome.status, 'merged')
  assert.equal(git(dir, ['rev-parse', 'HEAD']), outcome.commit)
  assert.equal(git(dir, ['rev-parse', `refs/heads/${branch}`]), head)
  assert.equal(git(dir, ['show', 'HEAD:topic.ts']), 'export const topic = 1')
})

test('a topic clone whose branch moved or is missing is refused before any fetch', async (t) => {
  const { dir } = repository(t)
  const branch = 'cowork/topic-topic-b'
  const { clonePath, head } = topicCloneWithCommit(dir, 'topic-b', branch)
  writeFileSync(join(clonePath, 'moved.ts'), 'export const moved = 1\n')
  git(clonePath, ['add', 'moved.ts'])
  git(clonePath, ['commit', '-q', '-m', 'move the clone head'])
  const mainBefore = git(dir, ['rev-parse', 'main'])

  const moved = await mergeTopicToMain({ repoPath: dir, branch, expectedHead: head, sourcePath: clonePath, runGit: nodeGitRunner })
  assert.equal(moved.status, 'refused')
  assert.match(moved.reason, /moved/)

  const missing = await mergeTopicToMain({
    repoPath: dir,
    branch: 'cowork/topic-topic-missing',
    expectedHead: 'a'.repeat(40),
    sourcePath: clonePath,
    runGit: nodeGitRunner,
  })
  assert.equal(missing.status, 'refused')
  assert.match(missing.reason, /does not exist in the topic clone/)
  assert.equal(git(dir, ['rev-parse', 'main']), mainBefore)
  assert.equal(existsSync(join(dir, '.git', 'refs', 'heads', 'cowork', 'topic-topic-b')), false)
})

test('a failed fetch from the topic clone throws a stable error', async () => {
  const head = 'a'.repeat(40)
  const branch = 'cowork/topic-a'
  const runner = fakeRunner({
    'rev-parse --abbrev-ref HEAD': () => ({ code: 0, stdout: 'main\n', stderr: '' }),
    'rev-parse --verify -q MERGE_HEAD': () => ({ code: 1, stdout: '', stderr: '' }),
    'status --porcelain -- . :(exclude).dsh-cowork/': () => ({ code: 0, stdout: '', stderr: '' }),
    [`rev-parse --verify refs/heads/${branch}`]: () => ({ code: 0, stdout: `${head}\n`, stderr: '' }),
    [`fetch /clone +refs/heads/${branch}:refs/heads/${branch}`]: () => ({ code: 1, stdout: '', stderr: 'no such remote' }),
  })
  await assert.rejects(
    () => mergeTopicToMain({
      repoPath: '/repo',
      branch,
      expectedHead: head,
      sourcePath: '/clone',
      runGit: runner.run,
    }),
    (error) => error.code === MERGE_MAIN_ERROR.gitFailed && /cannot fetch/.test(error.message) && /no such remote/.test(error.message),
  )
})

test('the target must be main: another branch and a detached head are refused before any write', async (t) => {
  const { dir } = repository(t)
  const branch = 'cowork/topic-b'
  const head = topicBranchWithCommit(dir, branch)
  git(dir, ['checkout', '-q', 'main'])
  git(dir, ['checkout', '-q', '-b', 'elsewhere'])
  const mainBefore = git(dir, ['rev-parse', 'main'])
  const onBranch = await mergeTopicToMain({ repoPath: dir, branch, expectedHead: head, runGit: nodeGitRunner })
  assert.equal(onBranch.status, 'refused')
  assert.match(onBranch.reason, /not on main/)
  assert.equal(git(dir, ['rev-parse', 'main']), mainBefore)

  git(dir, ['checkout', '-q', '--detach'])
  const detached = await mergeTopicToMain({ repoPath: dir, branch, expectedHead: head, runGit: nodeGitRunner })
  assert.equal(detached.status, 'refused')
  assert.match(detached.reason, /detached HEAD/)
  assert.equal(git(dir, ['rev-parse', 'main']), mainBefore)
})

test('a dirty work tree, an in-progress merge, a missing branch and a moved head are refused', async (t) => {
  const { dir } = repository(t)
  const branch = 'cowork/topic-c'
  const head = topicBranchWithCommit(dir, branch)
  writeFileSync(join(dir, 'app.ts'), 'uncommitted\n')
  const dirty = await mergeTopicToMain({ repoPath: dir, branch, expectedHead: head, runGit: nodeGitRunner })
  assert.equal(dirty.status, 'refused')
  assert.match(dirty.reason, /uncommitted changes/)
  git(dir, ['checkout', '-q', '--', 'app.ts'])

  const missing = await mergeTopicToMain({ repoPath: dir, branch: 'cowork/topic-missing', expectedHead: head, runGit: nodeGitRunner })
  assert.equal(missing.status, 'refused')
  assert.match(missing.reason, /does not exist/)

  const movedBase = topicBranchWithCommit(dir, 'cowork/topic-moved')
  git(dir, ['checkout', '-q', 'cowork/topic-moved'])
  writeFileSync(join(dir, 'moved.ts'), 'export const moved = 1\n')
  git(dir, ['add', 'moved.ts'])
  git(dir, ['commit', '-q', '-m', 'move the topic head'])
  git(dir, ['checkout', '-q', 'main'])
  const moved = await mergeTopicToMain({ repoPath: dir, branch: 'cowork/topic-moved', expectedHead: movedBase, runGit: nodeGitRunner })
  assert.equal(moved.status, 'refused')
  assert.match(moved.reason, /moved/)

  // Put the repository into a real merge conflict so MERGE_HEAD exists.
  git(dir, ['checkout', '-q', '-b', 'conflicting'])
  writeFileSync(join(dir, 'app.ts'), 'conflict change\n')
  git(dir, ['add', 'app.ts'])
  git(dir, ['commit', '-q', '-m', 'conflict change'])
  git(dir, ['checkout', '-q', 'main'])
  writeFileSync(join(dir, 'app.ts'), 'other main change\n')
  git(dir, ['add', 'app.ts'])
  git(dir, ['commit', '-q', '-m', 'other main change'])
  assert.throws(() => git(dir, ['merge', '--no-commit', '--no-ff', 'conflicting']))
  const inProgress = await mergeTopicToMain({ repoPath: dir, branch, expectedHead: head, runGit: nodeGitRunner })
  assert.equal(inProgress.status, 'refused')
  assert.match(inProgress.reason, /MERGE_HEAD/)
  git(dir, ['merge', '--abort'])
})

test('a conflicting merge is aborted, reports its paths and leaves main unchanged', async (t) => {
  const { dir } = repository(t)
  const branch = 'cowork/topic-d'
  git(dir, ['checkout', '-q', '-b', branch])
  writeFileSync(join(dir, 'app.ts'), 'topic\n')
  git(dir, ['add', 'app.ts'])
  git(dir, ['commit', '-q', '-m', 'topic'])
  const head = git(dir, ['rev-parse', 'HEAD'])
  git(dir, ['checkout', '-q', 'main'])
  writeFileSync(join(dir, 'app.ts'), 'main\n')
  git(dir, ['add', 'app.ts'])
  git(dir, ['commit', '-q', '-m', 'main'])
  const before = git(dir, ['rev-parse', 'main'])
  const outcome = await mergeTopicToMain({ repoPath: dir, branch, expectedHead: head, runGit: nodeGitRunner })
  assert.deepEqual(outcome, { status: 'conflict', conflicts: ['app.ts'] })
  assert.equal(git(dir, ['rev-parse', 'main']), before)
  assert.equal(existsSync(join(dir, '.git', 'MERGE_HEAD')), false, 'a conflicting merge must not leave MERGE_HEAD behind')
})

test('unsafe input is rejected before git runs', async () => {
  const runner = fakeRunner()
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: '../evil', expectedHead: 'a'.repeat(40), runGit: runner.run }),
    (error) => error.code === MERGE_MAIN_ERROR.invalidInput,
  )
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: 'cowork/topic-a', expectedHead: 'short', runGit: runner.run }),
    (error) => error.code === MERGE_MAIN_ERROR.invalidInput,
  )
  assert.deepEqual(runner.calls, [])
})

test('git failures reading the branch or status throw a stable error', async () => {
  const branchFailure = fakeRunner({
    'rev-parse --abbrev-ref HEAD': () => ({ code: 1, stdout: '', stderr: '' }),
  })
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: 'cowork/topic-a', expectedHead: 'a'.repeat(40), runGit: branchFailure.run }),
    (error) => error.code === MERGE_MAIN_ERROR.gitFailed && /exit 1/.test(error.message),
  )
  const statusFailure = fakeRunner({
    'rev-parse --abbrev-ref HEAD': () => ({ code: 0, stdout: 'main\n', stderr: '' }),
    'rev-parse --verify -q MERGE_HEAD': () => ({ code: 1, stdout: '', stderr: '' }),
    'status --porcelain -- . :(exclude).dsh-cowork/': () => ({ code: 2, stdout: '', stderr: 'boom\n' }),
  })
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: 'cowork/topic-a', expectedHead: 'a'.repeat(40), runGit: statusFailure.run }),
    (error) => error.code === MERGE_MAIN_ERROR.gitFailed && /boom/.test(error.message),
  )
})

test('a successful merge whose HEAD cannot be read still throws', async () => {
  const head = 'a'.repeat(40)
  const runner = fakeRunner({
    'rev-parse --abbrev-ref HEAD': () => ({ code: 0, stdout: 'main\n', stderr: '' }),
    'rev-parse --verify -q MERGE_HEAD': () => ({ code: 1, stdout: '', stderr: '' }),
    'status --porcelain -- . :(exclude).dsh-cowork/': () => ({ code: 0, stdout: '', stderr: '' }),
    'rev-parse --verify refs/heads/cowork/topic-a': () => ({ code: 0, stdout: `${head}\n`, stderr: '' }),
    'merge --no-ff cowork/topic-a -m cowork: merge cowork/topic-a': () => ({ code: 0, stdout: '', stderr: '' }),
    'rev-parse HEAD': () => ({ code: 1, stdout: '', stderr: 'lost head' }),
  })
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: 'cowork/topic-a', expectedHead: head, runGit: runner.run }),
    (error) => error.code === MERGE_MAIN_ERROR.gitFailed && /HEAD could not be read/.test(error.message),
  )
})

test('a failed non-conflicting merge aborts a half-started merge and throws', async () => {
  const head = 'a'.repeat(40)
  const mergeHeadSequence = [1, 0]
  let mergeCalls = 0
  const runner = fakeRunner({
    'rev-parse --abbrev-ref HEAD': () => ({ code: 0, stdout: 'main\n', stderr: '' }),
    'rev-parse --verify -q MERGE_HEAD': () => ({ code: mergeHeadSequence[Math.min(mergeCalls, 1)] ?? 1, stdout: '', stderr: '' }),
    'status --porcelain -- . :(exclude).dsh-cowork/': () => ({ code: 0, stdout: '', stderr: '' }),
    'rev-parse --verify refs/heads/cowork/topic-a': () => ({ code: 0, stdout: `${head}\n`, stderr: '' }),
    'merge --no-ff cowork/topic-a -m cowork: merge cowork/topic-a': () => {
      mergeCalls += 1
      return { code: 1, stdout: '', stderr: 'merge failed' }
    },
    'diff --name-only --diff-filter=U': () => ({ code: 0, stdout: '', stderr: '' }),
    'merge --abort': () => ({ code: 0, stdout: '', stderr: '' }),
  })
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: 'cowork/topic-a', expectedHead: head, runGit: runner.run }),
    (error) => error.code === MERGE_MAIN_ERROR.gitFailed && /merge failed/.test(error.message),
  )
  assert.deepEqual(runner.calls.at(-1), ['merge', '--abort'])
})

test('a failed merge with uncommitted conflict paths and a failed abort reports the abort failure', async () => {
  const head = 'a'.repeat(40)
  const runner = fakeRunner({
    'rev-parse --abbrev-ref HEAD': () => ({ code: 0, stdout: 'main\n', stderr: '' }),
    'rev-parse --verify -q MERGE_HEAD': () => ({ code: 1, stdout: '', stderr: '' }),
    'status --porcelain -- . :(exclude).dsh-cowork/': () => ({ code: 0, stdout: '', stderr: '' }),
    'rev-parse --verify refs/heads/cowork/topic-a': () => ({ code: 0, stdout: `${head}\n`, stderr: '' }),
    'merge --no-ff cowork/topic-a -m cowork: merge cowork/topic-a': () => ({ code: 1, stdout: '', stderr: 'conflict' }),
    'diff --name-only --diff-filter=U': () => ({ code: 0, stdout: 'a.ts\nb.ts\n', stderr: '' }),
    'merge --abort': () => ({ code: 1, stdout: '', stderr: 'cannot abort' }),
  })
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: 'cowork/topic-a', expectedHead: head, runGit: runner.run }),
    (error) => error.code === MERGE_MAIN_ERROR.abortFailed && /cannot abort/.test(error.message),
  )
})

test('a failed merge whose conflict list cannot be read still throws without aborting', async () => {
  const head = 'a'.repeat(40)
  const runner = fakeRunner({
    'rev-parse --abbrev-ref HEAD': () => ({ code: 0, stdout: 'main\n', stderr: '' }),
    'rev-parse --verify -q MERGE_HEAD': () => ({ code: 1, stdout: '', stderr: '' }),
    'status --porcelain -- . :(exclude).dsh-cowork/': () => ({ code: 0, stdout: '', stderr: '' }),
    'rev-parse --verify refs/heads/cowork/topic-a': () => ({ code: 0, stdout: `${head}\n`, stderr: '' }),
    'merge --no-ff cowork/topic-a -m cowork: merge cowork/topic-a': () => ({ code: 1, stdout: '', stderr: 'merge failed' }),
    'diff --name-only --diff-filter=U': () => ({ code: 1, stdout: '', stderr: 'diff failed' }),
  })
  await assert.rejects(
    () => mergeTopicToMain({ repoPath: '/repo', branch: 'cowork/topic-a', expectedHead: head, runGit: runner.run }),
    (error) => error.code === MERGE_MAIN_ERROR.gitFailed && /merge failed/.test(error.message),
  )
  assert.equal(runner.calls.some((call) => call[0] === 'merge' && call[1] === '--abort'), false)
})
