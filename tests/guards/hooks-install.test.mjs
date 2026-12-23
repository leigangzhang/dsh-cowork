import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * `dev:hooks-install` and the `.githooks` scripts.
 *
 * Every fixture repository runs with an empty global and system git config, so
 * the tests prove the installer neither reads nor writes the machine's identity
 * or hook path. Hooks are installed only inside temporary repositories and
 * linked worktrees; the repository under test is never modified.
 */
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const HOOK_FILES = ['pre-commit', 'pre-push']
const IDENTITY = ['-c', 'user.name=Hooks Guard', '-c', 'user.email=hooks-guard@example.invalid']
const IDENTITY_TEXT = 'Hooks Guard <hooks-guard@example.invalid>'

/** An environment that cannot inherit the machine's git identity or global hooks. */
const GIT_ENV = (() => {
  const env = { ...process.env }
  for (const key of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_NAMESPACE',
    'GIT_CONFIG_SYSTEM',
  ]) {
    delete env[key]
  }
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_AUTHOR_NAME = 'Hooks Guard'
  env.GIT_AUTHOR_EMAIL = 'hooks-guard@example.invalid'
  env.GIT_COMMITTER_NAME = 'Hooks Guard'
  env.GIT_COMMITTER_EMAIL = 'hooks-guard@example.invalid'
  return env
})()

/**
 * Run git synchronously in one fixture directory.
 *
 * @param {string[]} args Git arguments.
 * @param {string} cwd Working directory.
 * @param {{allowFail?: boolean}} [options] Return a failing run instead of throwing.
 * @returns {{status: number | null, stdout: string, stderr: string}} Completed process.
 */
function git(args, cwd, { allowFail = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (!allowFail && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed with ${String(result.status)}\n${result.stdout}\n${result.stderr}`)
  }
  return result
}

/**
 * Read one config value at an explicit scope.
 *
 * @param {string} cwd Working directory.
 * @param {string | null} scope `--local`, `--worktree`, or null for the merged view.
 * @param {string} key Config key.
 * @returns {string | null} The value, or null when unset.
 */
function configValue(cwd, scope, key) {
  const result = git(['config', ...(scope === null ? [] : [scope]), '--get', key], cwd, { allowFail: true })
  return result.status === 0 ? result.stdout.trim() : null
}

/** Create a temporary repository with a bare `origin`, committed hooks, and an installed-later layout. */
async function fixture({ gatesExitCode = 0 } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'cowork-hooks-'))
  const remote = join(root, 'remote.git')
  const repo = join(root, 'repo')
  await mkdir(repo, { recursive: true })
  git(['init', '--quiet', '--bare', '--initial-branch=main', remote], root)
  git(['init', '--quiet', '--initial-branch=main', repo], root)
  await cp(join(repositoryRoot, '.githooks'), join(repo, '.githooks'), { recursive: true })
  await mkdir(join(repo, 'scripts', 'dev'), { recursive: true })
  await cp(join(repositoryRoot, 'scripts/dev/hooks-install.mjs'), join(repo, 'scripts/dev/hooks-install.mjs'))
  for (const hook of HOOK_FILES) await chmod(join(repo, '.githooks', hook), 0o755)
  await writeFile(
    join(repo, 'package.json'),
    `${JSON.stringify({ name: 'hooks-fixture', private: true, scripts: { gates: `node -e "process.exit(${gatesExitCode})"` } }, null, 2)}\n`,
    'utf8',
  )
  await writeFile(join(repo, 'README.md'), '# fixture\n', 'utf8')
  git(['add', '.'], repo)
  git([...IDENTITY, 'commit', '--quiet', '-m', 'base'], repo)
  git(['remote', 'add', 'origin', remote], repo)
  // The first push happens before hooks exist, so `main` gets an upstream.
  git(['push', '--quiet', '--set-upstream', 'origin', 'main'], repo)
  return { root, repo, remote }
}

/** Run the installer inside one repository or worktree. */
function install(cwd) {
  return spawnSync(process.execPath, [join(cwd, 'scripts', 'dev', 'hooks-install.mjs')], {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
  })
}

/** Stage a file whose trailing whitespace `git diff --cached --check` rejects. */
function stageWhitespaceFile(cwd, name) {
  writeFileSync(join(cwd, name), 'trailing spaces   \n')
  git(['add', name], cwd)
}

/** Commit with a per-command identity, which must also work in a tree without hooks. */
function commit(cwd, message) {
  return git([...IDENTITY, 'commit', '--quiet', '-m', message], cwd, { allowFail: true })
}

/** Read a ref from the bare remote. */
function remoteHead(remote, ref = 'refs/heads/main') {
  return git(['--git-dir', remote, 'rev-parse', ref], dirname(remote)).stdout.trim()
}

test('the checked-in hooks are executable', () => {
  for (const hook of HOOK_FILES) {
    const mode = statSync(join(repositoryRoot, '.githooks', hook)).mode
    assert.notEqual(mode & 0o111, 0, `.githooks/${hook} must be executable or git ignores it`)
  }
})

test('dev:hooks-install is idempotent and keeps the hook path out of the shared config', async () => {
  const { root, repo } = await fixture()
  try {
    const first = install(repo)
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /repository root /u)
    assert.equal(configValue(repo, null, 'core.hooksPath'), '.githooks')
    assert.equal(configValue(repo, '--worktree', 'core.hooksPath'), '.githooks')
    assert.equal(configValue(repo, '--local', 'core.hooksPath'), null)
    assert.equal(configValue(repo, '--local', 'extensions.worktreeConfig'), 'true')

    const second = install(repo)
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /kept extensions\.worktreeConfig/u)
    assert.match(second.stdout, /kept core\.hooksPath/u)
    assert.equal(configValue(repo, '--worktree', 'core.hooksPath'), '.githooks')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the hook path is scoped to the worktree that installed it', async () => {
  const { root, repo } = await fixture()
  const other = join(root, 'other')
  try {
    // The second worktree exists before the install: git copies the main
    // worktree's config.worktree when a worktree is added, so isolation is
    // proven against a tree that was already there.
    git(['worktree', 'add', '--quiet', other, '-b', 'other'], repo)
    const first = install(repo)
    assert.equal(first.status, 0, first.stderr)
    assert.equal(configValue(repo, '--worktree', 'core.hooksPath'), '.githooks')
    assert.equal(configValue(other, '--worktree', 'core.hooksPath'), null)

    stageWhitespaceFile(repo, 'blocked.txt')
    const blocked = commit(repo, 'blocked')
    assert.notEqual(blocked.status, 0)
    assert.match(blocked.stderr, /whitespace/u)

    stageWhitespaceFile(other, 'allowed.txt')
    const allowed = commit(other, 'allowed')
    assert.equal(allowed.status, 0, allowed.stderr)

    const second = install(other)
    assert.equal(second.status, 0, second.stderr)
    assert.equal(configValue(other, '--worktree', 'core.hooksPath'), '.githooks')

    git(['config', '--worktree', '--unset', 'core.hooksPath'], other)
    assert.equal(configValue(other, '--worktree', 'core.hooksPath'), null)
    assert.equal(configValue(repo, '--worktree', 'core.hooksPath'), '.githooks')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pre-commit blocks a staged whitespace error and keeps the per-command identity', async () => {
  const { root, repo } = await fixture()
  try {
    const installed = install(repo)
    assert.equal(installed.status, 0, installed.stderr)

    await writeFile(join(repo, 'clean.txt'), 'clean\n', 'utf8')
    git(['add', 'clean.txt'], repo)
    const accepted = commit(repo, 'clean')
    assert.equal(accepted.status, 0, accepted.stderr)
    assert.equal(git(['log', '-1', '--format=%an <%ae>'], repo).stdout.trim(), IDENTITY_TEXT)

    const before = git(['rev-list', '--count', 'HEAD'], repo).stdout.trim()
    stageWhitespaceFile(repo, 'spaced.txt')
    const rejected = commit(repo, 'spaced')
    assert.notEqual(rejected.status, 0)
    assert.match(rejected.stderr, /pre-commit: staged changes contain whitespace errors/u)
    assert.equal(git(['rev-list', '--count', 'HEAD'], repo).stdout.trim(), before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pre-push blocks a push when the quick gates fail', async () => {
  const { root, repo, remote } = await fixture({ gatesExitCode: 1 })
  try {
    const installed = install(repo)
    assert.equal(installed.status, 0, installed.stderr)
    const base = git(['rev-parse', 'HEAD'], repo).stdout.trim()

    await writeFile(join(repo, 'work.txt'), 'new work\n', 'utf8')
    git(['add', 'work.txt'], repo)
    const committed = commit(repo, 'work')
    assert.equal(committed.status, 0, committed.stderr)

    const push = git(['push', 'origin', 'main'], repo, { allowFail: true })
    assert.notEqual(push.status, 0)
    const output = `${push.stdout}${push.stderr}`
    assert.match(output, /pre-push: npm run gates -- quick --affected --base origin\/main/u)
    assert.equal(remoteHead(remote), base)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pre-push falls back to origin/main when the branch has no upstream', async () => {
  const { root, repo, remote } = await fixture({ gatesExitCode: 1 })
  try {
    const installed = install(repo)
    assert.equal(installed.status, 0, installed.stderr)
    git(['branch', '--unset-upstream'], repo)
    assert.notEqual(git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], repo, { allowFail: true }).status, 0)
    const base = git(['rev-parse', 'HEAD'], repo).stdout.trim()

    await writeFile(join(repo, 'more.txt'), 'more\n', 'utf8')
    git(['add', 'more.txt'], repo)
    const committed = commit(repo, 'more')
    assert.equal(committed.status, 0, committed.stderr)

    const push = git(['push', 'origin', 'main'], repo, { allowFail: true })
    assert.notEqual(push.status, 0)
    assert.match(`${push.stdout}${push.stderr}`, /--base origin\/main/u)
    assert.equal(remoteHead(remote), base)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pre-push allows a push when the quick gates pass', async () => {
  const { root, repo, remote } = await fixture()
  try {
    const installed = install(repo)
    assert.equal(installed.status, 0, installed.stderr)

    await writeFile(join(repo, 'green.txt'), 'green\n', 'utf8')
    git(['add', 'green.txt'], repo)
    const committed = commit(repo, 'green')
    assert.equal(committed.status, 0, committed.stderr)

    const push = git(['push', 'origin', 'main'], repo, { allowFail: true })
    assert.equal(push.status, 0, `${push.stdout}${push.stderr}`)
    assert.equal(remoteHead(remote), git(['rev-parse', 'HEAD'], repo).stdout.trim())
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
