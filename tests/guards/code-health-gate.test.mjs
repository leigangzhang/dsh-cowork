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
 * The gate graph schedules the local report lane; `.github/workflows/ci.yml`
 * keeps the hosted blocking job. The negative control proves the split with one
 * regression fixture: the local lane exits 0 and prints the counters, while the
 * CI assertion script exits 1 on the same report. `npm run check` separately
 * proves the workflow evidence marker resolves to a gate in its aggregate.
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

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' })
}

test('the gate graph schedules code-health as a report-only lane in pr and record', () => {
  const gate = GATES.find((entry) => entry.id === 'code-health')
  assert.ok(gate, 'the graph is missing the code-health gate')
  assert.equal(gate.allowFailure, true, 'the local code-health lane must not block an aggregate')
  assert.equal(gate.reuse, 'never', 'the result depends on the base ref and must always rerun')
  assert.deepEqual(gate.args.slice(0, 2), ['run', 'fallow:report'])
  assert.ok(gate.args.includes('{base}'), 'the lane must compare against the resolved base')
  assert.ok(MODES.pr.includes('code-health'), 'pr must run the local report lane')
  assert.ok(MODES.record.includes('code-health'), 'record runs the whole pr aggregate')
  const scripts = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).scripts
  assert.equal(typeof scripts['fallow:report'], 'string', 'fallow:report must be an npm script')
})

test('the local lane exits 0 and prints the counters for a regression fixture', () => {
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
