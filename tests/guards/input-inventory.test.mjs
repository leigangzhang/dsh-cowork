import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { iterFiles } from '../../tools/doc-gate-engine.mjs'
import { repositoryFiles, reuseKeyOf } from '../../tools/gates/record-lanes.mjs'
import { testFilesIn } from '../../scripts/lanes/test-coverage.mjs'
import * as project from '../../scripts/lanes/mutation/project.mjs'

/**
 * Every input inventory lists files through git before it reads anything.
 *
 * Generated artifacts (the Playwright `.output` directory, local baselines, a
 * gitignored fixture artifact) are never part of a reuse key, test discovery,
 * mutation selection, or the mutation copy. A tracked input that was selected
 * and then disappeared fails with its path instead of silently dropping out of
 * the digest.
 */
const exec = promisify(execFile)
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

async function git(cwd, ...args) {
  return exec('git', args, { cwd })
}

async function gitRepo(name, files) {
  const cwd = await mkdtemp(join(tmpdir(), `input-inventory-${name}-`))
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(join(cwd, rel, '..'), { recursive: true })
    await writeFile(join(cwd, rel), content)
  }
  await git(cwd, 'init', '-q', '-b', 'main')
  await git(cwd, 'add', '-A')
  await git(cwd, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base')
  return cwd
}

test('reuse key inventory ignores generated artifacts and survives their deletion', async () => {
  const cwd = await gitRepo('reuse', {
    '.gitignore': '.dsh-cowork/\nlib/\ntests/visual/.output/\ntests/visual/__screenshots__/\n',
    'inputs/data.txt': 'one\n',
  })
  try {
    await mkdir(join(cwd, 'tests/visual/.output'), { recursive: true })
    await mkdir(join(cwd, 'tests/visual/__screenshots__/shell.spec.ts'), { recursive: true })
    await writeFile(join(cwd, 'tests/visual/.output/.last-run.json'), '{"status":"passed"}\n')
    await writeFile(join(cwd, 'tests/visual/__screenshots__/shell.spec.ts/shell-darwin.png'), 'png\n')
    const gate = { id: 'test-unit', inputs: ['inputs/**', 'tests/**'], reuse: 'inputs' }
    const versions = { nodeVersion: 'v1', dshVersion: 'dsh1', modelVersion: null }
    const before = reuseKeyOf({ gate, cwd, versions })
    assert.equal(before.files, 1, 'ignored artifacts must not be listed as gate inputs')
    assert.ok(!repositoryFiles(cwd).some((path) => path.startsWith('tests/visual/')), 'repositoryFiles must skip ignored outputs and baselines')
    await rm(join(cwd, 'tests/visual/.output'), { recursive: true, force: true })
    await rm(join(cwd, 'tests/visual/__screenshots__'), { recursive: true, force: true })
    const after = reuseKeyOf({ gate, cwd, versions })
    assert.equal(after.files, before.files)
    assert.equal(after.key, before.key, 'deleting ignored artifacts must not change the reuse key')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('a selected tracked input missing from the worktree fails with its path', async () => {
  const cwd = await gitRepo('missing', {
    '.gitignore': '.dsh-cowork/\n',
    'inputs/data.txt': 'one\n',
  })
  try {
    await rm(join(cwd, 'inputs/data.txt'))
    const gate = { id: 'test-unit', inputs: ['inputs/**'], reuse: 'inputs' }
    assert.throws(
      () => reuseKeyOf({ gate, cwd, versions: { nodeVersion: 'v1', dshVersion: 'dsh1', modelVersion: null } }),
      (error) => error.message.includes('test-unit') && error.message.includes('inputs/data.txt'),
      'a missing selected input must name the gate and the path',
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('document gate inventory lists git files and fails on a missing selected input', async () => {
  const cwd = await gitRepo('docs', {
    '.gitignore': 'docs/generated.md\n',
    'docs/guide.md': '# Guide\n',
  })
  try {
    await writeFile(join(cwd, 'docs/generated.md'), '# Generated\n')
    assert.deepEqual(iterFiles(cwd, ['docs/**']).map(([rel]) => rel), ['docs/guide.md'])
    await rm(join(cwd, 'docs/guide.md'))
    assert.throws(
      () => iterFiles(cwd, ['docs/**']),
      /docs\/guide\.md/u,
      'a deleted tracked document must fail with its path',
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('unit test discovery ignores gitignored tests and fails on a missing tracked test', async () => {
  const cwd = await gitRepo('tests', {
    '.gitignore': 'tests/ignored.test.mjs\n',
    'tests/a.test.mjs': "import test from 'node:test'\n",
  })
  try {
    await writeFile(join(cwd, 'tests/ignored.test.mjs'), "import test from 'node:test'\n")
    assert.deepEqual(testFilesIn(join(cwd, 'tests')), [join(cwd, 'tests/a.test.mjs')])
    await rm(join(cwd, 'tests/a.test.mjs'))
    assert.throws(
      () => testFilesIn(join(cwd, 'tests')),
      /tests\/a\.test\.mjs/u,
      'a deleted tracked test must fail with its path',
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('mutation inventory and copy exclude generated artifacts and fail on a missing source', async () => {
  const cwd = await gitRepo('mutation', {
    '.gitignore': 'src/generated.ts\ntests/visual/.output/\ntests/visual/__screenshots__/\n',
    'src/a.ts': 'export const a = 1\n',
    'src/nested/b.ts': 'export const b = 1\n',
    'tests/keep.test.mjs': "import test from 'node:test'\n",
  })
  try {
    await writeFile(join(cwd, 'src/generated.ts'), 'export const generated = 1\n')
    await mkdir(join(cwd, 'tests/visual/.output'), { recursive: true })
    await mkdir(join(cwd, 'tests/visual/__screenshots__/shell.spec.ts'), { recursive: true })
    await writeFile(join(cwd, 'tests/visual/.output/.last-run.json'), '{}\n')
    await writeFile(join(cwd, 'tests/visual/__screenshots__/shell.spec.ts/shell-darwin.png'), 'png\n')
    assert.deepEqual(project.filesMatching(cwd, ['src/**']), ['src/a.ts', 'src/nested/b.ts'])
    const copyRoot = project.copyProject({ root: cwd })
    try {
      assert.equal(existsSync(join(copyRoot, 'src/a.ts')), true)
      assert.equal(existsSync(join(copyRoot, 'tests/keep.test.mjs')), true)
      assert.equal(existsSync(join(copyRoot, 'src/generated.ts')), false, 'generated source artifact was copied')
      assert.equal(existsSync(join(copyRoot, 'tests/visual/.output')), false, 'Playwright output directory was copied')
      assert.equal(existsSync(join(copyRoot, 'tests/visual/__screenshots__')), false, 'local baselines were copied')
    } finally {
      project.removeProjectCopy(copyRoot)
    }
    await rm(join(cwd, 'src/a.ts'))
    assert.throws(
      () => project.filesMatching(cwd, ['src/**']),
      /src\/a\.ts/u,
      'a deleted tracked source must fail with its path',
    )
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('git inventories and the guard self-test follow their -C directory under an inherited GIT_DIR', async () => {
  const target = await gitRepo('target', { 'docs/guide.md': '# Guide\n' })
  const decoy = await gitRepo('decoy', { 'docs/decoy.md': '# Decoy\n' })
  const env = { ...process.env, GIT_DIR: join(decoy, '.git') }
  try {
    const probe = [
      "import { gitListedFiles } from './scripts/lib/file-walk.mjs'",
      "import { iterFiles } from './tools/doc-gate-engine.mjs'",
      'const target = process.argv[1]',
      "process.stdout.write(JSON.stringify({ listed: gitListedFiles(target), docs: iterFiles(target, ['docs/**']).map(([rel]) => rel) }))",
    ].join('\n')
    const probeResult = await exec(process.execPath, ['--input-type=module', '-e', probe, target], { cwd: root, env })
    assert.deepEqual(JSON.parse(probeResult.stdout), {
      listed: ['docs/guide.md'],
      docs: ['docs/guide.md'],
    })
    await exec(process.execPath, ['--disable-warning=ExperimentalWarning', 'tools/check-invariants.mjs', '--self-test'], { cwd: root, env })
  } finally {
    await rm(target, { recursive: true, force: true })
    await rm(decoy, { recursive: true, force: true })
  }
})
