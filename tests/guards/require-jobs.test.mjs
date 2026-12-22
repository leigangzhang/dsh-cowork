import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { requireJobs, runRequireJobs } from '../../scripts/ci/require-jobs.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const passed = {
  scope: 'success',
  static: 'success',
  unit: 'success',
  heavy: 'success',
  docsOnly: 'false',
  heavyRequired: 'required',
}

test('pr-gate passes when every needed job succeeded', () => {
  const verdict = requireJobs(passed)
  assert.equal(verdict.ok, true)
  assert.deepEqual(verdict.errors, [])
  assert.ok(verdict.lines.every((line) => line.startsWith('ok   ')))
})

test('only a scope-declared skip passes: docs-only skips unit, not-required skips heavy', () => {
  const docsOnly = requireJobs({
    ...passed,
    unit: 'skipped',
    heavy: 'skipped',
    docsOnly: 'true',
    heavyRequired: 'skip',
  })
  assert.equal(docsOnly.ok, true)
  assert.deepEqual(docsOnly.lines, [
    'ok   scope',
    'ok   static',
    'skip unit (not required)',
    'skip heavy (not required)',
  ])

  const heavyNotRequired = requireJobs({ ...passed, heavy: 'skipped', heavyRequired: 'skip' })
  assert.equal(heavyNotRequired.ok, true)
  assert.match(heavyNotRequired.lines.join('\n'), /skip heavy \(not required\)/)
})

test('a skipped unit without a docs-only scope, or a failed or cancelled job, is red', () => {
  for (const [name, overrides, pattern] of [
    ['unit', { unit: 'skipped', docsOnly: 'false' }, /unit: required but skipped/],
    ['unit', { unit: 'skipped' }, /unit: required but skipped/],
    ['scope', { scope: 'skipped' }, /scope: required but skipped/],
    ['static', { static: 'skipped' }, /static: required but skipped/],
    ['static', { static: 'failure' }, /static is failure/],
    ['unit', { unit: 'cancelled' }, /unit is cancelled/],
    ['heavy', { heavy: 'failure', heavyRequired: 'skip' }, /heavy is failure/],
    ['heavy', { heavy: 'success', heavyRequired: 'required' }, null],
  ]) {
    const verdict = requireJobs({ ...passed, ...overrides })
    if (pattern === null) assert.equal(verdict.ok, true, name)
    else {
      assert.equal(verdict.ok, false, name)
      assert.match(verdict.errors.join('\n'), pattern, name)
    }
  }
})

test('heavy required but skipped uses the shared required-but-skipped wording', () => {
  const verdict = requireJobs({ ...passed, heavy: 'skipped', heavyRequired: 'required' })
  assert.equal(verdict.ok, false)
  assert.deepEqual(verdict.errors, ['heavy: required but skipped — add the heavy label (same-repository PRs only)'])
  assert.match(verdict.lines.join('\n'), /::error::heavy: required but skipped — add the heavy label \(same-repository PRs only\)/)
})

test('an unknown heavy requirement or malformed result fails closed', () => {
  assert.equal(requireJobs({ ...passed, heavyRequired: 'maybe' }).ok, false)
  assert.match(requireJobs({ ...passed, heavyRequired: 'maybe' }).errors.join('\n'), /heavy requirement is maybe/)
  const malformed = requireJobs({ ...passed, unit: 'pass' })
  assert.equal(malformed.ok, false)
  assert.match(malformed.errors.join('\n'), /unit has unexpected result pass/)
})

test('the CLI maps the environment to exit codes and prints the heavy hint', () => {
  const env = {
    ...process.env,
    SCOPE: 'success',
    STATIC: 'success',
    UNIT: 'success',
    HEAVY: 'skipped',
    DOCS_ONLY: 'false',
    HEAVY_REQUIRED: 'required',
  }
  const red = spawnSync(process.execPath, ['scripts/ci/require-jobs.mjs'], { cwd: root, env, encoding: 'utf8' })
  assert.equal(red.status, 1)
  assert.match(red.stdout, /::error::heavy: required but skipped — add the heavy label \(same-repository PRs only\)/)

  const green = spawnSync(process.execPath, ['scripts/ci/require-jobs.mjs'], {
    cwd: root,
    env: { ...env, HEAVY: 'success' },
    encoding: 'utf8',
  })
  assert.equal(green.status, 0, green.stderr)
  assert.match(green.stdout, /^ok   heavy$/m)

  // Counterexample: the same CLI invocation without the docs-only flag must
  // reject a skipped unit.
  const skippedUnit = spawnSync(process.execPath, ['scripts/ci/require-jobs.mjs'], {
    cwd: root,
    env: { ...env, UNIT: 'skipped', HEAVY: 'success' },
    encoding: 'utf8',
  })
  assert.equal(skippedUnit.status, 1)
  assert.match(skippedUnit.stdout, /::error::unit: required but skipped/)
  assert.equal(runRequireJobs(['--help']), 0)
})

test('the CLI writes the unified pr-gate summary with the failed required-but-skipped verdict', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-pr-gate-summary-'))
  const summaryPath = join(dir, 'summary.md')
  try {
    const baseEnv = {
      ...process.env,
      SCOPE: 'success',
      STATIC: 'success',
      UNIT: 'success',
      HEAVY: 'skipped',
      DOCS_ONLY: 'false',
      HEAVY_REQUIRED: 'required',
      BASE_SHA: 'a'.repeat(40),
      HEAD_SHA: 'b'.repeat(40),
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_STEP_SUMMARY: summaryPath,
    }
    const red = spawnSync(process.execPath, ['scripts/ci/require-jobs.mjs'], { cwd: root, env: baseEnv, encoding: 'utf8' })
    assert.equal(red.status, 1)
    const summary = readFileSync(summaryPath, 'utf8')
    assert.match(summary, /^## Require all checks to pass$/mu)
    assert.match(summary, /^❌ failed — 1 job check\(s\) failed: heavy: required but skipped — add the heavy label \(same-repository PRs only\)$/mu)
    assert.match(summary, /^- base: aaaaaaaa$/mu)
    assert.match(summary, /^- head: bbbbbbbb$/mu)
    assert.match(summary, /^\| job \| result \| required\? \| verdict \| reason \|$/mu)
    assert.match(summary, /^\| heavy \| skipped \| required \| ❌ \| required but skipped \|$/mu)
    assert.match(summary, /^### Artifacts$/mu)
    assert.equal(existsSync(join(dir, 'unset.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
