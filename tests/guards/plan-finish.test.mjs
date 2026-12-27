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

function initRepo(root, snapshot, bytes = null) {
  const repo = join(root, 'repo')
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
