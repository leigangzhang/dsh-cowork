import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { classifyPaths, isCoreOnlyPath, isDocsOnlyPath, runClassifier } from '../../scripts/ci/classify-change.mjs'

test('docs-only classification is limited to docs and README', () => {
  for (const path of ['docs/github-workflow.md', 'docs/plan/v0.2/design/flow.md', 'README.md']) {
    assert.equal(isDocsOnlyPath(path), true, path)
  }
  for (const path of ['AGENTS.md', '.agents/skills/code-review/SKILL.md', 'src/app/apply.ts', 'tests/guards/x.test.mjs']) {
    assert.equal(isDocsOnlyPath(path), false, path)
  }

  assert.deepEqual(classifyPaths(['docs/a.md', 'README.md']), {
    docsOnly: true,
    coreOnly: true,
    paths: ['docs/a.md', 'README.md'],
  })
  assert.equal(classifyPaths(['docs/a.md', 'src/a.ts']).docsOnly, false)
  assert.equal(classifyPaths([]).docsOnly, false, 'an empty diff must not skip the source lane')
  assert.deepEqual(classifyPaths(['docs/a.md', 'docs/a.md', '']), {
    docsOnly: true,
    coreOnly: true,
    paths: ['docs/a.md'],
  })
})

test('core-only classification excludes host wiring, manifests, and empty diffs', () => {
  for (const path of [
    'src/domains/routing/rule.ts',
    'src/store/artifact-store.ts',
    'tests/domains/routing.test.mjs',
    'tests/store/artifact-store.test.mjs',
    'docs/github-workflow.md',
    'README.md',
    '.agents/notes/proposed/process/example.md',
  ]) {
    assert.equal(isCoreOnlyPath(path), true, path)
  }
  for (const path of [
    'src/index.ts',
    'src/app/apply.ts',
    'src/client/panel.tsx',
    'src/dev/hooks-install.mjs',
    'src/panel/rail.ts',
    'src/platform/tool-model.ts',
    'src/tools/search.ts',
    'tests/guards/classify-change.test.mjs',
    'scripts/ci/classify-change.mjs',
    '.github/workflows/heavy.yml',
    'AGENTS.md',
    'package.json',
    'package-lock.json',
    'cordis.patch.yml',
  ]) {
    assert.equal(isCoreOnlyPath(path), false, path)
  }

  assert.equal(classifyPaths([]).coreOnly, false, 'an empty diff must not skip the heavy lane')
  assert.equal(classifyPaths(['src/domains/a.ts', 'tests/domains/a.test.mjs']).coreOnly, true)
  assert.equal(classifyPaths(['src/domains/a.ts', 'src/app/apply.ts']).coreOnly, false, 'host wiring leaves the tier')
  assert.equal(classifyPaths(['src/domains/a.ts', 'src/store/b.ts', 'docs/c.md']).docsOnly, false)
  assert.equal(classifyPaths(['package.json']).coreOnly, false, 'a manifest change is never core-only')
  assert.equal(classifyPaths(['package-lock.json']).coreOnly, false)
  assert.equal(classifyPaths(['cordis.patch.yml']).coreOnly, false)
  assert.equal(classifyPaths(['src/domains/a.ts', 'package.json']).coreOnly, false)
})

test('classifier reads the changed paths from git and writes the Actions output', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cowork-classify-'))
  try {
    git(repo, ['init', '-q'])
    git(repo, ['config', 'user.name', 'test'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'gc.auto', '0'])
    git(repo, ['config', 'maintenance.auto', 'false'])
    await writeFile(join(repo, 'README.md'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'one'])
    const docsBase = git(repo, ['rev-parse', 'HEAD']).trim()

    await writeFile(join(repo, 'README.md'), 'two\n')
    await mkdir(join(repo, 'docs'), { recursive: true })
    await writeFile(join(repo, 'docs', 'a.md'), 'docs\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'two'])

    const outputFile = join(repo, 'github-output')
    const result = runClassifier(['--base', docsBase, '--github-output'], { cwd: repo, outputFile })
    assert.deepEqual(result, { docsOnly: true, coreOnly: true, paths: ['README.md', 'docs/a.md'] })
    assert.equal(await readFile(outputFile, 'utf8'), 'docs_only=true\ncore_only=true\n')

    const coreBase = git(repo, ['rev-parse', 'HEAD']).trim()
    await rm(outputFile, { force: true })
    await mkdir(join(repo, 'src', 'domains'), { recursive: true })
    await writeFile(join(repo, 'src', 'domains', 'rule.ts'), 'export const rule = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'core'])
    const coreFile = join(repo, 'core-output')
    const coreResult = runClassifier(['--base', coreBase, '--github-output'], { cwd: repo, outputFile: coreFile })
    assert.equal(coreResult.docsOnly, false)
    assert.equal(coreResult.coreOnly, true)
    assert.equal(await readFile(coreFile, 'utf8'), 'docs_only=false\ncore_only=true\n')
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
