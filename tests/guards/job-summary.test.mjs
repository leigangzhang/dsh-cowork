import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import {
  MAX_SUMMARY_BYTES,
  renderJobSummary,
  truncateJobSummary,
  writeJobSummary,
  writeSummaryFragment,
} from '../../scripts/lib/job-summary.mjs'
import {
  renderStaticSummary,
  renderUnitFragments,
  renderUnitSummary,
} from '../../scripts/lib/gate-summary-fragments.mjs'
import {
  renderBaseRecheckSummary,
} from '../../scripts/ci/base-recheck.mjs'
import { renderHeavyNightlySummary } from '../../scripts/ci/heavy-nightly-summary.mjs'
import { renderHeavySummary } from '../../scripts/ci/heavy-summary.mjs'
import {
  renderMutationCollectSummary,
  renderMutationPlanSummary,
  renderMutationShardSummary,
} from '../../scripts/ci/mutation-nightly-summary.mjs'
import { renderPrGateSummary } from '../../scripts/ci/require-jobs.mjs'
import { renderScopeSummary } from '../../scripts/ci/classify-change.mjs'
import { requireJobs } from '../../scripts/ci/require-jobs.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

const base = 'a'.repeat(40)
const head = 'b'.repeat(40)

function tempDir(prefix = 'cowork-job-summary-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

test('a budget fragment cannot follow a link installed after preflight', t => {
  const dir = tempDir()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'release.json')
  const environment = { DSH_SUMMARY_DIR: dir }
  for (const name of ['static-budget-warnings', 'unit-budget-warnings']) {
    symlinkSync(target, join(dir, name + '.json'))
    assert.throws(() => writeSummaryFragment(name, { job: 'static' }, { environment }), /output|fragment/)
    assert.equal(existsSync(target), false)
  }
  assert.throws(() => writeSummaryFragment('../wrong', {}, { environment }), /fragment/)
})

test('the shared summary format renders status, inputs, table, details, and artifacts', () => {
  const text = renderJobSummary({
    title: 'Sample job',
    status: 'failed',
    conclusion: 'one check failed',
    inputs: [{ label: 'event', value: 'pull_request' }, { label: 'head', value: 'b'.repeat(8) }],
    results: [{ check: 'a|b', result: 'failed', time: '1.2s', reason: 'line one\nline two' }],
    details: [{ summary: 'Full list', content: '- one\n- two' }],
    artifacts: ['sample-artifact'],
  })
  assert.match(text, /^## Sample job$/mu)
  assert.match(text, /^❌ failed — one check failed$/mu)
  assert.match(text, /^### Inputs$/mu)
  assert.match(text, /^- event: pull_request$/mu)
  assert.match(text, /^### Results$/mu)
  assert.match(text, /^\| check \| result \| time \| reason \|$/mu)
  assert.match(text, /^\| a\\\|b \| failed \| 1\.2s \| line one line two \|$/mu)
  assert.match(text, /^<details><summary>Full list<\/summary>$/mu)
  assert.match(text, /^- two$/mu)
  assert.match(text, /^<\/details>$/mu)
  assert.match(text, /^### Artifacts$/mu)
  assert.match(text, /^- `sample-artifact`$/mu)
  assert.equal(renderJobSummary({ title: 'Degraded', status: 'degraded', conclusion: 'partial' }).includes('⚠️ degraded — partial'), true)
  assert.throws(() => renderJobSummary({ title: 'Bad', status: 'ok', conclusion: 'x' }), /status must be/)
  assert.throws(() => renderJobSummary({ title: '', status: 'passed', conclusion: 'x' }), /needs a title/)
})

test('writeJobSummary skips silently when unset, preserves existing text, truncates at the limit, and never dumps environment secrets', () => {
  const dir = tempDir()
  const path = join(dir, 'summary.md')
  try {
    assert.equal(writeJobSummary('content', { environment: {} }), false)
    assert.equal(existsSync(path), false)

    writeFileSync(path, '# Existing\n')
    const content = renderScopeSummary({
      base,
      head,
      result: { docsOnly: false, coreOnly: false, paths: ['src/a.ts'] },
      decision: { heavy: 'required', heavyRun: true, heavyReason: 'code paths changed', heavyRunReason: 'same repo, agent/** branch, HEAVY_AUTO unset' },
      reasons: { docsOnly: '1 of 1 path are code', coreOnly: '1 of 1 path leave the core tier, e.g. src/a.ts' },
      inputs: { eventName: 'pull_request', headRef: 'agent/x', sameRepo: 'true', heavyAuto: '', heavyLabel: 'false' },
    })
    const environment = { GITHUB_STEP_SUMMARY: path, GH_TOKEN: 'ghp_secret_should_not_appear', RECHECK_LABEL_TOKEN: 'pat_secret' }
    assert.equal(writeJobSummary(content, { environment }), true)
    const written = readFileSync(path, 'utf8')
    assert.ok(written.startsWith('# Existing\n'))
    assert.match(written, /^## Scope the change$/mu)
    assert.ok(!written.includes('ghp_secret_should_not_appear'))
    assert.ok(!written.includes('pat_secret'))

    assert.equal(writeJobSummary('x'.repeat(MAX_SUMMARY_BYTES + 100), { path, environment }),
      true)
    const truncated = readFileSync(path, 'utf8')
    assert.ok(Buffer.byteLength(truncated) <= MAX_SUMMARY_BYTES)
    assert.match(truncated, /Summary truncated at 1 MiB/)
    const small = truncateJobSummary('abcdefghij'.repeat(100), 200)
    assert.ok(Buffer.byteLength(small) <= 200)
    assert.match(small, /Summary truncated/)
    const multibyte = truncateJobSummary('中文'.repeat(100), 120)
    assert.ok(Buffer.byteLength(multibyte) <= 120)
    assert.ok(multibyte.endsWith('\n'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scope summary lists the decision table, path count, and folded full path list', () => {
  const paths = Array.from({ length: 12 }, (_, index) => `src/app/file${String(index + 1).padStart(2, '0')}.ts`)
  const document = renderScopeSummary({
    base,
    head,
    result: { docsOnly: false, coreOnly: false, paths },
    decision: {
      heavy: 'required',
      heavyRun: false,
      heavyReason: 'code paths changed',
      heavyRunReason: 'fork pull request',
    },
    reasons: { docsOnly: 'false (12 of 12 paths are code)', coreOnly: 'false (12 of 12 paths leave the core tier, e.g. src/app/file01.ts)' },
    inputs: { eventName: 'pull_request', headRef: 'agent/feature', sameRepo: 'false', heavyAuto: '', heavyLabel: 'false' },
  })
  assert.match(document, /^## Scope the change$/mu)
  assert.match(document, /^✅ passed — heavy required \(code paths changed\); heavy_run=false \(fork pull request\)$/mu)
  assert.match(document, /^- changed paths: 12$/mu)
  assert.match(document, /^\| heavy_run \| false \| - \| fork pull request \|$/mu)
  assert.match(document, /^<details><summary>Changed paths \(12\)<\/summary>$/mu)
  assert.ok(document.includes('src/app/file12.ts'))
  assert.match(document, /^### Artifacts$/mu)
  assert.match(document, /^- none$/mu)
})

test('static summary includes the four gates and invariant-delta counts, and fails red', () => {
  const ledger = {
    mode: 'static',
    runId: 'run-1',
    identity: { baseSha: base, headSha: head },
    summary: { verdict: 'passed', totalMs: 1200 },
    gates: [
      { id: 'check-repo-rules', state: 'passed', durationMs: 800, command: { exitCode: 0 } },
      { id: 'check-rules-self-test', state: 'passed', durationMs: 300, command: { exitCode: 0 } },
      { id: 'check-invariant-delta', state: 'passed', durationMs: 50, command: { exitCode: 0 } },
      { id: 'check-typescript', state: 'passed', durationMs: 50, command: { exitCode: 0 } },
    ],
  }
  const positive = renderStaticSummary({
    ledger,
    invariantDelta: { affected: [{ id: 'INV-A-1' }], reportOnly: [{ id: 'INV-B-1' }, { id: 'INV-C-1' }] },
    event: 'pull_request',
  })
  assert.match(positive, /^## Run static checks$/mu)
  assert.match(positive, /^\| check-repo-rules \| passed \| 800ms \| exit 0 \|$/mu)
  assert.match(positive, /^\| invariant-delta affected \| 1 \|/mu)
  assert.match(positive, /^\| invariant-delta unchanged red \| 2 \|/mu)
  const negative = renderStaticSummary({
    ledger: {
      ...ledger,
      summary: { verdict: 'failed', totalMs: 900 },
      gates: [{ id: 'check-repo-rules', state: 'failed', durationMs: 900, command: { exitCode: 1 } }, { id: 'check-rules-self-test', state: 'skipped', durationMs: null, skipReason: 'needs check-repo-rules failed' }],
    },
    event: 'pull_request',
  })
  assert.match(negative, /^❌ failed — static aggregate failed: check-repo-rules/mu)
  assert.match(negative, /^\| check-repo-rules \| failed \| 900ms \| exit 1 \|$/mu)
})

test('unit summary carries coverage, owner map, module table, fallow gate, and fallow health report', () => {
  const unit = {
    ok: true,
    testFiles: 3,
    jobs: 2,
    durationMs: 1000,
    modules: [{
      module: 'src/app',
      files: 1,
      lines: { covered: 1, total: 1 },
      branches: { covered: 0, total: 0 },
      functions: { covered: 1, total: 1 },
    }],
    owner: { ok: true, files: 1, covered: 1, total: 1, failures: [] },
    base,
    head,
  }
  const codeHealth = {
    fallowGate: { ok: true, introduced: 0, exempted: 0, worsened: 0 },
    fallowHealth: { ok: true, decisionLine: '✓ 10 above threshold · 100 analyzed · maintainability 90 (0.1s)', score: '90 A', report: '## Health Score: 90 (A)\n' },
  }
  const positive = renderUnitSummary({ unit, codeHealth, event: 'pull_request' })
  assert.match(positive, /^## Run unit tests with coverage$/mu)
  assert.match(positive, /^\| test-unit \| passed \| 1\.0s \|/mu)
  assert.match(positive, /^\| owner map \| passed \| - \|/mu)
  assert.match(positive, /<details><summary>Coverage by src module<\/summary>/u)
  assert.match(positive, /^\| `src\/app` \| 1 \| 100\.00% \| 100\.00% \| 100\.00% \|$/mu)
  assert.match(positive, /^\| fallow-gate \| passed \| - \| 0 introduced \(0 tool-declared warnings\), 0 worsened \|$/mu)
  assert.match(positive, /^\| fallow health \| passed \| - \| .*; health score 90 A \|$/mu)
  assert.match(positive, /<details><summary>Fallow health report<\/summary>/u)
  assert.match(positive, /^## Health Score: 90 \(A\)$/mu)
  assert.match(positive, /^- `test-unit`$/mu)

  const negative = renderUnitSummary({
    unit: {
      ok: false,
      testFiles: 1,
      jobs: 1,
      errors: ['unit coverage failed for tests/a.test.mjs'],
      owner: { ok: false, files: 1, covered: 0, total: 1, failures: ['src/a.ts: no runtime coverage recorded; load it from a test'] },
      modules: [],
    },
    event: 'pull_request',
  })
  assert.match(negative, /^❌ failed — unit coverage:/mu)
  assert.match(negative, /^\| owner map \| failed \| - \| .*1 failure\(s\): src\/a\.ts: no runtime coverage/mu)
})

test('heavy summary shows reuse source, ten gates with blocking markers, key counts, result reasons, and folded gaps', () => {
  const result = {
    result: 'pass',
    reasons: [],
    base,
    head,
    currentMain: base,
    unitCoverage: { source: 'ci-run', runId: '424242', reason: 'CI unit coverage identity matches this merge commit' },
    coverageGaps: { available: true, text: 'changed uncovered lines:\n  none', truncated: false },
  }
  const commands = [
    { name: 'build', blocking: true, exitCode: 0, durationMs: 100, state: 'passed' },
    { name: 'test-e2e', blocking: true, exitCode: 0, durationMs: 200, state: 'passed', detail: 'PASS test-e2e (latest): 19 scenarios, 291 checks' },
    { name: 'test-browser', blocking: true, exitCode: 0, durationMs: 300, state: 'passed', detail: 'browser-panel: 25 scenarios, 76 named checks: 76 passed, 0 failed' },
    { name: 'test-visual', blocking: true, exitCode: 0, durationMs: 400, state: 'passed', detail: 'visual: 168 passed, 0 failed, 0 flaky, 0 skipped' },
    { name: 'coverage-gaps', blocking: false, exitCode: 0, durationMs: 10, state: 'passed' },
  ]
  const positive = renderHeavySummary({ result, ledger: { runId: 'run-1' }, commands, event: 'pull_request' })
  assert.match(positive, /^## Run host checks on the heavy runner$/mu)
  assert.match(positive, /^✅ passed — heavy result pass/mu)
  assert.match(positive, /^\| test-unit source \| reused \| - \| .*run 424242 \|$/mu)
  assert.match(positive, /^\| test-e2e \| passed \| 200ms \| blocking; exit 0; PASS test-e2e \(latest\): 19 scenarios, 291 checks \|$/mu)
  assert.match(positive, /^\| test-browser \| passed \| 300ms \| blocking; exit 0; browser-panel: 25 scenarios, 76 named checks/mu)
  assert.match(positive, /^\| test-visual \| passed \| 400ms \| blocking; exit 0; visual: 168 passed/mu)
  assert.match(positive, /^\| coverage-gaps \| passed \| 10ms \| observational; exit 0 \|$/mu)
  assert.match(positive, /^\| heavy-result \| pass \| - \| no blocking reasons \|$/mu)
  assert.match(positive, /<details><summary>Coverage gaps<\/summary>/u)
  assert.match(positive, /changed uncovered lines:/u)
  assert.match(positive, /^- `heavy-result`$/mu)

  const negative = renderHeavySummary({
    result: {
      ...result,
      result: 'fail',
      reasons: ['blocking command build exited 1'],
      unitCoverage: { source: 'local', runId: null, reason: 'CI unit diff SHA-256 does not match this job\'s diff' },
    },
    commands: [{ name: 'build', blocking: true, exitCode: 1, durationMs: 100, state: 'failed' }],
  })
  assert.match(negative, /^❌ failed — heavy result fail: blocking command build exited 1$/mu)
  assert.match(negative, /^\| test-unit source \| local \| - \| CI unit diff SHA-256/mu)
  assert.match(negative, /^\| heavy-result \| fail \| - \| blocking command build exited 1 \|$/mu)
})

test('pr-gate summary writes the required-but-skipped counterexample as a failed verdict row', () => {
  const passing = requireJobs({ scope: 'success', static: 'success', unit: 'success', heavy: 'success', docsOnly: 'false', heavyRequired: 'required' })
  const positive = renderPrGateSummary({
    input: { docsOnly: 'false', heavyRequired: 'required' },
    verdict: passing,
    event: 'pull_request',
    base,
    head,
  })
  assert.match(positive, /^## Require all checks to pass$/mu)
  assert.match(positive, /^✅ passed — all required jobs succeeded/mu)
  assert.match(positive, /^\| job \| result \| required\? \| verdict \| reason \|$/mu)
  assert.match(positive, /^\| heavy \| success \| required \| ✅ \| success \|$/mu)

  const skipped = requireJobs({ scope: 'success', static: 'success', unit: 'success', heavy: 'skipped', docsOnly: 'false', heavyRequired: 'required' })
  const negative = renderPrGateSummary({
    input: { docsOnly: 'false', heavyRequired: 'required' },
    verdict: skipped,
    event: 'pull_request',
    base,
    head,
  })
  assert.match(negative, /^❌ failed — 1 job check\(s\) failed: heavy: required but skipped — add the heavy label \(same-repository PRs only\)$/mu)
  assert.match(negative, /^\| heavy \| skipped \| required \| ❌ \| required but skipped \|$/mu)
  assert.match(negative, /^- base: aaaaaaaa$/mu)
  assert.match(negative, /^- head: bbbbbbbb$/mu)
})

test('base-recheck summary lists each PR title, draft skip, label outcome, and failure reason', () => {
  const positive = renderBaseRecheckSummary({
    label: 'recheck',
    outcome: {
      pulls: [
        { number: 12, title: 'Fix routing', action: 'relabeled', reason: 'label removed, label re-added' },
        { number: 13, title: 'Draft work', action: 'skipped-draft', reason: 'draft PR skipped' },
      ],
    },
    failures: [],
    event: 'push',
    base,
    head,
  })
  assert.match(positive, /^## Invalidate stale PR verdicts$/mu)
  assert.match(positive, /^✅ passed — processed 2 PR\(s\): relabeled 1, skipped 1 draft\(s\)$/mu)
  assert.match(positive, /^\| #12 Fix routing \| relabeled \| - \| label removed, label re-added \|$/mu)
  assert.match(positive, /^\| #13 Draft work \| skipped-draft \| - \| draft PR skipped \|$/mu)

  const negative = renderBaseRecheckSummary({
    label: 'recheck',
    outcome: {
      pulls: [{ number: 12, title: 'Fix routing', action: 'failed', reason: 'DELETE /repos/o/r/issues/12/labels/recheck failed (500)' }],
    },
    failures: [],
    event: 'push',
    base,
    head,
  })
  assert.match(negative, /^❌ failed — 1 failure\(s\): DELETE .* failed \(500\)$/mu)
  assert.match(negative, /^\| #12 Fix routing \| failed \| - \| DELETE/mu)
})

test('the unit summary accepts an outer title/artifacts and the CLI aggregates fragments into one heading', () => {
  const custom = renderUnitSummary({
    unit: { ok: true, testFiles: 1, jobs: 1, durationMs: 5, modules: [], owner: { ok: true, files: 1, covered: 1, total: 1, failures: [] } },
    title: 'Heavy job fallback',
    artifacts: [],
  })
  assert.match(custom, /^## Heavy job fallback$/mu)
  assert.match(custom, /^### Artifacts\n\n- none$/mu)

  const dir = tempDir()
  const fragmentDir = join(dir, 'fragments')
  const summaryPath = join(dir, 'summary.md')
  try {
    writeSummaryFragment('test-unit', {
      job: 'unit',
      unit: {
        ok: true,
        testFiles: 2,
        jobs: 1,
        durationMs: 10,
        modules: [],
        owner: { ok: true, files: 2, covered: 2, total: 2, failures: [] },
        base: 'a'.repeat(40),
        head: 'b'.repeat(40),
      },
    }, { environment: { DSH_SUMMARY_DIR: fragmentDir } })
    writeSummaryFragment('fallow-gate', {
      job: 'unit',
      fallowGate: { ok: true, introduced: 0, exempted: 0, worsened: 0, problems: [] },
    }, { environment: { DSH_SUMMARY_DIR: fragmentDir } })
    writeSummaryFragment('fallow-health', {
      job: 'unit',
      fallowHealth: { ok: true, decisionLine: '✓ 3 above threshold', score: '91 A', report: '## Health Score: 91 (A)\n' },
    }, { environment: { DSH_SUMMARY_DIR: fragmentDir } })
    const result = spawnSync(process.execPath, ['scripts/lib/job-summary.mjs', 'write-unit'], {
      cwd: join(import.meta.dirname, '..', '..'),
      env: withoutLaneEnvironment(process.env, {
        DSH_SUMMARY_DIR: fragmentDir,
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_EVENT_NAME: 'pull_request',
        BASE_SHA: 'a'.repeat(40),
        HEAD_SHA: 'b'.repeat(40),
      }),
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const summary = readFileSync(summaryPath, 'utf8')
    assert.equal((summary.split('<details>')[0].match(/^## /gmu) ?? []).length, 1, 'one job summary file must have one top-level heading')
    assert.equal((summary.match(/^## Run unit tests with coverage$/gmu) ?? []).length, 1)
    assert.match(summary, /^\| test-unit \| passed \|/mu)
    assert.match(summary, /^\| fallow-gate \| passed \|/mu)
    assert.match(summary, /^\| fallow health \| passed \|/mu)
    assert.match(summary, /<details><summary>Fallow health report<\/summary>/u)
    assert.match(summary, /^- `test-unit`$/mu)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unit fragments turn failed step outcomes and degraded code-health into non-pass summaries', () => {
  const missing = renderUnitFragments([], {
    environment: {
      UNIT_LANE_OUTCOME: 'failure',
      CODE_HEALTH_OUTCOME: 'failure',
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      HEAD_SHA: head,
    },
  })
  assert.match(missing, /^## Run unit tests with coverage$/mu)
  assert.match(missing, /^❌ failed —/mu)
  assert.match(missing, /unit lane step outcome failure; no test-unit fragment recorded/u)
  assert.match(missing, /code-health lane step outcome failure; no fallow-gate fragment recorded/u)
  assert.match(missing, /code-health lane step outcome failure; no fallow-health fragment recorded/u)

  const degraded = renderUnitFragments([
    {
      job: 'unit',
      unit: {
        ok: true,
        testFiles: 1,
        jobs: 1,
        durationMs: 10,
        modules: [],
        owner: { ok: true, files: 1, covered: 1, total: 1, failures: [] },
        base,
        head,
      },
    },
    {
      job: 'unit',
      fallowGate: { ok: true, degraded: true, problems: ['code-health: coverage/istanbul/coverage-final.json is missing; downgraded to a warning'] },
    },
    {
      job: 'unit',
      fallowHealth: { ok: true, decisionLine: '✓ 2 above threshold · maintainability 90', score: '90 A', report: '' },
    },
  ], {
    environment: { CODE_HEALTH_OUTCOME: 'success', GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: base, HEAD_SHA: head },
  })
  assert.match(degraded, /^⚠️ degraded — fallow gate: code-health: coverage\/istanbul\/coverage-final\.json is missing; downgraded to a warning$/mu)
  assert.match(degraded, /^\| fallow-gate \| degraded \| - \|/mu)
  assert.match(degraded, /^\| fallow health \| passed \| - \|/mu)
})

test('the unit summary CLI writes a failed summary when a step failed before any fragment', () => {
  const dir = tempDir()
  const fragmentDir = join(dir, 'fragments')
  const summaryPath = join(dir, 'summary.md')
  try {
    const result = spawnSync(process.execPath, ['scripts/lib/job-summary.mjs', 'write-unit'], {
      cwd: join(import.meta.dirname, '..', '..'),
      env: withoutLaneEnvironment(process.env, {
        DSH_SUMMARY_DIR: fragmentDir,
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_EVENT_NAME: 'pull_request',
        BASE_SHA: base,
        HEAD_SHA: head,
        UNIT_LANE_OUTCOME: 'failure',
        CODE_HEALTH_OUTCOME: 'skipped',
      }),
      encoding: 'utf8',
    })
    assert.equal(result.status, 0, result.stderr)
    const summary = readFileSync(summaryPath, 'utf8')
    assert.match(summary, /^❌ failed — unit coverage: unit lane step outcome failure; no test-unit fragment recorded$/mu)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('heavy nightly summary reports step outcomes, inputs, folded ledger gates, and artifacts', () => {
  const ledger = {
    mode: 'nightly',
    gates: [
      { id: 'check-typescript', state: 'passed', durationMs: 500, command: { exitCode: 0 } },
      { id: 'test-unit', state: 'passed', durationMs: 2500, command: { exitCode: 0 } },
      { id: 'test-visual', state: 'passed', durationMs: 4000, command: { exitCode: 0 } },
      {
        id: 'test-host-smoke-floor',
        state: 'reused',
        durationMs: 0,
        skipReason: 'floor == latest (dsh 0.2.1-rc.2); covered by test-host-smoke',
        reusedFrom: { runId: '99', headSha: 'a'.repeat(40), gateId: 'test-host-smoke' },
        command: { exitCode: 0 },
      },
      { id: 'test-host-smoke', state: 'failed', durationMs: 1500, command: { exitCode: 1 } },
    ],
  }
  const labels = {
    install: 'Install dependencies',
    visual_baselines: 'Prepare visual baselines',
    heavy: 'Run nightly mode',
  }
  const positive = renderHeavyNightlySummary({
    event: 'schedule',
    head,
    runId: '99',
    jobStatus: 'success',
    heavyOutcome: 'failure',
    steps: {
      install: { outcome: 'success' },
      visual_baselines: { outcome: 'success' },
      heavy: { outcome: 'failure' },
    },
    labels,
    ledger,
  })
  assert.match(positive, /^## Run the heavy nightly checks$/m)
  assert.match(positive, /^❌ failed — Run nightly mode \(failure\)$/m)
  assert.match(positive, /^- base: origin\/main$/m)
  assert.match(positive, /^\| Install dependencies \| success \|/m)
  assert.match(positive, /^\| Prepare visual baselines \| success \|/m)
  assert.match(positive, /<details><summary>Gates \(5\)<\/summary>/u)
  assert.match(positive, /\| test-unit \| passed \| 2\.5s \| exit 0 \|/u)
  assert.match(positive, /\| test-visual \| passed \| 4\.0s \| exit 0 \|/u)
  assert.match(positive, /\| test-host-smoke-floor \| reused \| 0ms \| floor == latest \(dsh 0\.2\.1-rc\.2\); covered by test-host-smoke \|/u)
  assert.match(positive, /\| test-host-smoke \| failed \| 1\.5s \| exit 1 \|/u)
  assert.match(positive, /^### Artifacts$/m)

  const passed = renderHeavyNightlySummary({
    head,
    jobStatus: 'success',
    heavyOutcome: 'success',
    steps: { install: { outcome: 'success' }, heavy: { outcome: 'success' } },
    labels,
  })
  assert.match(passed, /^✅ passed — all heavy nightly checks passed$/m)
  const failedJob = renderHeavyNightlySummary({
    head,
    jobStatus: 'failure',
    heavyOutcome: 'success',
    steps: { install: { outcome: 'failure' }, heavy: { outcome: 'success' } },
    labels,
  })
  assert.match(failedJob, /^❌ failed — Install dependencies \(failure\)$/m)
})

test('mutation plan summary marks a tolerated peer failure degraded and a required failure failed', () => {
  const labels = { stage: 'Prepare run worktree', peer: 'Prepare peer worktree', deliver: 'Prepare peer plan' }
  const plan = {
    shards: [
      { index: 0, files: ['a.ts'], mutants: [{}, {}], estimatedDurationMs: 60_000 },
      { index: 1, files: [], mutants: [{}], estimatedDurationMs: 30_000 },
    ],
  }
  const degraded = renderMutationPlanSummary({
    head,
    runId: '7',
    deadline: '2026-01-02T05:45:00.000Z',
    peerHost: 'macbook',
    localRepo: '/local/repo',
    shards: '2',
    steps: { stage: { outcome: 'success' }, peer: { outcome: 'failure' }, deliver: { outcome: 'success' } },
    labels,
    tolerated: ['peer'],
    runsOn: '["self-hosted","mutation","mutation-hub"]',
    shardPlan: plan,
  })
  assert.match(degraded, /^## Plan the mutation shards$/m)
  assert.match(degraded, /^⚠️ degraded — peer not ready for shards \(Prepare peer worktree failure\)$/m)
  assert.match(degraded, /^- deadline: 2026-01-02T05:45:00\.000Z$/m)
  assert.match(degraded, /^- peer: macbook$/m)
  assert.match(degraded, /^- local checkout: \/local\/repo$/m)
  assert.match(degraded, /<details><summary>Shard plan \(2 shards\)<\/summary>/u)
  assert.match(degraded, /<details><summary>Shard placement<\/summary>/u)

  const failed = renderMutationPlanSummary({
    head,
    steps: { stage: { outcome: 'failure' }, peer: { outcome: 'success' } },
    labels,
    tolerated: ['peer'],
    jobStatus: 'failure',
  })
  assert.match(failed, /^❌ failed — Prepare run worktree \(failure\)$/m)
})

test('mutation shard summary distinguishes complete, partial, failed, and missing metadata', () => {
  const labels = { copy: 'Checkout staged worktree', run: 'Run mutation mode' }
  const baseInput = {
    shard: 2,
    shards: 6,
    head,
    deadline: '2026-01-02T05:45:00.000Z',
    runner: 'macbook-mutation',
    planDelivery: 'success',
    steps: { copy: { outcome: 'success' }, run: { outcome: 'success' } },
    labels,
  }
  const passed = renderMutationShardSummary({ ...baseInput, meta: { exitCode: 0, runner: 'macbook-mutation' } })
  assert.match(passed, /^## Run mutation shard 2 of 6$/m)
  assert.match(passed, /^✅ passed — exit 0 on macbook-mutation$/m)
  assert.match(passed, /^\| shard ledger \| complete \|/m)

  const partial = renderMutationShardSummary({ ...baseInput, meta: { exitCode: 3, runner: 'macbook-mutation' } })
  assert.match(partial, /^⚠️ degraded — partial ledger at deadline/m)
  assert.match(partial, /^\| shard ledger \| partial \|/m)

  const failed = renderMutationShardSummary({
    ...baseInput,
    steps: { copy: { outcome: 'success' }, run: { outcome: 'failure' } },
    meta: { exitCode: 1, runner: 'macbook-mutation', reason: 'FAIL test:mutation: baseline' },
    logTail: 'last log line',
  })
  assert.match(failed, /^❌ failed — FAIL test:mutation: baseline$/m)
  assert.match(failed, /<details><summary>Shard log tail<\/summary>/u)
  assert.match(failed, /last log line/u)

  const missing = renderMutationShardSummary({
    ...baseInput,
    steps: { copy: { outcome: 'failure' } },
    meta: null,
  })
  assert.match(missing, /^❌ failed — Checkout staged worktree \(failure\)$/m)
  assert.match(missing, /^\| shard ledger \| missing \|/m)
})

test('mutation collect summary lists shard and gate rows, folds details, and degrades on peer sync', () => {
  const statuses = [
    { shard: 1, runner: 'r1', exitCode: 0, ledger: 'complete', mutants: 3, minutes: 1, failure: null },
    { shard: 2, runner: 'r2', exitCode: 1, ledger: 'missing', mutants: null, minutes: null, failure: 'shard 2/2: r2 exited 1' },
  ]
  const failed = renderMutationCollectSummary({
    head,
    runUrl: 'https://github.com/owner/repo/actions/runs/5',
    peer: 'macbook',
    shards: '2',
    planResult: 'success',
    planPeer: 'success',
    shardResult: 'failure',
    syncOutcome: 'success',
    mergeExit: '1',
    floorsOutcome: 'skipped',
    driftOutcome: 'skipped',
    driftCount: null,
    publishOutcome: 'skipped',
    statuses,
    failures: ['shard 2/2: r2 exited 1', 'merge: exit 1'],
    shardMarkdown: '| shard | runner |\n| 1 | r1 |',
    logs: { merge: 'merge tail', floors: '', drift: '' },
    runDropFiles: ['a.json', 'b.json'],
  })
  assert.match(failed, /^## Collect and publish the mutation results$/m)
  assert.match(failed, /^❌ failed — 2 failure\(s\): shard 2\/2: r2 exited 1; merge: exit 1$/m)
  assert.match(failed, /^\| plan job \| success \|/m)
  assert.match(failed, /^\| shard 1\/2 \| complete \| 1m \| r1 exit 0 \|$/m)
  assert.match(failed, /^\| merge \| failed \|/m)
  assert.match(failed, /<details><summary>Shard status<\/summary>/u)
  assert.match(failed, /<details><summary>merge log<\/summary>/u)
  assert.match(failed, /merge tail/u)
  assert.match(failed, /<details><summary>Run drop files \(2\)<\/summary>/u)

  const degraded = renderMutationCollectSummary({
    head,
    statuses: [],
    failures: [],
    syncOutcome: 'failure',
    planPeer: 'success',
    mergeExit: '0',
    floorsOutcome: 'success',
    driftOutcome: 'success',
    driftCount: 0,
    publishOutcome: 'success',
    planResult: 'success',
    shardResult: 'success',
  })
  assert.match(degraded, /^⚠️ degraded — night is green with a degraded peer \(peer cache sync: failure\)$/m)
  const green = renderMutationCollectSummary({
    head,
    statuses: [],
    failures: [],
    syncOutcome: 'success',
    planPeer: 'success',
    mergeExit: '0',
    floorsOutcome: 'success',
    driftOutcome: 'success',
    driftCount: 0,
    publishOutcome: 'success',
    planResult: 'success',
    shardResult: 'success',
  })
  assert.match(green, /^✅ passed — every shard completed/m)
})
