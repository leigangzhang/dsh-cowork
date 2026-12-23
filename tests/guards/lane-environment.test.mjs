import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { childTestEnvironment } from '../../scripts/evidence/test-coverage.mjs'
import { withoutLaneEnvironment } from '../../scripts/evidence/lane-environment.mjs'

/**
 * Unit tests must not inherit the nightly lane's DSH switches.
 *
 * The nightly workflow exports strictness, merge-only, summary ownership, and
 * host-matrix variables for its host channels; the same environment used to be
 * inherited by the unit lane and broke `host-matrix.test.mjs` and the summary
 * assertions. The child tests here prove the fixed guard files pass under that
 * exact environment, and the negative control proves an uncleaned host-smoke
 * call still fails.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

const LANE_ENV = Object.freeze({
  DSH_HOST_SMOKE_STRICT: '1',
  DSH_E2E_STRICT: '1',
  DSH_BROWSER_STRICT: '1',
  DSH_COVERAGE_MERGE_ONLY: '1',
  DSH_JOB_SUMMARY_EXTERNAL: '1',
  DSH_HEAVY_LOCK_HELD: '1',
  DSH_BIN: '/nonexistent/dsh',
  DSH_BIN_LATEST: '/nonexistent/dsh-latest',
  DSH_BIN_FLOOR: '/nonexistent/dsh-floor',
  DSH_HOST_ROLE: 'floor',
})

const LANE_SENSITIVE_TESTS = [
  'tests/guards/host-matrix.test.mjs',
  'tests/guards/host-smoke.test.mjs',
  'tests/guards/budget-lane.test.mjs',
  'tests/guards/live-preflight.test.mjs',
  'tests/guards/code-health-gate.test.mjs',
  'tests/guards/fallow-gate.test.mjs',
  'tests/guards/gates-runner.test.mjs',
  'tests/guards/gates-cli.test.mjs',
  'tests/guards/gates-reuse.test.mjs',
  'tests/guards/job-summary.test.mjs',
  'tests/guards/evidence-compose.test.mjs',
]

/** The lane environment plus a clean test-runner base. */
function laneTestEnvironment() {
  return { ...childTestEnvironment(process.env), ...LANE_ENV }
}

/** Run one or more Node test files and return the completed child. */
function runNodeTests(files, env = laneTestEnvironment()) {
  return spawnSync(process.execPath, ['--test', ...files], {
    cwd: root,
    env,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 64 * 1024 * 1024,
  })
}

test('unit coverage children drop every DSH lane switch and test context', () => {
  const env = childTestEnvironment({
    ...LANE_ENV,
    PATH: '/bin',
    NODE_TEST_CONTEXT: 'child-v8',
    NODE_V8_COVERAGE: '/tmp/v8',
    GITHUB_STEP_SUMMARY: '/tmp/summary',
  })
  assert.deepEqual(env, { PATH: '/bin' })
})

test('withoutLaneEnvironment removes all DSH variables before applying explicit overrides', () => {
  assert.deepEqual(
    withoutLaneEnvironment({ ...LANE_ENV, PATH: '/bin', KEEP: 'yes' }, { DSH_HOST_ROLE: 'latest' }),
    { PATH: '/bin', KEEP: 'yes', DSH_HOST_ROLE: 'latest' },
  )
})

test('lane-sensitive guard tests pass under the full nightly lane environment', () => {
  const result = runNodeTests(LANE_SENSITIVE_TESTS)
  assert.equal(result.status, 0, `${result.stdout.slice(-4000)}\n${result.stderr.slice(-1000)}`)
})

test('the negative control fails when host-matrix omits the lane environment cleanup', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-lane-env-negative-'))
  try {
    const fixture = join(directory, 'uncleaned-host-smoke.test.mjs')
    writeFileSync(fixture, `
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = ${JSON.stringify(root)}

test('an uncleaned runHostSmoke would inherit strict mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-unclean-host-'))
  try {
    const latest = join(dir, 'latest.sh')
    writeFileSync(latest, '#!/bin/sh\\necho "0.2.2-rc.5"\\nexit 0\\n')
    chmodSync(latest, 0o755)
    const result = spawnSync(process.execPath, ['scripts/evidence/host-smoke.mjs'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        DSH_BIN_FLOOR: '',
        DSH_BIN: '',
        DSH_HOST_ROLE: 'floor',
        DSH_BIN_LATEST: latest,
      },
    })
    assert.equal(result.status, 0)
    assert.match(result.stdout, /SKIP host-smoke: host matrix: DSH_BIN_FLOOR is required/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
`)
    const result = runNodeTests([fixture])
    assert.notEqual(result.status, 0, 'strict mode must make the skip assertion fail without cleanup')
    assert.match(result.stdout + result.stderr, /not ok \d+ - an uncleaned runHostSmoke would inherit strict mode/u)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
