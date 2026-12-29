import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { classifyPaths, decideHeavy, explainHeavy, formatScopeReport, isCoreOnlyPath, isDocsOnlyPath, runClassifier } from '../../scripts/ci/classify-change.mjs'
import { requireJobs } from '../../scripts/ci/require-jobs.mjs'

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
    '.agents/skills/dispatcher-sessions/assets/README.md',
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
    '.github/workflows/ci.yml',
    'AGENTS.md',
    'package.json',
    'package-lock.json',
    'cordis.patch.yml',
    '.agents/skills/dispatcher-sessions/scripts/dsh-orch.mjs',
    '.agents/skills/other/scripts/tool.mjs',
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

test('scope decides heavy and heavy_run from the event, branch, repository, label, and automation flag', () => {
  const base = {
    eventName: 'pull_request',
    docsOnly: false,
    coreOnly: false,
    headRef: 'agent/feature',
    sameRepo: 'true',
    heavyAuto: '',
    heavyLabel: 'false',
  }
  const decide = (overrides) => decideHeavy({ ...base, ...overrides })
  assert.deepEqual(decide({}), { heavy: 'required', heavyRun: true })
  assert.deepEqual(decide({ headRef: 'task/feature' }), { heavy: 'required', heavyRun: true })
  assert.deepEqual(decide({ headRef: 'sync/feature' }), { heavy: 'required', heavyRun: false })
  assert.deepEqual(decide({ headRef: 'snapshot/feature' }), { heavy: 'required', heavyRun: false })
  assert.deepEqual(decide({ headRef: 'plan/feature' }), { heavy: 'required', heavyRun: true })
  assert.deepEqual(decide({ heavyAuto: 'false' }), { heavy: 'required', heavyRun: false })
  assert.deepEqual(decide({ headRef: 'main' }), { heavy: 'required', heavyRun: false })
  assert.deepEqual(decide({ sameRepo: 'false' }), { heavy: 'required', heavyRun: false })
  assert.deepEqual(decide({ coreOnly: true }), { heavy: 'skip', heavyRun: false })
  assert.deepEqual(decide({ coreOnly: true, heavyLabel: 'true' }), { heavy: 'required', heavyRun: true })
  assert.deepEqual(decide({ coreOnly: true, heavyLabel: 'true', sameRepo: 'false' }), { heavy: 'required', heavyRun: false })
  assert.deepEqual(decide({ docsOnly: true, heavyLabel: 'true' }), { heavy: 'skip', heavyRun: false })
  assert.deepEqual(decide({ eventName: 'push', heavyLabel: 'true' }), { heavy: 'skip', heavyRun: false })
})

test('task and plan heads targeting main keep every automatic heavy counterexample blocked', () => {
  const base = {
    eventName: 'pull_request',
    docsOnly: false,
    coreOnly: false,
    baseRef: 'main',
    headRef: 'task/feature',
    sameRepo: 'true',
    heavyAuto: '',
    heavyLabel: 'false',
  }
  const decide = (overrides) => decideHeavy({ ...base, ...overrides })
  for (const headRef of ['task/feature', 'plan/feature']) {
    assert.deepEqual(decide({ headRef }), { heavy: 'required', heavyRun: true })
    assert.deepEqual(decide({ headRef, sameRepo: 'false' }), { heavy: 'required', heavyRun: false })
    assert.deepEqual(decide({ headRef, sameRepo: 'false', heavyLabel: 'true' }), { heavy: 'required', heavyRun: false })
    assert.deepEqual(decide({ headRef, heavyAuto: 'false' }), { heavy: 'required', heavyRun: false })
    assert.deepEqual(decide({ headRef, heavyAuto: 'false', heavyLabel: 'true' }), { heavy: 'required', heavyRun: true })
    assert.deepEqual(decide({ headRef, coreOnly: true }), { heavy: 'skip', heavyRun: false })
    assert.deepEqual(decide({ headRef, docsOnly: true, heavyLabel: 'true' }), { heavy: 'skip', heavyRun: false })
  }
  for (const headRef of ['sync/feature', 'snapshot/feature', 'tasks/x', 'planning/x', 'syncs/x', 'snapshots/x', 'feature/task/x', 'feature/plan/x']) {
    assert.deepEqual(decide({ headRef }), { heavy: 'required', heavyRun: false })
  }
})

test('the target branch decides whether pr-gate may accept a skipped heavy job', () => {
  const plan = {
    eventName: 'pull_request',
    sameRepo: 'true',
    baseRef: 'plan/RT-runtime',
    headRef: 'task/RT-8-plan-heavy',
  }
  const skip = { heavy: 'skip', heavyRun: false }
  const run = { heavy: 'required', heavyRun: true }
  const blocked = { heavy: 'required', heavyRun: false }
  const cases = [
    [{}, skip],
    [{ headRef: 'sync/RT-date' }, skip],
    [{ headRef: 'agent/feature', heavyAuto: 'false' }, skip],
    [{ headRef: 'plan/other' }, skip],
    [{ heavyLabel: 'true' }, run],
    [{ headRef: 'sync/RT-date', heavyLabel: 'true', heavyAuto: 'false' }, run],
    [{ baseRef: 'main', headRef: 'plan/RT-runtime' }, run],
    [{ baseRef: 'main', headRef: 'agent/feature' }, run],
    [{ baseRef: 'main', heavyAuto: 'false' }, blocked],
    [{ baseRef: 'main', headRef: 'sync/RT-date' }, blocked],
    [{ baseRef: undefined }, run],
    [{ baseRef: 'planning/feature' }, run],
    [{ baseRef: 'feature/plan/x' }, run],
    [{ sameRepo: undefined }, blocked],
    [{ sameRepo: 'false' }, blocked],
    [{ sameRepo: 'false', heavyLabel: 'true' }, blocked],
    [{ coreOnly: true, heavyLabel: 'true' }, run],
    [{ coreOnly: true, sameRepo: 'false' }, skip],
    [{ docsOnly: true, heavyLabel: 'true' }, skip],
  ]
  for (const [overrides, expected] of cases) {
    const decision = decideHeavy({ ...plan, ...overrides })
    assert.deepEqual(decision, expected, JSON.stringify(overrides))
    const jobs = {
      scope: 'success',
      static: 'success',
      unit: 'success',
      docsOnly: overrides.docsOnly ?? false,
      heavyRequired: decision.heavy,
      heavy: 'skipped',
    }
    assert.equal(requireJobs(jobs).ok, expected.heavy === 'skip')
    assert.equal(requireJobs({ ...jobs, heavy: 'failure' }).ok, false)
    assert.equal(requireJobs({ ...jobs, static: 'failure' }).ok, false)
    assert.equal(requireJobs({ ...jobs, unit: 'skipped' }).ok, overrides.docsOnly === true)
  }
})

test('scope decisions keep every skip counterexample blocked', () => {
  const base = {
    eventName: 'pull_request',
    docsOnly: false,
    coreOnly: false,
    headRef: 'agent/feature',
    sameRepo: 'true',
    heavyAuto: '',
    heavyLabel: 'false',
  }
  // A docs-only PR must skip heavy even when the label asks for it.
  assert.equal(decideHeavy({ ...base, docsOnly: true, heavyLabel: 'true' }).heavy, 'skip')
  // A core-only PR without the label must not run heavy automatically.
  assert.equal(decideHeavy({ ...base, coreOnly: true }).heavyRun, false)
  // A fork PR must never set heavy_run, label or not.
  assert.equal(decideHeavy({ ...base, sameRepo: 'false', heavyLabel: 'true' }).heavyRun, false)
  // Only an explicitly false HEAVY_AUTO disables the branch automation.
  assert.equal(decideHeavy({ ...base, heavyAuto: 'true' }).heavyRun, true)
  assert.equal(decideHeavy({ ...base, heavyAuto: 'false', heavyLabel: 'true' }).heavyRun, true)
})

test('classifier reads the changed paths from git and writes the Actions output', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cowork-classify-'))
  try {
    git(repo, ['init', '-q', '-b', 'main'])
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
    const result = runClassifier(['--base', docsBase, '--github-output'], { cwd: repo, outputFile, env: {} })
    assert.deepEqual(result, { docsOnly: true, coreOnly: true, paths: ['README.md', 'docs/a.md'], heavy: 'skip', heavyRun: false })
    assert.equal(await readFile(outputFile, 'utf8'), 'docs_only=true\ncore_only=true\nheavy=skip\nheavy_run=false\n')

    const coreBase = git(repo, ['rev-parse', 'HEAD']).trim()
    await rm(outputFile, { force: true })
    await mkdir(join(repo, 'src', 'domains'), { recursive: true })
    await writeFile(join(repo, 'src', 'domains', 'rule.ts'), 'export const rule = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'core'])
    const coreFile = join(repo, 'core-output')
    const coreResult = runClassifier(['--base', coreBase, '--github-output'], { cwd: repo, outputFile: coreFile, env: {} })
    assert.equal(coreResult.docsOnly, false)
    assert.equal(coreResult.coreOnly, true)
    assert.equal(coreResult.heavy, 'skip')
    assert.equal(await readFile(coreFile, 'utf8'), 'docs_only=false\ncore_only=true\nheavy=skip\nheavy_run=false\n')

    const labelBase = git(repo, ['rev-parse', 'HEAD']).trim()
    await rm(coreFile, { force: true })
    await writeFile(join(repo, 'src', 'domains', 'rule.ts'), 'export const rule = 2\n')
    git(repo, ['add', 'src/domains/rule.ts'])
    git(repo, ['commit', '-qm', 'core label'])
    const labelFile = join(repo, 'label-output')
    const labelResult = runClassifier(['--base', labelBase, '--github-output'], {
      cwd: repo,
      outputFile: labelFile,
      env: { EVENT_NAME: 'pull_request', HEAD_REF: 'agent/label', SAME_REPO: 'true', HEAVY_AUTO: '', HEAVY_LABEL: 'true' },
    })
    assert.equal(labelResult.heavy, 'required')
    assert.equal(labelResult.heavyRun, true)
    assert.equal(await readFile(labelFile, 'utf8'), 'docs_only=false\ncore_only=true\nheavy=required\nheavy_run=true\n')
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

test('scope decisions include a reason for every branch', () => {
  const base = {
    eventName: 'pull_request',
    docsOnly: false,
    coreOnly: false,
    headRef: 'agent/feature',
    sameRepo: 'true',
    heavyAuto: 'true',
    heavyLabel: 'false',
  }
  const cases = [
    [{}, 'required', 'code paths changed', true, 'same repo, agent/** branch, HEAVY_AUTO=true'],
    [{ headRef: 'task/feature' }, 'required', 'code paths changed', true, 'same repo, task/** branch, HEAVY_AUTO=true'],
    [{ headRef: 'sync/feature' }, 'required', 'code paths changed', false, 'head branch is not one of agent/**, task/**, plan/**'],
    [{ headRef: 'snapshot/feature' }, 'required', 'code paths changed', false, 'head branch is not one of agent/**, task/**, plan/**'],
    [{ headRef: 'plan/feature' }, 'required', 'code paths changed', true, 'same repo, plan/** branch, HEAVY_AUTO=true'],
    [{ headRef: 'plan/feature', heavyAuto: '' }, 'required', 'code paths changed', true, 'same repo, plan/** branch, HEAVY_AUTO unset'],
    [{ heavyLabel: 'true' }, 'required', 'heavy label present', true, 'heavy label present'],
    [{ heavyLabel: 'true', sameRepo: 'false' }, 'required', 'heavy label present', false, 'fork pull request'],
    [{ sameRepo: 'false' }, 'required', 'code paths changed', false, 'fork pull request'],
    [{ sameRepo: undefined }, 'required', 'code paths changed', false, 'not a pull request run (SAME_REPO unset)'],
    [{ heavyAuto: 'false' }, 'required', 'code paths changed', false, 'HEAVY_AUTO=false'],
    [{ heavyAuto: '' }, 'required', 'code paths changed', true, 'same repo, agent/** branch, HEAVY_AUTO unset'],
    [{ headRef: 'main' }, 'required', 'code paths changed', false, 'head branch is not one of agent/**, task/**, plan/**'],
    [{ headRef: 'tasks/x' }, 'required', 'code paths changed', false, 'head branch is not one of agent/**, task/**, plan/**'],
    [{ docsOnly: true }, 'skip', 'docs-only change', false, 'heavy is not required'],
    [{ coreOnly: true }, 'skip', 'core-only change without heavy label', false, 'heavy is not required'],
    [{ coreOnly: true, heavyLabel: 'true' }, 'required', 'heavy label present', true, 'heavy label present'],
    [{ eventName: 'push' }, 'skip', 'event is not pull_request', false, 'heavy is not required'],
    [{ eventName: 'push', heavyLabel: 'true', sameRepo: 'true', headRef: 'agent/x' }, 'skip', 'event is not pull_request', false, 'heavy is not required'],
  ]
  for (const [overrides, heavy, heavyReason, heavyRun, heavyRunReason] of cases) {
    assert.deepEqual(explainHeavy({ ...base, ...overrides }), {
      heavy,
      heavyRun,
      heavyReason,
      heavyRunReason,
    })
  }
})

test('scope report explains classification and only previews the first ten paths', () => {
  const decision = explainHeavy({
    eventName: 'pull_request',
    docsOnly: false,
    coreOnly: false,
    headRef: 'agent/feature',
    sameRepo: 'true',
    heavyAuto: 'true',
    heavyLabel: 'false',
  })
  const paths = Array.from({ length: 12 }, (_, index) => `src/app/file${String(index + 1).padStart(2, '0')}.ts`)
  const report = formatScopeReport({
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    result: { docsOnly: false, coreOnly: false, paths },
    decision,
  })
  assert.match(report, /^base=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa$/m)
  assert.match(report, /^head=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb$/m)
  assert.match(report, /^docs_only=false \(12 of 12 paths are code\)$/m)
  assert.match(report, /^core_only=false \(12 of 12 paths leave the core tier, e\.g\. src\/app\/file01\.ts\)$/m)
  assert.match(report, /^heavy=required \(code paths changed\)$/m)
  assert.match(report, /^heavy_run=true \(same repo, agent\/\*\* branch, HEAVY_AUTO=true\)$/m)
  assert.match(report, /^paths: 12 changed \(first 10\)$/m)
  assert.ok(report.includes('  - src/app/file10.ts'))
  assert.ok(!report.includes('src/app/file11.ts'))
  assert.ok(!report.includes('src/app/file12.ts'))

  const docsReport = formatScopeReport({
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    result: classifyPaths(['README.md', 'docs/a.md']),
    decision,
  })
  assert.match(docsReport, /^docs_only=true \(all 2 paths are docs\)$/m)
  assert.match(docsReport, /^core_only=true \(all 2 paths stay in the core tier\)$/m)
  const coreReport = formatScopeReport({
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    result: classifyPaths(['src/domains/rule.ts', 'package.json']),
    decision,
  })
  assert.match(coreReport, /^docs_only=false \(2 of 2 paths are code\)$/m)
  assert.match(coreReport, /^core_only=false \(1 of 2 paths leave the core tier, e\.g\. package\.json\)$/m)
  const emptyReport = formatScopeReport({
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    result: classifyPaths([]),
    decision,
  })
  assert.match(emptyReport, /^docs_only=false \(no changed paths\)$/m)
  assert.match(emptyReport, /^core_only=false \(no changed paths\)$/m)
})

test('classifier prints a path preview and writes the full list to GITHUB_STEP_SUMMARY', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cowork-classify-summary-'))
  const script = fileURLToPath(new URL('../../scripts/ci/classify-change.mjs', import.meta.url))
  try {
    git(repo, ['init', '-q', '-b', 'main'])
    git(repo, ['config', 'user.name', 'test'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    git(repo, ['config', 'gc.auto', '0'])
    git(repo, ['config', 'maintenance.auto', 'false'])
    await writeFile(join(repo, 'README.md'), 'one\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'base'])
    const baseSha = git(repo, ['rev-parse', 'HEAD']).trim()

    await mkdir(join(repo, 'src', 'app'), { recursive: true })
    for (let index = 1; index <= 12; index += 1) {
      const name = `file${String(index).padStart(2, '0')}.ts`
      await writeFile(join(repo, 'src', 'app', name), `export const value = ${String(index)}\n`)
    }
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'twelve code paths'])
    const headSha = git(repo, ['rev-parse', 'HEAD']).trim()

    const outputFile = join(repo, 'github-output')
    const summaryFile = join(repo, 'step-summary.md')
    const env = {
      ...process.env,
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      EVENT_NAME: 'pull_request',
      BASE_REF: 'main',
      HEAD_REF: 'agent/feature',
      SAME_REPO: 'true',
      HEAVY_AUTO: 'true',
      HEAVY_LABEL: 'false',
    }
    const args = [script, '--base', baseSha, '--head', headSha, '--github-output']
    const result = spawnSync(process.execPath, args, { cwd: repo, env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, new RegExp(`^base=${baseSha}$`, 'm'))
    assert.match(result.stdout, new RegExp(`^head=${headSha}$`, 'm'))
    assert.match(result.stdout, /^docs_only=false \(12 of 12 paths are code\)$/m)
    assert.match(result.stdout, /^core_only=false \(12 of 12 paths leave the core tier, e\.g\. src\/app\/file01\.ts\)$/m)
    assert.match(result.stdout, /^heavy=required \(code paths changed\)$/m)
    assert.match(result.stdout, /^heavy_run=true \(same repo, agent\/\*\* branch, HEAVY_AUTO=true\)$/m)
    assert.match(result.stdout, /^paths: 12 changed \(first 10\)$/m)
    assert.ok(result.stdout.includes('  - src/app/file10.ts'))
    assert.ok(!result.stdout.includes('src/app/file11.ts'))
    assert.ok(!result.stdout.includes('src/app/file12.ts'))
    assert.equal(await readFile(outputFile, 'utf8'), 'docs_only=false\ncore_only=false\nheavy=required\nheavy_run=true\n')
    const summary = await readFile(summaryFile, 'utf8')
    assert.match(summary, /^## Scope the change$/m)
    assert.match(summary, /^### Inputs$/m)
    assert.match(summary, /^<details><summary>Changed paths \(12\)<\/summary>$/m)
    assert.match(summary, /^### Artifacts$/m)
    assert.match(summary, /^\| docs_only \| false \| - \| 12 of 12 paths are code \|$/m)
    assert.match(summary, /^\| core_only \| false \| - \| 12 of 12 paths leave the core tier, e\.g\. .* \|$/m)
    assert.doesNotMatch(summary, /\| - \| false \(/u, 'the summary result column must not be repeated in the reason')
    assert.ok(summary.includes('src/app/file11.ts'))
    assert.ok(summary.includes('src/app/file12.ts'))

    await rm(summaryFile, { force: true })
    const envWithoutSummary = { ...env }
    delete envWithoutSummary.GITHUB_STEP_SUMMARY
    const withoutSummary = spawnSync(process.execPath, args, { cwd: repo, env: envWithoutSummary, encoding: 'utf8' })
    assert.equal(withoutSummary.status, 0, withoutSummary.stderr)
    assert.equal(existsSync(summaryFile), false, 'an unset GITHUB_STEP_SUMMARY must be skipped')

    const planEnv = { ...env, BASE_REF: 'plan/RT-runtime', HEAD_REF: 'sync/RT-date' }
    await rm(outputFile)
    const sync = spawnSync(process.execPath, args, { cwd: repo, env: planEnv, encoding: 'utf8' })
    assert.equal(sync.status, 0, sync.stderr)
    assert.match(sync.stdout, /^base_ref=plan\/RT-runtime$/m)
    assert.match(sync.stdout, /^heavy=skip \(plan target without heavy label\)$/m)
    assert.equal(await readFile(outputFile, 'utf8'), 'docs_only=false\ncore_only=false\nheavy=skip\nheavy_run=false\n')
    assert.match(await readFile(summaryFile, 'utf8'), /^- base_ref: plan\/RT-runtime$/m)

    const direct = spawnSync(process.execPath, [...args, '--base-ref', 'main'], {
      cwd: repo, env: planEnv, encoding: 'utf8',
    })
    assert.equal(direct.status, 0, direct.stderr)
    assert.match(direct.stdout, /^heavy=required \(code paths changed\)$/m)
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('classifier diffs base against the merge commit inside a depth-2 shallow clone', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'cowork-classify-shallow-'))
  const shallow = `${repo}-shallow`
  try {
    git(repo, ['init', '-q', '-b', 'main'])
    git(repo, ['config', 'user.name', 'test'])
    git(repo, ['config', 'user.email', 'test@example.com'])
    await writeFile(join(repo, 'README.md'), 'base\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'base'])
    const baseSha = git(repo, ['rev-parse', 'HEAD']).trim()

    git(repo, ['checkout', '-q', '-b', 'feature'])
    await mkdir(join(repo, 'src', 'app'), { recursive: true })
    await writeFile(join(repo, 'src', 'app', 'feature.ts'), 'export const feature = 1\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'feature one'])
    await writeFile(join(repo, 'src', 'app', 'feature.ts'), 'export const feature = 2\n')
    git(repo, ['add', '.'])
    git(repo, ['commit', '-qm', 'feature two'])
    const featureSha = git(repo, ['rev-parse', 'HEAD']).trim()

    git(repo, ['checkout', '-q', 'main'])
    git(repo, ['merge', '-q', '--no-ff', 'feature', '-m', 'merge feature'])
    const mergeSha = git(repo, ['rev-parse', 'HEAD']).trim()

    git(repo, ['clone', '-q', '--depth', '2', `file://${repo}`, shallow])
    assert.equal(git(shallow, ['rev-parse', '--is-shallow-repository']).trim(), 'true')
    assert.equal(git(shallow, ['rev-parse', 'HEAD']).trim(), mergeSha)
    // The old three-dot comparison needs a merge base that depth 2 omits.
    const old = spawnSync('git', ['diff', '--name-only', `${baseSha}...${featureSha}`], {
      cwd: shallow,
      encoding: 'utf8',
    })
    assert.notEqual(old.status, 0, 'three-dot diff must fail in the shallow checkout')

    const outputFile = join(shallow, 'github-output')
    const result = runClassifier(['--base', baseSha, '--head', featureSha, '--github-output'], {
      cwd: shallow,
      outputFile,
      env: {},
    })
    assert.deepEqual(result, {
      docsOnly: false,
      coreOnly: false,
      paths: ['src/app/feature.ts'],
      heavy: 'required',
      heavyRun: false,
    })
    assert.equal(await readFile(outputFile, 'utf8'), 'docs_only=false\ncore_only=false\nheavy=required\nheavy_run=false\n')
    const task = runClassifier(['--base', baseSha, '--head', featureSha], {
      cwd: shallow,
      env: { BASE_REF: 'plan/RT-runtime', HEAD_REF: 'task/feature', SAME_REPO: 'true' },
    })
    assert.equal(task.heavy, 'skip')
    assert.equal(task.heavyRun, false)
  } finally {
    await rm(repo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await rm(shallow, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
