import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES } from '../../tools/gates/graph.mjs'
import { MODES } from '../../tools/gates/modes.mjs'
import { resolveAuditInvocation } from '../../tools/code-health/fallow-audit.mjs'
import { formatHealthLog, resolveHealthInvocation, runFallowHealth } from '../../tools/code-health/fallow-health.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

/**
 * The `code-health` lane and its two consumers.
 *
 * The gate graph schedules the local gate, which judges a report through
 * `tools/code-health/fallow-gate.mjs` exactly as `.github/workflows/ci.yml` does when
 * measured coverage exists; a missing coverage artifact degrades to a warning
 * instead of a static-estimate red. The negative control proves the local gate
 * and the CI assertion both exit 1 on one regression fixture. `npm run check:repo-rules`
 * separately proves the workflow evidence marker resolves to a gate in its
 * aggregate.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const base = 'a'.repeat(40)
const head = 'b'.repeat(40)

function finding(overrides = {}) {
  return {
    path: 'src/a.ts',
    name: 'a',
    line: 1,
    introduced: true,
    effective_severity: 'error',
    ...overrides,
  }
}

function audit(overrides = {}) {
  return {
    kind: 'audit',
    version: '3.43.0',
    base_ref: base,
    head_sha: head,
    attribution: { complexity_introduced: 0, complexity_worsened: 0 },
    complexity: { findings: [] },
    ...overrides,
  }
}

/** Write one audit fixture and return its path plus a cleanup hook. */
function fixture(report) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-code-health-'))
  const path = join(directory, 'audit.json')
  writeFileSync(path, JSON.stringify(report))
  return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

/** Write one audit report plus a measured-coverage stub for the local gate. */
function localFixture(report) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-code-health-local-'))
  const auditPath = join(directory, 'audit.json')
  const coveragePath = join(directory, 'coverage-final.json')
  writeFileSync(auditPath, JSON.stringify(report))
  writeFileSync(coveragePath, JSON.stringify({
    'src/a.ts': {
      statementMap: { '0': { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } },
      s: { '0': 1 },
      fnMap: {},
      f: {},
    },
  }))
  return { directory, auditPath, coveragePath, cleanup: () => rmSync(directory, { recursive: true, force: true }) }
}

/** An audit fixture whose report proves measured coverage was matched. */
function measuredAudit({ findings = [], introduced = 0, worsened = 0 } = {}) {
  return audit({
    attribution: { complexity_introduced: introduced, complexity_worsened: worsened },
    complexity: {
      findings,
      summary: { istanbul_files_matched: 1, istanbul_matched: 1 },
    },
  })
}

function childEnv(extra = {}) {
  return withoutLaneEnvironment(process.env, extra)
}

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, env: childEnv(), encoding: 'utf8' })
}

test('the gate graph schedules code-health as a blocking lane in quick, pr, and record', () => {
  const gate = GATES.find((entry) => entry.id === 'check-code-health')
  assert.ok(gate, 'the graph is missing the check-code-health gate')
  assert.equal(gate.allowFailure, false, 'the local code-health lane must block an aggregate')
  assert.equal(gate.reuse, 'never', 'the result depends on the base ref and must always rerun')
  assert.deepEqual(gate.args, ['run', 'check:code-health', '--', '--base', '{base}'])
  assert.ok(gate.inputs.includes('src/**'), 'source changes select the lane under --affected')
  assert.ok(gate.inputs.includes('tools/code-health/cli.mjs'), 'the lane hashes its own runner')
  assert.ok(gate.inputs.includes('tools/code-health/fallow-gate.mjs'), 'the lane hashes the shared judgement script')
  assert.ok(MODES.quick.includes('check-code-health'), 'pre-push quick must judge local code health')
  assert.ok(MODES.pr.includes('check-code-health'), 'pr must run the local gate')
  assert.ok(MODES.record.includes('check-code-health'), 'record runs the whole pr aggregate')
})

test('the local code-health gate exits 1 on an introduced complexity finding', () => {
  const report = localFixture(measuredAudit({ findings: [finding()], introduced: 1 }))
  try {
    const result = run('tools/code-health/cli.mjs', [
      '--audit', report.auditPath,
      '--coverage', report.coveragePath,
    ])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /introduced complexity finding src\/a\.ts:1 a has effective severity error/u)
  } finally {
    report.cleanup()
  }
})

test('the local code-health gate passes a clean measured report', () => {
  const report = localFixture(measuredAudit())
  try {
    const result = run('tools/code-health/cli.mjs', [
      '--audit', report.auditPath,
      '--coverage', report.coveragePath,
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /audit passed .*0 introduced complexity findings/u)
    assert.match(result.stdout, /with 1 measured coverage files/u)
  } finally {
    report.cleanup()
  }
})

test('the local code-health gate degrades to a warning when measured coverage is missing', () => {
  const report = localFixture(measuredAudit())
  try {
    const result = run('tools/code-health/cli.mjs', [
      '--audit', report.auditPath,
      '--coverage', join(report.directory, 'absent.json'),
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /is missing; local complexity judgement is downgraded to a warning/u)
    assert.match(result.stderr, /npm run test:unit/u)
    assert.doesNotMatch(result.stdout, /audit passed/u)
  } finally {
    report.cleanup()
  }
})

test('the report-only fallow-report script still exits 0 on a regression fixture', () => {
  const report = fixture(audit({
    attribution: { complexity_introduced: 2, complexity_worsened: 1 },
    complexity: { findings: [finding(), finding({ name: 'b', line: 2 })] },
  }))
  try {
    const result = run('tools/code-health/fallow-report.mjs', ['--audit', report.path])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /2 introduced, 1 worsened complexity findings/u)
    assert.match(result.stdout, /report-only/u)
  } finally {
    report.cleanup()
  }
})

test('the CI assertion exits 1 on the same regression fixture', () => {
  const report = fixture(audit({
    attribution: { complexity_introduced: 2, complexity_worsened: 1 },
    complexity: { findings: [finding(), finding({ name: 'b', line: 2 })] },
  }))
  try {
    const result = run('tools/code-health/fallow-gate.mjs', [
      '--audit', report.path,
      '--expect-base', base,
      '--expect-head', head,
      '--expect-version', '3.43.0',
    ])
    assert.equal(result.status, 1)
    assert.match(result.stderr, /introduced complexity finding src\/a\.ts:1 a has effective severity error/u)
    assert.match(result.stderr, /introduced complexity finding src\/a\.ts:2 b has effective severity error/u)
    assert.match(result.stderr, /complexity_worsened is 1, expected 0/u)
  } finally {
    report.cleanup()
  }
})


test('the local dev:fallow-audit wrapper mirrors the hosted coverage inputs', () => {
  const measured = resolveAuditInvocation({ args: ['--base', base], coverageExists: true, baselineExists: true })
  assert.deepEqual(measured.args, [
    '--base', base,
    '--coverage', 'coverage/istanbul/coverage-final.json',
    '--dupes-baseline', 'tools/fallow-dupes-baseline.json',
  ])
  assert.equal(measured.hint, null)

  const missing = resolveAuditInvocation({ args: ['--base', base], coverageExists: false, baselineExists: true })
  assert.deepEqual(missing.args, ['--base', base], 'without the artifact, the current static-estimate command is unchanged')
  assert.match(missing.hint, /run npm run test:unit/)

  const explicit = resolveAuditInvocation({
    args: ['--coverage', 'given.json', '--dupes-baseline', 'given-baseline.json'],
    coverageExists: true,
    baselineExists: true,
  })
  assert.deepEqual(explicit.args, ['--coverage', 'given.json', '--dupes-baseline', 'given-baseline.json'])
  assert.equal(explicit.hint, null)

  const scripts = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).scripts
  assert.equal(scripts['dev:fallow-audit'], 'node tools/code-health/fallow-audit.mjs', 'the npm script must route through the wrapper')
  assert.equal(
    scripts['dev:fallow-health'],
    'node tools/code-health/fallow-health.mjs --baseline tools/fallow-health-baseline.json',
    'dev:fallow-health must route through the concise output wrapper',
  )
})

test('the workflow surface names the code-health lane and its policy files', () => {
  const workflow = JSON.parse(readFileSync(resolve(root, 'tools/workflow.json'), 'utf8'))
  const surface = workflow.surfaces.find((entry) => entry.name === 'code-health')
  assert.ok(surface, 'tools/workflow.json is missing the code-health surface')
  assert.ok(surface.evidence.includes('gates:pr/check-code-health'), 'the surface must name the pr lane')
  for (const path of ['tools/code-health/fallow-audit.mjs', 'tools/code-health/fallow-health.mjs', 'tools/code-health/fallow-report.mjs', 'tools/code-health/fallow-gate.mjs', 'tools/code-health/fallow-script-support.mjs', '.fallowrc.jsonc']) {
    assert.ok(surface.patterns.includes(path), `the code-health surface must own ${path}`)
  }
})

/** A compact health report fixture with optional failing findings. */
function healthReport({ findings = [], remaining = findings.length, score = 91.5 } = {}) {
  return {
    kind: 'health',
    elapsed_ms: 130,
    findings,
    summary: {
      functions_above_threshold: 178,
      functions_analyzed: 24647,
      average_maintainability: 90.6,
      baseline_staleness: {
        baseline_entries: 229,
        matched_entries: 226,
        stale_entries: 3,
        current_findings: 178,
        remaining_findings: remaining,
      },
    },
    health_score: {
      score,
      grade: 'A',
      penalties: { unit_size: 5.2, coupling: 2.4, hotspots: 0.9, dead_files: 0 },
    },
    gate_outcomes: {
      'health-findings': { status: remaining > 0 ? 'fail' : 'pass', enforced: true },
    },
  }
}

function healthFinding(overrides = {}) {
  return {
    path: 'src/a.ts',
    name: 'a',
    line: 3,
    severity: 'high',
    effective_severity: 'error',
    cyclomatic: 12,
    cognitive: 9,
    line_count: 30,
    crap: 43.1,
    exceeded: 'crap',
    coverage_tier: 'partial',
    coverage_source: 'estimated',
    ...overrides,
  }
}

test('fallow health resolves native terminal output and concise summary mode', () => {
  assert.deepEqual(resolveHealthInvocation({ args: ['--baseline', 'b.json'], environment: {} }), {
    mode: 'terminal',
    args: ['--baseline', 'b.json'],
    jsonArgs: null,
    markdownArgs: null,
    summaryPath: null,
  })
  const summary = resolveHealthInvocation({
    args: ['--baseline', 'b.json'],
    environment: { GITHUB_STEP_SUMMARY: '/tmp/summary.md' },
  })
  assert.equal(summary.mode, 'summary')
  assert.deepEqual(summary.jsonArgs, ['--baseline', 'b.json', '--format', 'json', '--quiet'])
  assert.deepEqual(summary.markdownArgs, ['--baseline', 'b.json', '--format', 'markdown', '--quiet'])
  assert.equal(summary.summaryPath, '/tmp/summary.md')
})

test('concise health log keeps score, baseline, decision, and every failing finding', () => {
  const clean = formatHealthLog(healthReport(), { baselinePath: 'tools/fallow-health-baseline.json' })
  assert.match(clean, /^● Health score: 92 A$/mu)
  assert.match(clean, /^  Deductions: unit size -5\.2 · coupling -2\.4 · hotspots -0\.9$/mu)
  assert.match(clean, /^Baseline comparison \(tools\/fallow-health-baseline\.json\): 229 entries, 226 matched, 3 stale, 178 current findings, 0 remaining$/mu)
  assert.match(clean, /^✓ 178 above threshold · 24647 analyzed · maintainability 90\.6 \(0\.13s\)$/mu)
  assert.doesNotMatch(clean, /File health scores|Refactoring targets|Findings \(/u)

  const failed = formatHealthLog(healthReport({
    findings: [healthFinding(), healthFinding({ path: 'src/b.ts', name: 'b', line: 9 })],
    remaining: 2,
  }), { baselinePath: 'b.json' })
  assert.match(failed, /^✗ 178 above threshold/mu)
  assert.match(failed, /^Findings \(2\):$/mu)
  assert.ok(failed.includes('src/a.ts:3 a [high/error]'))
  assert.ok(failed.includes('src/b.ts:9 b [high/error]'))
  assert.ok(failed.includes('CRAP=43.1'))
  assert.ok(failed.includes('coverage=partial/estimated'))
})

test('fallow health wrapper keeps fallow exit codes and writes the full summary only in CI mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fallow-health-'))
  const summaryPath = join(dir, 'summary.md')
  try {
    const calls = []
    const spawn = (command, args) => {
      calls.push(args)
      if (args.includes('--format') && args.includes('json')) {
        return { status: 1, stdout: JSON.stringify(healthReport({ findings: [healthFinding()], remaining: 1 })), stderr: '' }
      }
      return { status: 1, stdout: '## Health Score: 92 (A)\n\n### File Health Scores\n', stderr: '' }
    }
    const stdout = []
    const status = runFallowHealth({
      args: ['--baseline', 'b.json'],
      environment: { GITHUB_STEP_SUMMARY: summaryPath },
      spawn,
      appendFile: writeFileSync,
      stdout: (text) => stdout.push(text),
      stderr: () => {},
    })
    assert.equal(status, 1, 'wrapper must return fallow exit code 1')
    assert.match(stdout.join(''), /✗ 178 above threshold/u)
    assert.match(stdout.join(''), /Findings \(1\)/u)
    assert.equal(calls.length, 2)
    const summary = readFileSync(summaryPath, 'utf8')
    assert.match(summary, /^## Run unit tests with coverage$/mu)
    assert.match(summary, /^\| fallow health \| failed \|/mu)
    assert.match(summary, /<details><summary>Fallow health report<\/summary>/u)
    assert.match(summary, /^## Health Score: 92 \(A\)$/mu)
    assert.match(summary, /^### File Health Scores$/mu)

    const localStatus = runFallowHealth({
      args: ['--baseline', 'b.json'],
      environment: {},
      spawn: (command, args, options) => {
        assert.equal(options.stdio, 'inherit')
        return { status: 7, stdout: '', stderr: '' }
      },
    })
    assert.equal(localStatus, 7, 'terminal mode must pass the native status through')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the fallow health CLI wrapper fails when fallow fails', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fallow-health-cli-'))
  const summaryPath = join(dir, 'summary.md')
  const baselinePath = join(dir, 'baseline.json')
  try {
    writeFileSync(baselinePath, JSON.stringify({ kind: 'health', finding_counts: {} }))
    const result = spawnSync(
      process.execPath,
      ['tools/code-health/fallow-health.mjs', '--baseline', baselinePath],
      {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: childEnv({ GITHUB_STEP_SUMMARY: summaryPath }),
      },
    )
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stdout, /^✗ \d+ above threshold/mu)
    assert.match(result.stdout, /^Findings \(\d+\):$/mu)
    assert.ok(result.stdout.includes('src/'), 'failing findings must be printed in full')
    const summary = readFileSync(summaryPath, 'utf8')
    assert.match(summary, /^## Run unit tests with coverage$/mu)
    assert.match(summary, /<details><summary>Fallow health report<\/summary>/u)
    assert.match(summary, /^## Health Score:/mu)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fallow-gate writes a unified unit-job summary for pass and fail verdicts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fallow-summary-'))
  try {
    const passing = join(dir, 'passing.json')
    const failing = join(dir, 'failing.json')
    const passSummary = join(dir, 'pass-summary.md')
    const failSummary = join(dir, 'fail-summary.md')
    writeFileSync(passing, JSON.stringify(measuredAudit({
      findings: [finding({ effective_severity: 'warn', gate_exemption: 'test-file' })],
      introduced: 1,
      worsened: 0,
    })))
    writeFileSync(failing, JSON.stringify(measuredAudit({
      findings: [finding(), finding({ name: 'b', line: 2 })],
      introduced: 2,
      worsened: 1,
    })))
    const env = childEnv({
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      HEAD_SHA: head,
    })
    const ok = spawnSync(process.execPath, [
      'tools/code-health/fallow-gate.mjs', '--audit', passing,
      '--expect-version', '3.43.0', '--expect-base', base, '--expect-head', head,
    ], { cwd: root, env: { ...env, GITHUB_STEP_SUMMARY: passSummary }, encoding: 'utf8' })
    assert.equal(ok.status, 0, ok.stderr)
    const pass = readFileSync(passSummary, 'utf8')
    assert.match(pass, /^## Run unit tests with coverage$/mu)
    assert.match(pass, /^\| fallow-gate \| passed \| - \| 1 introduced \(1 tool-declared warnings\), 0 worsened \|$/mu)

    const blocked = spawnSync(process.execPath, [
      'tools/code-health/fallow-gate.mjs', '--audit', failing,
      '--expect-version', '3.43.0', '--expect-base', base, '--expect-head', head,
    ], { cwd: root, env: { ...env, GITHUB_STEP_SUMMARY: failSummary }, encoding: 'utf8' })
    assert.equal(blocked.status, 1)
    const fail = readFileSync(failSummary, 'utf8')
    assert.match(fail, /^❌ failed — fallow gate:/mu)
    assert.match(fail, /^\| fallow-gate \| failed \| - \| .*introduced complexity finding src\/a\.ts:1 a/mu)
    assert.match(fail, /^- base: aaaaaaaa$/mu)
    assert.match(fail, /^- head: bbbbbbbb$/mu)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fallow health ignores an unenforced gate failure, keeps exit and summary consistent, and prints JSON-path stderr', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fallow-health-verdict-'))
  try {
    const makeEnv = (name) => ({
      GITHUB_STEP_SUMMARY: join(dir, `${name}.md`),
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      HEAD_SHA: head,
    })
    const stderrLines = []
    const unenforced = healthReport({ findings: [healthFinding()], remaining: 1 })
    unenforced.gate_outcomes = { 'health-findings': { status: 'fail', enforced: false } }
    const softStatus = runFallowHealth({
      args: ['--baseline', 'b.json'],
      environment: makeEnv('soft'),
      spawn: (command, args) => {
        if (args.includes('--format') && args.includes('json')) {
          return { status: 0, stdout: JSON.stringify(unenforced), stderr: 'audit note\n' }
        }
        return { status: 0, stdout: '## Health Score: 92 (A)\n', stderr: '' }
      },
      stdout: () => {},
      stderr: (text) => stderrLines.push(text),
    })
    assert.equal(softStatus, 0)
    assert.match(stderrLines.join(''), /audit note/)
    const softSummary = readFileSync(makeEnv('soft').GITHUB_STEP_SUMMARY, 'utf8')
    assert.match(softSummary, /^✅ passed — fallow health:/mu)
    assert.match(softSummary, /^\| fallow health \| passed \|/mu)

    const failedStatus = runFallowHealth({
      args: ['--baseline', 'b.json'],
      environment: makeEnv('failed'),
      spawn: (command, args) => {
        if (args.includes('--format') && args.includes('json')) {
          return { status: 0, stdout: JSON.stringify(healthReport({ findings: [healthFinding()], remaining: 1 })), stderr: '' }
        }
        return { status: 0, stdout: '## Health Score: 92 (A)\n', stderr: '' }
      },
      stdout: () => {},
      stderr: () => {},
    })
    assert.equal(failedStatus, 1, 'a failed summary must return a non-zero exit code even when fallow exited zero')
    const failedSummary = readFileSync(makeEnv('failed').GITHUB_STEP_SUMMARY, 'utf8')
    assert.match(failedSummary, /^❌ failed — fallow health:/mu)
    assert.match(failedSummary, /^\| fallow health \| failed \|/mu)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('code-health writes degraded and exception fragments for the unit summary aggregator', () => {
  const report = localFixture(measuredAudit())
  const dir = mkdtempSync(join(tmpdir(), 'cowork-code-health-fragment-'))
  try {
    const env = childEnv({
      DSH_SUMMARY_DIR: join(dir, 'fragments'),
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      HEAD_SHA: head,
    })
    const degraded = spawnSync(process.execPath, [
      'tools/code-health/cli.mjs',
      '--audit', report.auditPath,
      '--coverage', join(report.directory, 'absent.json'),
    ], { cwd: root, env, encoding: 'utf8' })
    assert.equal(degraded.status, 0, degraded.stderr)
    const gateFragment = JSON.parse(readFileSync(join(dir, 'fragments', 'fallow-gate.json'), 'utf8'))
    assert.equal(gateFragment.job, 'unit')
    assert.equal(gateFragment.fallowGate.ok, true)
    assert.equal(gateFragment.fallowGate.degraded, true)
    assert.match(gateFragment.fallowGate.problems[0], /is missing; local complexity judgement is downgraded/u)

    const thrown = spawnSync(process.execPath, [
      'tools/code-health/cli.mjs',
      '--audit', join(dir, 'missing-audit.json'),
      '--coverage', report.coveragePath,
    ], { cwd: root, env, encoding: 'utf8' })
    assert.equal(thrown.status, 1)
    assert.match(thrown.stderr, /gates: code-health:/u)
    const failureFragment = JSON.parse(readFileSync(join(dir, 'fragments', 'fallow-gate.json'), 'utf8'))
    assert.equal(failureFragment.fallowGate.ok, false)
    assert.match(failureFragment.fallowGate.problems[0], /gates: code-health:/u)
  } finally {
    report.cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fallow-health writes a failure fragment when fallow prints invalid JSON or an error object', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-fallow-health-fragment-'))
  try {
    const environment = {
      GITHUB_STEP_SUMMARY: join(dir, 'summary.md'),
      DSH_SUMMARY_DIR: join(dir, 'fragments'),
      GITHUB_EVENT_NAME: 'pull_request',
      BASE_SHA: base,
      HEAD_SHA: head,
    }
    const invalid = runFallowHealth({
      args: ['--baseline', 'b.json'],
      environment,
      spawn: () => ({ status: 1, stdout: 'not-json', stderr: 'parse warning\n' }),
      stdout: () => {},
      stderr: () => {},
    })
    assert.equal(invalid, 1)
    const fragment = JSON.parse(readFileSync(join(dir, 'fragments', 'fallow-health.json'), 'utf8'))
    assert.equal(fragment.job, 'unit')
    assert.equal(fragment.fallowHealth.ok, false)
    assert.match(fragment.fallowHealth.decisionLine, /fallow did not print JSON/u)

    const errored = runFallowHealth({
      args: ['--baseline', 'b.json'],
      environment,
      spawn: () => ({ status: 1, stdout: JSON.stringify({ error: true, message: 'bad config' }), stderr: '' }),
      stdout: () => {},
      stderr: () => {},
    })
    assert.equal(errored, 1)
    const errorFragment = JSON.parse(readFileSync(join(dir, 'fragments', 'fallow-health.json'), 'utf8'))
    assert.equal(errorFragment.fallowHealth.ok, false)
    assert.match(errorFragment.fallowHealth.decisionLine, /fallow-health: bad config/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
