import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES, MODES } from '../../tools/gates/graph.mjs'
import { resolveAuditInvocation } from '../../scripts/ci/fallow-audit.mjs'

/**
 * The `code-health` lane and its two consumers.
 *
 * The gate graph schedules the local gate, which judges a report through
 * `scripts/ci/fallow-gate.mjs` exactly as `.github/workflows/ci.yml` does when
 * measured coverage exists; a missing coverage artifact degrades to a warning
 * instead of a static-estimate red. The negative control proves the local gate
 * and the CI assertion both exit 1 on one regression fixture. `npm run check`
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

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' })
}

test('the gate graph schedules code-health as a blocking lane in quick, pr, and record', () => {
  const gate = GATES.find((entry) => entry.id === 'code-health')
  assert.ok(gate, 'the graph is missing the code-health gate')
  assert.equal(gate.allowFailure, false, 'the local code-health lane must block an aggregate')
  assert.equal(gate.reuse, 'never', 'the result depends on the base ref and must always rerun')
  assert.deepEqual(gate.args.slice(0, 6), ['run', 'gates', '--', 'code-health', '--base', '{base}'])
  assert.ok(gate.inputs.includes('src/**'), 'source changes select the lane under --affected')
  assert.ok(gate.inputs.includes('tools/gates/cli.mjs'), 'the lane hashes its own runner')
  assert.ok(gate.inputs.includes('scripts/ci/fallow-gate.mjs'), 'the lane hashes the shared judgement script')
  assert.ok(MODES.quick.includes('code-health'), 'pre-push quick must judge local code health')
  assert.ok(MODES.pr.includes('code-health'), 'pr must run the local gate')
  assert.ok(MODES.record.includes('code-health'), 'record runs the whole pr aggregate')
})

test('the local code-health gate exits 1 on an introduced complexity finding', () => {
  const report = localFixture(measuredAudit({ findings: [finding()], introduced: 1 }))
  try {
    const result = run('tools/gates/cli.mjs', [
      'code-health',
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
    const result = run('tools/gates/cli.mjs', [
      'code-health',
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
    const result = run('tools/gates/cli.mjs', [
      'code-health',
      '--audit', report.auditPath,
      '--coverage', join(report.directory, 'absent.json'),
    ])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /is missing; local complexity judgement is downgraded to a warning/u)
    assert.match(result.stderr, /npm run test:coverage/u)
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
    const result = run('scripts/ci/fallow-report.mjs', ['--audit', report.path])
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
    const result = run('scripts/ci/fallow-gate.mjs', [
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


test('the local fallow:audit wrapper mirrors the hosted coverage inputs', () => {
  const measured = resolveAuditInvocation({ args: ['--base', base], coverageExists: true, baselineExists: true })
  assert.deepEqual(measured.args, [
    '--base', base,
    '--coverage', 'coverage/istanbul/coverage-final.json',
    '--dupes-baseline', 'tools/fallow-dupes-baseline.json',
  ])
  assert.equal(measured.hint, null)

  const missing = resolveAuditInvocation({ args: ['--base', base], coverageExists: false, baselineExists: true })
  assert.deepEqual(missing.args, ['--base', base], 'without the artifact, the current static-estimate command is unchanged')
  assert.match(missing.hint, /run npm run test:coverage/)

  const explicit = resolveAuditInvocation({
    args: ['--coverage', 'given.json', '--dupes-baseline', 'given-baseline.json'],
    coverageExists: true,
    baselineExists: true,
  })
  assert.deepEqual(explicit.args, ['--coverage', 'given.json', '--dupes-baseline', 'given-baseline.json'])
  assert.equal(explicit.hint, null)

  const scripts = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).scripts
  assert.equal(scripts['fallow:audit'], 'node scripts/ci/fallow-audit.mjs', 'the npm script must route through the wrapper')
})

test('the workflow surface names the code-health lane and its policy files', () => {
  const workflow = JSON.parse(readFileSync(resolve(root, 'tools/workflow.json'), 'utf8'))
  const surface = workflow.surfaces.find((entry) => entry.name === 'code-health')
  assert.ok(surface, 'tools/workflow.json is missing the code-health surface')
  assert.ok(surface.evidence.includes('gates:pr/code-health'), 'the surface must name the pr lane')
  for (const path of ['scripts/ci/fallow-audit.mjs', 'scripts/ci/fallow-report.mjs', 'scripts/ci/fallow-gate.mjs', 'scripts/ci/fallow-script-support.mjs', '.fallowrc.jsonc']) {
    assert.ok(surface.patterns.includes(path), `the code-health surface must own ${path}`)
  }
})
