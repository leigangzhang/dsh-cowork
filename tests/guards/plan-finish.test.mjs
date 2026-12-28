import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runCli } from '../../tools/plan/cli.mjs'
import { finishChecksum, snapshotChecksum, validateSnapshot } from '../../tools/plan/snapshot.mjs'
import { BASE_REF_ENV, EXIT_OK, HEAD_REF_ENV, checkRepository } from '../../tools/plan/check.mjs'
import { parseSnapshotArgs } from '../../tools/plan/snapshot-args.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const SNAPSHOT_PATH = '.plan/PT.lock.json'
const CLOCK = () => new Date('2026-12-27T00:00:00.000Z')
const AT = CLOCK().toISOString()
const APPROVED = {
  decision: 'approved', by: 'approver', at: '2026-12-26T09:00:00.000Z', note: 'ok',
}
const GIT_ENV = (() => {
  const env = { ...process.env }
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG_SYSTEM',
    'GITHUB_EVENT_NAME', 'PLAN_CHECK_HEAD_REF', 'PLAN_CHECK_BASE_REF',
  ]) delete env[key]
  env.GIT_CONFIG_GLOBAL = '/dev/null'
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_AUTHOR_NAME = 'Finish Guard'
  env.GIT_AUTHOR_EMAIL = 'finish@example.invalid'
  env.GIT_COMMITTER_NAME = 'Finish Guard'
  env.GIT_COMMITTER_EMAIL = 'finish@example.invalid'
  return env
})()

function makeTask(key, overrides = {}) {
  return {
    key,
    title: `Task ${key}`,
    brief: `Task ${key} brief`,
    dependsOn: [],
    scope: ['src/'],
    outOfScope: [],
    dimension: 'behavior',
    acceptance: ['done'],
    sensitivity: 'low',
    resources: [],
    approval: null,
    finish: null,
    ...overrides,
  }
}

function makeSnapshot(tasks, overrides = {}) {
  const body = {
    schemaVersion: 1,
    key: 'PT',
    title: 'Finish plan',
    goal: 'Write Task Finish locally',
    source: {
      kind: 'itsaplan', project: 'dsh-cowork', initiativeId: 2, documentId: 9,
      documentVersion: 3, exportedAt: '2026-12-26T10:00:00.000Z',
    },
    approval: null,
    tasks,
    ...overrides,
  }
  return { ...body, checksum: snapshotChecksum(body) }
}

function finishFor(key, overrides = {}) {
  const fields = { at: '2026-12-26T10:00:00.000Z', by: 'session', headSha: 'a'.repeat(40), ...overrides }
  return { ...fields, checksum: finishChecksum('PT', key, fields) }
}

function git(args, repo, options = {}) {
  const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: GIT_ENV })
  if (result.error !== undefined) throw result.error
  if (!options.allowFail && result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stdout}\n${result.stderr}`)
  }
  return result
}

function writeRepoFile(repo, rel, content) {
  const target = join(repo, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function writeSnapshot(repo, snapshot) {
  writeRepoFile(repo, SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`)
}

function commitAll(repo, message) {
  git(['add', '-A'], repo)
  git(['commit', '-q', '-m', message], repo)
}

function commitSnapshot(repo) {
  git(['add', SNAPSHOT_PATH], repo)
  git(['commit', '-q', '-m', 'finish snapshot'], repo)
}

function initRepoAt(repo, snapshot, bytes = null) {
  mkdirSync(repo)
  git(['init', '-q', '-b', 'main'], repo)
  writeRepoFile(repo, '.gitignore', 'ignored.txt\n')
  writeRepoFile(repo, 'src/base.txt', 'base\n')
  commitAll(repo, 'base')
  git(['checkout', '-q', '-b', 'plan/PT-tooling'], repo)
  if (snapshot !== null) {
    if (bytes === null) writeSnapshot(repo, snapshot)
    else writeRepoFile(repo, SNAPSHOT_PATH, bytes)
    commitAll(repo, 'snapshot')
  }
  const baseSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
  git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', baseSha], repo)
  return baseSha
}

function initRepo(root, snapshot, bytes = null) {
  const repo = join(root, 'repo')
  const baseSha = initRepoAt(repo, snapshot, bytes)
  return { repo, baseSha }
}

function startTask(repo, branch, file = 'src/work.txt') {
  git(['checkout', '-q', '-b', branch], repo)
  writeRepoFile(repo, file, `content for ${branch}\n`)
  commitAll(repo, `work ${branch}`)
  return git(['rev-parse', 'HEAD'], repo).stdout.trim()
}

function stream() {
  const chunks = []
  return { write(value) { chunks.push(String(value)) }, text() { return chunks.join('') } }
}

async function invoke(repo, args, extraEnv = {}, options = {}) {
  const stdout = stream()
  const stderr = stream()
  const code = await runCli(['snapshot', 'PT', ...args], {
    cwd: repo, stdout, stderr, clock: CLOCK, env: { ...GIT_ENV, ...extraEnv }, resolveCheckoutRoot: () => repo,
    ...options,
  })
  return { code, stdout: stdout.text(), stderr: stderr.text() }
}

function parse(result) {
  return JSON.parse(result.stdout)
}

async function withGitRepo(t, snapshot, run, bytes = null) {
  const root = mkdtempSync(join(tmpdir(), 'pt6d-finish-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prepared = initRepo(root, snapshot, bytes)
  await run({ root, ...prepared })
}

function taskPrEnv(headBranch, baseBranch = 'plan/PT-tooling') {
  return {
    ...GIT_ENV,
    GITHUB_EVENT_NAME: 'pull_request',
    [HEAD_REF_ENV]: headBranch,
    [BASE_REF_ENV]: baseBranch,
  }
}

test('finish: preview does not write; write preserves checksum and the Task PR passes all plan-check rules', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, baseSha }) => {
    const headSha = startTask(repo, 'task/PT-1-work')
    const before = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    const preview = await invoke(repo, ['--finish', 'PT-1', '--by', ' 审核员甲 '])
    assert.equal(preview.code, 0, preview.stderr + preview.stdout)
    assert.match(preview.stdout, /预览 Finish/u)
    assert.match(preview.stdout, /headSha:/u)
    assert.match(preview.stdout, /下一步/u)
    assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
    const jsonPreview = await invoke(repo, ['--finish', 'PT-1', '--by', ' 审核员甲 ', '--json'])
    assert.equal(jsonPreview.code, 0)
    const payload = parse(jsonPreview)
    assert.equal(payload.written, false)
    assert.equal(payload.finish.by, '审核员甲')
    assert.equal(payload.finish.at, AT)
    assert.equal(payload.finish.headSha, headSha)
    assert.equal(payload.finish.checksum, finishChecksum('PT', 'PT-1', {
      at: AT, by: '审核员甲', headSha,
    }))
    assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
    const written = await invoke(repo, ['--finish', 'PT-1', '--by', ' 审核员甲 ', '--write', '--json'])
    assert.equal(written.code, 0, written.stderr + written.stdout)
    assert.equal(parse(written).written, true)
    const updated = JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'))
    assert.deepEqual(updated.tasks[0].finish, payload.finish)
    assert.equal(updated.checksum, JSON.parse(before).checksum)
    assert.equal(validateSnapshot(updated, { expectedKey: 'PT' }).ok, true)
    assert.equal(git(['rev-parse', 'HEAD'], repo).stdout.trim(), headSha)
    commitSnapshot(repo)
    const checked = checkRepository({
      root: repo, base: baseSha, head: 'HEAD', env: taskPrEnv('task/PT-1-work'),
    }).result
    assert.equal(checked.exitCode, EXIT_OK, checked.errors.map((item) => item.message).join('; '))
  })
})

test('finish: requires a task branch matching the target Task and rejects detached HEAD', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1'), makeTask('PT-2')]), async ({ repo }) => {
    const onPlan = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(onPlan.code, 1)
    assert.match(onPlan.stdout, /finish_branch/u)
    startTask(repo, 'task/PT-1-work')
    const mismatch = await invoke(repo, ['--finish', 'PT-2', '--by', 'a'])
    assert.equal(mismatch.code, 1)
    assert.match(mismatch.stdout, /finish_task_branch_mismatch/u)
    git(['checkout', '-q', '--detach', 'HEAD'], repo)
    const detached = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(detached.code, 1)
    assert.match(detached.stdout, /finish_branch/u)
  })
})

test('finish: rejects malformed Task branches and branch targets missing from the snapshot', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    git(['checkout', '-q', '-b', 'task/PT-01-bad'], repo)
    const malformed = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(malformed.code, 1)
    assert.match(malformed.stdout, /finish_branch/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-2')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const target = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(target.code, 1)
    assert.match(target.stdout, /finish_branch_target/u)
    assert.match(target.stdout, /finish_task_missing/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1'), makeTask('PT-2')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const mismatch = await invoke(repo, ['--finish', 'PT-2', '--by', 'a'])
    assert.equal(mismatch.code, 1)
    assert.match(mismatch.stdout, /finish_task_branch_mismatch/u)
  })
})

test('finish: rejects missing, untracked, invalid and symlink snapshots', async (t) => {
  await withGitRepo(t, null, async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const missing = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(missing.code, 1)
    assert.match(missing.stdout, /finish_snapshot_missing/u)
    writeSnapshot(repo, makeSnapshot([makeTask('PT-1')]))
    const untracked = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(untracked.code, 1)
    assert.match(untracked.stdout, /finish_snapshot_untracked/u)
    assert.match(untracked.stdout, /finish_worktree_dirty/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, root }) => {
    startTask(repo, 'task/PT-1-work')
    writeRepoFile(repo, SNAPSHOT_PATH, '{"broken": true}\n')
    commitAll(repo, 'break snapshot')
    const invalid = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(invalid.code, 1)
    assert.match(invalid.stdout, /错误/u)
    const outside = join(root, 'outside.json')
    writeFileSync(outside, `${JSON.stringify(makeSnapshot([makeTask('PT-1')]), null, 2)}\n`)
    rmSync(join(repo, SNAPSHOT_PATH))
    symlinkSync(outside, join(repo, SNAPSHOT_PATH))
    commitAll(repo, 'symlink snapshot')
    const symlink = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(symlink.code, 1)
    assert.match(symlink.stdout, /finish_snapshot_path/u)
    assert.equal(readFileSync(outside, 'utf8').includes('Finish plan'), true)
  })
})

test('finish: rejects dirty worktrees but ignores ignored files', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    writeRepoFile(repo, 'src/untracked.txt', 'dirty\n')
    const dirty = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(dirty.code, 1)
    assert.match(dirty.stdout, /finish_worktree_dirty/u)
    rmSync(join(repo, 'src/untracked.txt'))
    writeRepoFile(repo, 'ignored.txt', 'ignored\n')
    const clean = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(clean.code, 0, clean.stderr + clean.stdout)
  })
})

test('finish: rejects a Task that already has Finish and never overwrites it', async (t) => {
  const existing = finishFor('PT-1')
  await withGitRepo(t, makeSnapshot([makeTask('PT-1', { finish: existing })]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const before = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'a', '--write'])
    assert.equal(result.code, 1)
    assert.match(result.stdout, /finish_task_already_finished/u)
    assert.match(result.stdout, /已有 Finish/u)
    assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
  })
})

test('finish: rejects unfinished dependencies and unapproved high-sensitivity Tasks, and accepts approved ones', async (t) => {
  await withGitRepo(t, makeSnapshot([
    makeTask('PT-1', { dependsOn: ['PT-2'] }),
    makeTask('PT-2'),
  ]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const dependency = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(dependency.code, 1)
    assert.match(dependency.stdout, /finish_dependency_unfinished/u)
  })
  await withGitRepo(t, makeSnapshot([
    makeTask('PT-1', { sensitivity: 'high' }),
  ]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const denied = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(denied.code, 1)
    assert.match(denied.stdout, /finish_approval_required/u)
  })
  await withGitRepo(t, makeSnapshot([
    makeTask('PT-1', { sensitivity: 'high', approval: APPROVED }),
  ]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const allowed = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(allowed.code, 0, allowed.stderr + allowed.stdout)
  })
})

test('finish: rejects missing or ambiguous plan refs, no new commits, base snapshot differences and missing base snapshot', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    git(['checkout', '-q', '-b', 'task/PT-1-work'], repo)
    const noCommits = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(noCommits.code, 1)
    assert.match(noCommits.stdout, /finish_no_commits/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    git(['update-ref', '-d', 'refs/remotes/origin/plan/PT-tooling'], repo)
    startTask(repo, 'task/PT-1-work')
    const noRef = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(noRef.code, 1)
    assert.match(noRef.stdout, /finish_plan_ref/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, baseSha }) => {
    git(['update-ref', 'refs/remotes/origin/plan/PT-other', baseSha], repo)
    startTask(repo, 'task/PT-1-work')
    const ambiguous = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(ambiguous.code, 1)
    assert.match(ambiguous.stdout, /finish_plan_ref/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    git(['checkout', '-q', '-b', 'task/PT-1-work'], repo)
    const changed = makeSnapshot([makeTask('PT-1')], {
      title: 'Changed outside finish',
    })
    writeSnapshot(repo, changed)
    commitAll(repo, 'change snapshot')
    const diff = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(diff.code, 1)
    assert.match(diff.stdout, /finish_snapshot_diff/u)
  })
  await withGitRepo(t, null, async ({ repo }) => {
    git(['checkout', '-q', '-b', 'task/PT-1-work'], repo)
    writeSnapshot(repo, makeSnapshot([makeTask('PT-1')]))
    commitAll(repo, 'add first snapshot')
    const missingBase = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(missingBase.code, 1)
    assert.match(missingBase.stdout, /finish_base_snapshot_missing/u)
  })
  await withGitRepo(t, null, async ({ repo }) => {
    writeRepoFile(repo, SNAPSHOT_PATH, '{not json')
    commitAll(repo, 'invalid base snapshot')
    const baseSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', baseSha], repo)
    git(['checkout', '-q', '-b', 'task/PT-1-work'], repo)
    writeSnapshot(repo, makeSnapshot([makeTask('PT-1')]))
    commitAll(repo, 'valid head snapshot')
    const invalidBase = await invoke(repo, ['--finish', 'PT-1', '--by', 'a'])
    assert.equal(invalidBase.code, 1)
    assert.match(invalidBase.stdout, /合并基快照无法解析/u)
  })
})

test('finish: rejects empty commits, reverted changes and snapshot-only changes', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    git(['checkout', '-q', '-b', 'task/PT-1-work'], repo)
    git(['commit', '-q', '--allow-empty', '-m', 'empty'], repo)
    const before = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'a', '--write'])
    assert.equal(result.code, 1)
    assert.match(result.stdout, /finish_no_commits/u)
    assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    git(['rm', '-q', 'src/work.txt'], repo)
    commitAll(repo, 'revert work')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'a', '--write'])
    assert.equal(result.code, 1)
    assert.match(result.stdout, /finish_no_commits/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    git(['checkout', '-q', '-b', 'task/PT-1-work'], repo)
    writeSnapshot(repo, makeSnapshot([makeTask('PT-1')], { title: 'Only snapshot changed' }))
    commitAll(repo, 'snapshot only')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'a', '--write'])
    assert.equal(result.code, 1)
    assert.match(result.stdout, /finish_no_commits/u)
    assert.match(result.stdout, /finish_snapshot_diff/u)
  })
})

test('finish: reports an unexpected git diff status as an error', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ root, repo }) => {
    startTask(repo, 'task/PT-1-work')
    const realGit = spawnSync('/bin/sh', ['-c', 'command -v git'], {
      encoding: 'utf8', env: GIT_ENV,
    }).stdout.trim()
    assert.ok(realGit !== '')
    const bin = join(root, 'bin')
    mkdirSync(bin)
    const wrapper = join(bin, 'git')
    writeFileSync(wrapper, '#!/bin/sh\nif [ "$3" = diff ] && [ "$4" = --quiet ]; then\n  echo diff-failed >&2\n  exit 2\nfi\nexec "$REAL_GIT" "$@"\n')
    chmodSync(wrapper, 0o755)
    const before = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'a', '--write'], {
      PATH: `${bin}:${GIT_ENV.PATH}`, REAL_GIT: realGit,
    })
    assert.equal(result.code, 1)
    assert.match(result.stdout, /finish_diff/u)
    assert.match(result.stdout, /diff-failed/u)
    assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
  })
})

test('finish: validates --finish/--by arguments and usage text', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const invalidArgs = [
      ['--finish', 'PT-1'],
      ['--by', 'a'],
      ['--finish', 'PT-1', '--by'],
      ['--finish', 'PT-1', '--by', 'a', '--finish', 'PT-1'],
      ['--finish', 'PT-1', '--by', ''],
      ['--finish', 'PT-1', '--by', 'a\nb'],
      ['--finish', 'PT-1', '--by', 'a'.repeat(101)],
      ['--finish', 'PT-1', '--by', 'a', '--export'],
      ['--finish', 'PT-1', '--by', 'a', 'EXTRA'],
    ]
    for (const args of invalidArgs) {
      const result = await invoke(repo, args)
      assert.equal(result.code, 2, `${args.join(' ')}: ${result.stdout} ${result.stderr}`)
      assert.match(result.stderr, /用法:/u)
    }
    assert.equal(existsSync(join(repo, SNAPSHOT_PATH)), true)
    const parsed = parseSnapshotArgs(['PT', '--finish', 'PT-1', '--by', ' x '])
    assert.equal(parsed.finish, 'PT-1')
    assert.equal(parsed.by, 'x')
  })
})

test('finish: preserves CRLF bytes and accepts a Chinese --by value', async (t) => {
  const snapshot = makeSnapshot([makeTask('PT-1')])
  const bytes = `${JSON.stringify(snapshot, null, 2).replaceAll('\n', '\r\n')}\r\n`
  await withGitRepo(t, snapshot, async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const written = await invoke(repo, ['--finish', 'PT-1', '--by', '审核员甲', '--write'])
    assert.equal(written.code, 0, written.stderr + written.stdout)
    const raw = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    assert.equal(/(^|[^\r])\n/u.test(raw), false)
    assert.match(raw, /\r\n/u)
    const updated = JSON.parse(raw)
    assert.equal(updated.tasks[0].finish.by, '审核员甲')
    assert.equal(validateSnapshot(updated, { expectedKey: 'PT' }).ok, true)
  }, bytes)
})

test('finish: preserves an existing snapshot with no trailing newline', async (t) => {
  const snapshot = makeSnapshot([makeTask('PT-1')])
  const bytes = JSON.stringify(snapshot, null, 2)
  await withGitRepo(t, snapshot, async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const written = await invoke(repo, ['--finish', 'PT-1', '--by', 'a', '--write'])
    assert.equal(written.code, 0, written.stderr + written.stdout)
    const raw = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    assert.equal(raw.endsWith('\n'), false)
    assert.equal(raw.endsWith('}'), true)
    assert.equal(validateSnapshot(JSON.parse(raw), { expectedKey: 'PT' }).ok, true)
  }, bytes)
})

test('finish: two parallel Task branches finish independently and merge cleanly', async (t) => {
  await withGitRepo(t, makeSnapshot([
    makeTask('PT-1'),
    makeTask('PT-2'),
    makeTask('PT-3'),
  ]), async ({ repo, baseSha }) => {
    startTask(repo, 'task/PT-1-one', 'src/one.txt')
    assert.equal((await invoke(repo, ['--finish', 'PT-1', '--by', 'one', '--write'])).code, 0)
    commitSnapshot(repo)
    git(['checkout', '-q', '-b', 'task/PT-2-two', baseSha], repo)
    writeRepoFile(repo, 'src/two.txt', 'two\n')
    commitAll(repo, 'work two')
    assert.equal((await invoke(repo, ['--finish', 'PT-2', '--by', 'two', '--write'])).code, 0)
    commitSnapshot(repo)
    git(['checkout', '-q', 'task/PT-1-one'], repo)
    git(['merge', '--no-edit', 'task/PT-2-two'], repo)
    const merged = JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'))
    assert.equal(merged.tasks[0].finish.by, 'one')
    assert.equal(merged.tasks[1].finish.by, 'two')
    assert.equal(merged.tasks[2].finish, null)
    assert.equal(validateSnapshot(merged, { expectedKey: 'PT' }).ok, true)
  })
})

test('finish: rejects replacing a Finish that already exists in the base snapshot', async (t) => {
  const baseFinish = finishFor('PT-1', { at: '2026-12-26T11:00:00.000Z', by: 'base', headSha: 'b'.repeat(40) })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1', { finish: baseFinish })]), async ({ repo }) => {
    git(['checkout', '-q', '-b', 'task/PT-1-work'], repo)
    writeSnapshot(repo, makeSnapshot([makeTask('PT-1')]))
    writeRepoFile(repo, 'src/work.txt', 'work\n')
    commitAll(repo, 'clear finish and add work')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_base_already_finished')
    assert.ok(issue)
    assert.match(issue.message, /已有 Finish/u)
    assert.match(issue.message, /reopen/u)
    assert.equal(JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')).tasks[0].finish, null)
  })
})

async function flagCase(t, flag) {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    writeFileSync(join(repo, 'src/base.txt'), 'changed\n')
    git(['update-index', flag, 'src/base.txt'], repo)
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_index_flags')
    assert.ok(issue)
    assert.match(issue.message, /src\/base\.txt/u)
    assert.match(issue.message, new RegExp(flag === '--assume-unchanged' ? 'assume-unchanged' : 'skip-worktree', 'u'))
    assert.equal(JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')).tasks[0].finish, null)
  })
}

test('finish: rejects assume-unchanged and skip-worktree tracked files', async (t) => {
  await flagCase(t, '--assume-unchanged')
  await flagCase(t, '--skip-worktree')
})

test('finish: lists at most five flagged files and reports the total', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    for (let index = 0; index < 7; index += 1) writeRepoFile(repo, `src/flag-${index}.txt`, 'x\n')
    commitAll(repo, 'flag files')
    for (let index = 0; index < 7; index += 1) git(['update-index', '--assume-unchanged', `src/flag-${index}.txt`], repo)
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_index_flags')
    assert.ok(issue)
    assert.match(issue.message, /7 个/u)
    assert.match(issue.message, /src\/flag-4\.txt/u)
    assert.doesNotMatch(issue.message, /src\/flag-5\.txt/u)
  })
})

test('finish: rejects sparse-checkout worktrees with a reason', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const sparseInit = ['sparse-checkout', 'init', '--cone']
    git(sparseInit, repo)
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_sparse_checkout')
    assert.ok(issue)
    assert.match(issue.message, /稀疏检出/u)
    const committed = JSON.parse(git(['show', `HEAD:${SNAPSHOT_PATH}`], repo).stdout)
    assert.equal(committed.tasks[0].finish, null)
  })
})

test('finish: applies Task PR scope and high-sensitivity rules 15 and 16', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work', 'root.txt')
    for (const args of [['--finish', 'PT-1', '--by', 'session', '--write', '--json'], ['--finish', 'PT-1', '--by', 'session', '--json']]) {
      const result = await invoke(repo, args)
      assert.equal(result.code, 1)
      const issue = parse(result).errors.find((item) => item.code === 'finish_rule_15')
      assert.ok(issue)
      assert.match(issue.message, /^规则 15：/u)
      assert.match(issue.message, /root\.txt/u)
    }
    assert.equal(JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')).tasks[0].finish, null)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1', { scope: ['tools/'], sensitivity: 'low' })]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work', 'tools/example.txt')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_rule_16')
    assert.ok(issue)
    assert.match(issue.message, /^规则 16：/u)
    assert.match(issue.message, /tools\/example\.txt/u)
  })
})

test('finish: rechecks branch, HEAD, worktree and plan ref before writing', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const clock = () => {
      git(['checkout', '-q', '-b', 'task/PT-1-other'], repo)
      return CLOCK()
    }
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'], {}, { clock })
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_state_changed')
    assert.ok(issue)
    assert.match(issue.message, /当前分支/u)
    assert.match(issue.message, /重跑/u)
    assert.doesNotMatch(issue.message, /HEAD/u)
    assert.equal(JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')).tasks[0].finish, null)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const clock = () => {
      git(['commit', '--allow-empty', '-q', '-m', 'late'], repo)
      return CLOCK()
    }
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'], {}, { clock })
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_state_changed')
    assert.ok(issue)
    assert.match(issue.message, /HEAD/u)
    assert.doesNotMatch(issue.message, /当前分支/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const clock = () => {
      writeRepoFile(repo, 'late.txt', 'late\n')
      return CLOCK()
    }
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'], {}, { clock })
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_state_changed')
    assert.ok(issue)
    assert.match(issue.message, /工作区/u)
  })
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, baseSha }) => {
    startTask(repo, 'task/PT-1-work')
    const clock = () => {
      const tree = git(['rev-parse', `${baseSha}^{tree}`], repo).stdout.trim()
      const moved = git(['commit-tree', tree, '-p', baseSha, '-m', 'moved ref'], repo).stdout.trim()
      git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', moved], repo)
      return CLOCK()
    }
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'], {}, { clock })
    assert.equal(result.code, 1)
    const issue = parse(result).errors.find((item) => item.code === 'finish_state_changed')
    assert.ok(issue)
    assert.match(issue.message, /Plan 引用/u)
    assert.doesNotMatch(issue.message, /合并基/u)
  })
})

test('finish: works from a subdirectory and with hook GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE environment', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'], {
      GIT_DIR: '.git', GIT_INDEX_FILE: '.git/index', GIT_WORK_TREE: '.',
    }, { cwd: join(repo, 'src') })
    assert.equal(result.code, 0, result.stderr + result.stdout)
    const snapshot = JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'))
    assert.ok(snapshot.tasks[0].finish !== null)
  })
})

test('finish: writes only to a repository whose path ends with spaces, starts with a space, contains a newline or Chinese', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pt6d-finish-paths-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['sibling ', ' lead', 'a\nb', '中文 目录 ']) {
    const repo = join(root, name)
    initRepoAt(repo, makeSnapshot([makeTask('PT-1')]))
    startTask(repo, 'task/PT-1-work')
    const twinName = name.trim()
    const twin = twinName === name ? null : join(root, twinName)
    if (twin !== null) {
      initRepoAt(twin, makeSnapshot([makeTask('PT-1')]))
      startTask(twin, 'task/PT-1-work')
    }
    const twinBefore = twin === null ? null : readFileSync(join(twin, SNAPSHOT_PATH), 'utf8')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 0, `${JSON.stringify(name)}: ${result.stderr}${result.stdout}`)
    const snapshot = JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'))
    assert.ok(snapshot.tasks[0].finish !== null, JSON.stringify(name))
    if (twin !== null) {
      assert.equal(readFileSync(join(twin, SNAPSHOT_PATH), 'utf8'), twinBefore, JSON.stringify(name))
      assert.equal(JSON.parse(readFileSync(join(twin, SNAPSHOT_PATH), 'utf8')).tasks[0].finish, null)
    }
  }
})

test('finish: switching branch before any git call never writes to the wrong branch', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, baseSha }) => {
    startTask(repo, 'task/PT-1-work')
    const original = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    const shimDir = mkdtempSync(join(tmpdir(), 'pt6d-finish-git-'))
    t.after(() => rmSync(shimDir, { recursive: true, force: true }))
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: GIT_ENV }).stdout.trim()
    assert.ok(realGit.startsWith('/'), realGit)
    const counter = join(shimDir, 'count')
    const shim = join(shimDir, 'git')
    writeFileSync(shim, `#!/bin/sh
n=$(cat "$WRAP_COUNTER" 2>/dev/null || echo 0)
n=$((n + 1))
echo "$n" > "$WRAP_COUNTER"
if [ "$n" -eq "$WRAP_K" ]; then
  "$WRAP_REAL_GIT" -C "$WRAP_REPO" checkout -q -B task/PT-1-other "$WRAP_BASE" >/dev/null 2>&1
fi
exec "$WRAP_REAL_GIT" "$@"
`)
    chmodSync(shim, 0o755)
    const env = {
      PATH: `${shimDir}:${GIT_ENV.PATH}`,
      WRAP_COUNTER: counter,
      WRAP_REAL_GIT: realGit,
      WRAP_REPO: repo,
      WRAP_BASE: baseSha,
    }
    let covered = 0
    for (let k = 1; k <= 80; k += 1) {
      git(['checkout', '-q', 'task/PT-1-work'], repo)
      if (existsSync(join(repo, 'late.txt'))) rmSync(join(repo, 'late.txt'))
      writeFileSync(join(repo, SNAPSHOT_PATH), original)
      git(['reset', '--hard', '-q', 'HEAD'], repo)
      writeFileSync(counter, '0')
      const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'], {
        ...env, WRAP_K: String(k),
      })
      const calls = Number(readFileSync(counter, 'utf8'))
      if (calls < k) break
      covered = k
      assert.equal(result.code, 1, `k=${k}: ${result.stdout}`)
      assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), original, `k=${k}`)
      assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repo).stdout.trim(), 'task/PT-1-other')
      const other = JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'))
      assert.equal(other.tasks[0].finish, null, `k=${k}`)
    }
    assert.ok(covered >= 10, `covered ${covered}`)
  })
})

function writeManualFinish(repo, taskKey) {
  const path = join(repo, SNAPSHOT_PATH)
  const snapshot = JSON.parse(readFileSync(path, 'utf8'))
  const task = snapshot.tasks.find((entry) => entry.key === taskKey)
  if (task === undefined || task.finish !== null) return false
  const headSha = git(['rev-parse', 'HEAD'], repo).stdout.trim()
  const fields = { at: AT, by: 'session', headSha }
  task.finish = { ...fields, checksum: finishChecksum('PT', taskKey, fields) }
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`)
  return true
}

function commitParitySnapshot(repo, meta, taskKey, preOk) {
  if (!preOk && meta.writeFinish === false) return
  if (preOk || writeManualFinish(repo, taskKey)) commitSnapshot(repo)
}

function runParityCheck(repo, meta) {
  const headBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], repo).stdout.trim()
  const baseBranch = meta.baseBranch ?? 'plan/PT-tooling', baseRef = meta.baseRef ?? 'refs/remotes/origin/plan/PT-tooling'
  const baseSha = git(['rev-parse', '--verify', `${baseRef}^{commit}`], repo).stdout.trim(), taskHead = git(['rev-parse', 'HEAD'], repo).stdout.trim()
  const tree = git(['merge-tree', '--write-tree', baseSha, taskHead], repo).stdout.split('\n')[0].trim()
  const mergeCommit = git(['commit-tree', tree, '-p', baseSha, '-p', taskHead, '-m', 'ci merge'], repo).stdout.trim()
  return spawnSync(process.execPath, [join(ROOT, 'tools/plan/check.mjs'), '--root', repo, '--base', baseRef, '--head', mergeCommit, '--json'], {
    cwd: repo, encoding: 'utf8', timeout: 60_000,
    env: { ...GIT_ENV, GITHUB_EVENT_NAME: 'pull_request', [HEAD_REF_ENV]: headBranch, [BASE_REF_ENV]: baseBranch },
  })
}

function assertParityResult(name, expected, finish, preOk, check) {
  assert.ok(check.status === 0 || check.status === 1, `${name}: ${check.stderr}`)
  const payload = JSON.parse(check.stdout), prePayload = parse(finish), checkOk = check.status === 0
  assert.equal(preOk, checkOk, `${name}: finish ${finish.code} vs check ${check.status}\n${finish.stderr}${finish.stdout}\n${check.stderr}${check.stdout}`)
  assert.equal(checkOk, expected.ok, `${name}: ${check.stdout}`)
  if (expected.rule !== undefined) assert.ok(payload.errors.some((entry) => entry.rule === expected.rule), `${name}: ${check.stdout}`)
  if (expected.preCode !== undefined) assert.ok(prePayload.errors.some((entry) => entry.code === expected.preCode), `${name}: ${finish.stdout}`)
}

async function parityCase(t, name, snapshot, prepare, expected, options = {}) {
  await withGitRepo(t, snapshot, async ({ repo, baseSha }) => {
    const meta = await prepare(repo, baseSha)
    const taskKey = meta.taskKey ?? 'PT-1'
    const finish = await invoke(repo, ['--finish', taskKey, '--by', 'session', '--write', '--json']), preOk = finish.code === 0
    commitParitySnapshot(repo, meta, taskKey, preOk)
    const check = runParityCheck(repo, meta)
    assertParityResult(name, expected, finish, preOk, check)
  }, options.bytes ?? null)
}

test('finish: precheck parity with check.mjs for a good change and rules 6, 10, 11-21', async (t) => {
  await parityCase(t, 'good', makeSnapshot([makeTask('PT-1')]), async (repo) => { startTask(repo, 'task/PT-1-work'); return {} }, { ok: true })

  await parityCase(t, 'plan-advanced', makeSnapshot([makeTask('PT-1')]), async (repo, baseSha) => {
    startTask(repo, 'task/PT-1-work'); git(['checkout', '-q', '-b', 'plan-tip', baseSha], repo)
    writeRepoFile(repo, 'docs/unrelated.txt', 'other\n'); commitAll(repo, 'plan tip advance')
    git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', git(['rev-parse', 'HEAD'], repo).stdout.trim()], repo)
    git(['checkout', '-q', 'task/PT-1-work'], repo); return {}
  }, { ok: true })

  await parityCase(t, 'rule6', makeSnapshot([makeTask('PT-1')]), async (repo, baseSha) => {
    startTask(repo, 'task/PT-1-work')
    git(['update-ref', 'refs/remotes/origin/plan/ZZ-tooling', baseSha], repo); git(['update-ref', '-d', 'refs/remotes/origin/plan/PT-tooling'], repo)
    return { baseBranch: 'plan/ZZ-tooling', baseRef: 'refs/remotes/origin/plan/ZZ-tooling' }
  }, { ok: false, rule: 6, preCode: 'finish_plan_ref' })

  await parityCase(t, 'rule10', makeSnapshot([makeTask('PT-1')]), async (repo) => { startTask(repo, 'task/PT-1-work'); writeRepoFile(repo, '.plan/AG.lock.json', '{"schemaVersion":1}\n'); commitAll(repo, 'other snapshot'); return {} }, { ok: false, rule: 10 })

  await parityCase(t, 'rule11', makeSnapshot([makeTask('PT-1')]), async (repo) => { startTask(repo, 'task/PT-2-work'); return { taskKey: 'PT-2', writeFinish: false } }, { ok: false, rule: 11 })

  await parityCase(t, 'rule12', makeSnapshot([makeTask('PT-1')]), async (repo) => { startTask(repo, 'task/PT-1-work'); writeSnapshot(repo, makeSnapshot([makeTask('PT-1')])); commitSnapshot(repo); return {} }, { ok: false, rule: 12 }, { bytes: '{bad' })

  await parityCase(t, 'rule13', makeSnapshot([makeTask('PT-1')]), async (repo) => { startTask(repo, 'task/PT-1-work'); writeSnapshot(repo, makeSnapshot([makeTask('PT-1', { title: 'Tampered' })])); commitSnapshot(repo); return {} }, { ok: false, rule: 13, preCode: 'finish_snapshot_diff' })

  await parityCase(t, 'rule14', makeSnapshot([makeTask('PT-1', { finish: finishFor('PT-1') })]), async (repo) => { startTask(repo, 'task/PT-1-work'); return { writeFinish: false } }, { ok: false, rule: 14, preCode: 'finish_base_already_finished' })

  await parityCase(t, 'rule15', makeSnapshot([makeTask('PT-1')]), async (repo) => { startTask(repo, 'task/PT-1-work', 'root.txt'); return {} }, { ok: false, rule: 15, preCode: 'finish_rule_15' })

  await parityCase(t, 'rule16', makeSnapshot([makeTask('PT-1', { scope: ['tools/'], sensitivity: 'low' })]), async (repo) => { startTask(repo, 'task/PT-1-work', 'tools/example.txt'); return {} }, { ok: false, rule: 16, preCode: 'finish_rule_16' })

  await parityCase(t, 'rule17', makeSnapshot([makeTask('PT-1', { acceptance: ['done', 'npm run missing'] })]), async (repo) => { startTask(repo, 'task/PT-1-work'); return {} }, { ok: false, rule: 17 })

  await parityCase(t, 'rule18', makeSnapshot([makeTask('PT-1', { scope: ['.agents/', 'src/'], sensitivity: 'high', approval: APPROVED })]), async (repo) => {
    startTask(repo, 'task/PT-1-work'); writeRepoFile(repo, '.agents/skills/demo/SKILL.md', '# Demo\nRun `npm run missing`.\n'); commitAll(repo, 'skill'); return {}
  }, { ok: false, rule: 18 })

  await parityCase(t, 'rule19', makeSnapshot([makeTask('PT-1', { dimension: 'feature' })]), async (repo) => { startTask(repo, 'task/PT-1-work'); return {} }, { ok: false, rule: 19 })

  await parityCase(t, 'rule20', makeSnapshot([makeTask('PT-1', { dimension: 'naming' })]), async (repo) => { git(['checkout', '-q', '-b', 'task/PT-1-work'], repo); writeRepoFile(repo, 'src/base.txt', 'base\nbase\n'); commitAll(repo, 'naming change'); return {} }, { ok: false, rule: 20 })

  await parityCase(t, 'rule21', makeSnapshot([makeTask('PT-1')]), async (repo, baseSha) => {
    startTask(repo, 'task/PT-1-work')
    const finalTree = git(['rev-parse', 'HEAD^{tree}'], repo).stdout.trim()
    const listed = spawnSync('git', ['ls-tree', '-z', baseSha], { cwd: repo, encoding: 'buffer', env: GIT_ENV })
    assert.equal(listed.status, 0)
    const entries = listed.stdout.toString('latin1').split('\0').filter(Boolean).map((line) => {
      const tab = line.indexOf('\t')
      const [mode, type, oid] = line.slice(0, tab).split(' ')
      return [mode, type, oid, Buffer.from(line.slice(tab + 1), 'latin1')]
    })
    const badName = Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff]), Buffer.from('.txt')])
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, input: 'bad\n', encoding: 'utf8', env: GIT_ENV })
    assert.equal(blob.status, 0)
    const input = Buffer.concat([...entries, ['100644', 'blob', blob.stdout.trim(), badName]].flatMap(([mode, type, oid, name]) => [
      Buffer.from(`${mode} ${type} ${oid}\t`), name, Buffer.from([0]),
    ]))
    const badTree = spawnSync('git', ['mktree', '-z'], { cwd: repo, input, encoding: 'utf8', env: GIT_ENV })
    assert.equal(badTree.status, 0, badTree.stderr)
    const badBase = git(['commit-tree', badTree.stdout.trim(), '-p', baseSha, '-m', 'invalid path base'], repo).stdout.trim()
    git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', badBase], repo)
    const head = git(['commit-tree', finalTree, '-p', badBase, '-m', 'remove invalid path'], repo).stdout.trim()
    git(['update-ref', 'refs/heads/task/PT-1-work', head], repo)
    git(['reset', '--hard', '-q', 'HEAD'], repo)
    return {}
  }, { ok: false, rule: 21 })
})

test('finish: compares snapshot bytes with HEAD even when a clean filter hides worktree changes', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, root }) => {
    startTask(repo, 'task/PT-1-work')
    const path = join(repo, SNAPSHOT_PATH)
    const original = readFileSync(path, 'utf8')
    const originalCopy = join(root, 'original-snapshot.txt')
    writeFileSync(originalCopy, original)
    git(['config', 'filter.hide.clean', `cat ${originalCopy}`], repo)
    writeRepoFile(repo, '.git/info/attributes', '.plan/PT.lock.json filter=hide\n')
    const modified = original.replace('"title": "Finish plan"', '"title": "Finish plam"')
    assert.equal(modified.length, original.length)
    assert.notEqual(modified, original)
    writeFileSync(path, modified)
    assert.equal(git(['status', '--porcelain'], repo).stdout, '')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 1, result.stdout)
    const issue = parse(result).errors.find((item) => item.code === 'finish_snapshot_uncommitted')
    assert.ok(issue)
    assert.match(issue.message, /HEAD 提交不一致/u)
    assert.equal(readFileSync(path, 'utf8'), modified)
  })
})

test('finish: accepts core.autocrlf legal CRLF checkout and preserves it on write', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo }) => {
    startTask(repo, 'task/PT-1-work')
    git(['config', 'core.autocrlf', 'true'], repo)
    const path = join(repo, SNAPSHOT_PATH)
    rmSync(path)
    git(['checkout', '--', SNAPSHOT_PATH], repo)
    assert.ok(readFileSync(path, 'utf8').includes('\r\n'))
    assert.equal(git(['status', '--porcelain'], repo).stdout, '')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 0, result.stderr + result.stdout)
    const updated = readFileSync(path, 'utf8')
    assert.ok(updated.includes('\r\n'))
    assert.notEqual(JSON.parse(updated).tasks[0].finish, null)
  })
})

test('finish: compares against the merge base when another Task Finish and unrelated file landed on Plan tip', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1'), makeTask('PT-2')]), async ({ repo, baseSha }) => {
    git(['checkout', '-q', '-b', 'task/PT-2-two'], repo)
    writeRepoFile(repo, 'src/two.txt', 'two\n')
    commitAll(repo, 'work two')
    git(['checkout', '-q', '-b', 'plan-tip', baseSha], repo)
    writeSnapshot(repo, makeSnapshot([makeTask('PT-1', { finish: finishFor('PT-1') }), makeTask('PT-2')]))
    writeRepoFile(repo, 'docs/unrelated.txt', 'other\n')
    commitAll(repo, 'other Task Finish and unrelated file')
    const tip = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', tip], repo)
    git(['checkout', '-q', 'task/PT-2-two'], repo)
    const result = await invoke(repo, ['--finish', 'PT-2', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 0, result.stderr + result.stdout)
    const snapshot = JSON.parse(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'))
    assert.notEqual(snapshot.tasks.find((task) => task.key === 'PT-2').finish, null)
    assert.equal(snapshot.tasks.find((task) => task.key === 'PT-1').finish, null)
  })
})

test('finish: rejects the target Task already being finished on Plan tip', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, baseSha }) => {
    startTask(repo, 'task/PT-1-work')
    git(['checkout', '-q', '-b', 'plan-tip', baseSha], repo)
    writeSnapshot(repo, makeSnapshot([makeTask('PT-1', { finish: finishFor('PT-1') })]))
    commitAll(repo, 'finish at tip')
    const tip = git(['rev-parse', 'HEAD'], repo).stdout.trim()
    git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', tip], repo)
    git(['checkout', '-q', 'task/PT-1-work'], repo)
    const before = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'])
    assert.equal(result.code, 1, result.stdout)
    const issue = parse(result).errors.find((item) => item.code === 'finish_base_already_finished')
    assert.ok(issue); assert.match(issue.message, /Plan 引用 tip/u); assert.doesNotMatch(issue.message, /合并基/u)
    assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
  })
})

for (const [kind, raw] of [['malformed', '{bad'], ['structurally invalid', '{}']]) {
  test(`finish: rejects a ${kind} snapshot on Plan tip`, async (t) => {
    await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, baseSha }) => {
      startTask(repo, 'task/PT-1-work')
      git(['checkout', '-q', '-b', 'plan-tip', baseSha], repo)
      writeRepoFile(repo, SNAPSHOT_PATH, raw)
      commitAll(repo, 'invalid snapshot at tip')
      const tip = git(['rev-parse', 'HEAD'], repo).stdout.trim()
      git(['update-ref', 'refs/remotes/origin/plan/PT-tooling', tip], repo)
      git(['checkout', '-q', 'task/PT-1-work'], repo)
      const before = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
      for (const flags of [[], ['--write']]) {
        const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', ...flags, '--json'])
        assert.equal(result.code, 1, result.stderr + result.stdout)
        const issue = parse(result).errors.find((item) => item.code === 'finish_tip_snapshot_invalid')
        assert.ok(issue)
        assert.match(issue.message, /Plan 引用 tip 快照/u)
        assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
      }
    })
  })
}

test('finish: ignores a nonexistent GIT_DIR for shared reference and hot-file reads', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1', { scope: ['src/', 'docs/KNOWN_ISSUES.md'] })]), async ({ repo, root }) => {
    startTask(repo, 'task/PT-1-work')
    writeRepoFile(repo, 'docs/KNOWN_ISSUES.md', '# Known issues\n')
    commitAll(repo, 'hot doc')
    const result = spawnSync(process.execPath, [join(ROOT, 'tools/plan/cli.mjs'), 'snapshot', 'PT', '--finish', 'PT-1', '--by', 'session', '--write', '--json'], {
      cwd: repo, encoding: 'utf8', env: { ...GIT_ENV, GIT_DIR: join(root, 'missing-git-dir') },
    })
    assert.equal(result.status, 0, result.stderr + result.stdout)
    const payload = JSON.parse(result.stdout)
    assert.equal(payload.written, true); assert.equal(payload.warnings.some((warning) => warning.code === 'other_plans_unlistable'), false)
  })
})

test('finish: rejects a git root that is not an ancestor of the current directory', async (t) => {
  await withGitRepo(t, makeSnapshot([makeTask('PT-1')]), async ({ repo, root }) => {
    startTask(repo, 'task/PT-1-work')
    const outside = join(root, 'outside')
    mkdirSync(outside)
    const shimDir = mkdtempSync(join(tmpdir(), 'pt6d-finish-root-'))
    t.after(() => rmSync(shimDir, { recursive: true, force: true }))
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: GIT_ENV }).stdout.trim()
    const shim = join(shimDir, 'git')
    writeFileSync(shim, `#!/bin/sh
case " $* " in
  *" rev-parse --show-toplevel "*) printf '%s\\n' "$WRAP_OUTSIDE"; exit 0 ;;
esac
exec "$WRAP_REAL_GIT" "$@"
`)
    chmodSync(shim, 0o755)
    const before = readFileSync(join(repo, SNAPSHOT_PATH), 'utf8')
    const result = await invoke(repo, ['--finish', 'PT-1', '--by', 'session', '--write', '--json'], {
      PATH: `${shimDir}:${GIT_ENV.PATH}`, WRAP_OUTSIDE: outside, WRAP_REAL_GIT: realGit,
    })
    assert.equal(result.code, 1, result.stdout)
    const issue = parse(result).errors.find((item) => item.code === 'finish_git_root')
    assert.ok(issue)
    assert.match(issue.message, /不是当前目录的上级/u)
    assert.equal(readFileSync(join(repo, SNAPSHOT_PATH), 'utf8'), before)
  })
})
