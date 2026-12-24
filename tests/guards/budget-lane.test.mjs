import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUDGET_FAULTS, budgetEnvironment, budgetLoadStatus, loadWaitTimeout, percentileOf, summarizeLatency, waitForBudgetLoad } from '../../scripts/evidence/budget.mjs'
import { GATES } from '../../tools/gates/graph.mjs'
import { GRAPH } from '../../tools/gates/modes.mjs'
import { findReusedGate } from '../../tools/gates/record-lanes.mjs'
import { validateGraph } from '../../tools/gates/graph-validation.mjs'
import { withoutLaneEnvironment } from '../../scripts/evidence/lane-environment.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/**
 * The budget lane's pure arithmetic and fault registry.
 *
 * Importing the CLI must not start a host: the module guards its `main()`, and
 * these tests prove the nearest-rank percentiles the release rows publish.
 */

test('percentiles use the nearest-rank method on sorted samples', () => {
  const values = Array.from({ length: 20 }, (_, index) => index + 1)
  assert.equal(percentileOf(values, 50), 10)
  assert.equal(percentileOf(values, 95), 19)
  assert.equal(percentileOf([5], 95), 5)
  assert.equal(percentileOf([9, 1, 5, 3], 50), 3)
  assert.throws(() => percentileOf([], 95), /at least one sample/)
})

test('a latency summary fails when p95 crosses the target', () => {
  const samples = Array.from({ length: 20 }, () => 100)
  assert.deepEqual(summarizeLatency(samples, 1000), {
    samples: 20,
    p50Ms: 100,
    p95Ms: 100,
    targetMs: 1000,
    passed: true,
  })
  const over = summarizeLatency(Array.from({ length: 20 }, () => 1200), 1000)
  assert.equal(over.passed, false)
  assert.equal(over.p95Ms, 1200)
})

test('every passing budget check has a registered over-budget fault', () => {
  assert.deepEqual([...BUDGET_FAULTS.keys()].sort(), ['panel-api-latency-over-budget', 'progress-rows-per-delivery-over-target', 'tool-schema-bytes-over-budget'])
  for (const fault of BUDGET_FAULTS.values()) {
    assert.equal(typeof fault.metric, 'string')
    assert.ok(fault.metric.length > 0)
    assert.equal(typeof fault.description, 'string')
  }
})

test('load precheck blocks a host above the per-CPU threshold', () => {
  assert.deepEqual(budgetLoadStatus({ load1: 8, parallelism: 8, maxLoad: 0.7 }), {
    blocked: true,
    load1: 8,
    parallelism: 8,
    maxLoad: 0.7,
    ratio: 1,
  })
  assert.equal(budgetLoadStatus({ load1: 4, parallelism: 8, maxLoad: 0.7 }).blocked, false)
  assert.equal(budgetEnvironment({ BUDGET_LOADAVG: '999', BUDGET_MAX_LOAD: '0.7' }).blocked, true)
  assert.throws(() => budgetLoadStatus({ load1: -1, parallelism: 8 }), /load average/)
  assert.throws(() => budgetLoadStatus({ load1: 1, parallelism: 0 }), /available parallelism/)
  assert.throws(() => budgetLoadStatus({ load1: 1, parallelism: 8, maxLoad: -1 }), /BUDGET_MAX_LOAD/)
})

test('the load wait starts after a transient high load', async () => {
  let now = 0
  const sleeps = []
  const blocked = budgetLoadStatus({ load1: 8, parallelism: 8, maxLoad: 0.7 })
  const ready = budgetLoadStatus({ load1: 4, parallelism: 8, maxLoad: 0.7 })
  const readings = [blocked, blocked, ready]
  const result = await waitForBudgetLoad({
    read: () => readings.shift(),
    sleep: async (ms) => { sleeps.push(ms); now += ms },
    now: () => now,
    timeoutMs: 60_000,
    pollMs: 15_000,
  })
  assert.deepEqual(sleeps, [15_000, 15_000])
  assert.equal(result.started, true)
  assert.equal(result.waitedMs, 30_000)
  assert.equal(result.status.blocked, false)
})

test('the load wait stays blocked for its whole bound', async () => {
  let now = 0
  const sleeps = []
  const blocked = budgetLoadStatus({ load1: 8, parallelism: 8, maxLoad: 0.7 })
  const result = await waitForBudgetLoad({
    read: () => blocked,
    sleep: async (ms) => { sleeps.push(ms); now += ms },
    now: () => now,
    timeoutMs: 45_000,
    pollMs: 15_000,
  })
  assert.deepEqual(sleeps, [15_000, 15_000, 15_000])
  assert.equal(result.started, false)
  assert.equal(result.waitedMs, 45_000)
  assert.equal(result.status.blocked, true)
})

test('the test-only wait bound may only shorten the production bound', () => {
  assert.equal(loadWaitTimeout({}), 180_000)
  assert.equal(loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: '100' }), 100)
  assert.throws(() => loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: '180001' }), /BUDGET_LOAD_WAIT_MS/)
  assert.throws(() => loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: '-1' }), /BUDGET_LOAD_WAIT_MS/)
})

test('KI-89: an empty or whitespace wait bound means unset, other invalid values still fail', () => {
  assert.equal(loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: '' }), 180_000)
  assert.equal(loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: '   ' }), 180_000)
  assert.equal(loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: '\t\n' }), 180_000)
  assert.equal(loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: '0' }), 0)
  assert.equal(loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: ' 100 ' }), 100)
  for (const value of ['nope', '1.5', '180001', '-1']) {
    assert.throws(() => loadWaitTimeout({ BUDGET_LOAD_WAIT_MS: value }), /BUDGET_LOAD_WAIT_MS must be an integer/u, value)
  }
})

/**
 * The budget gate measures this machine at this moment. It must never be
 * reused, and the graph rule that makes that structural must be able to fail.
 */
test('budget is never reusable and the guard can go red', () => {
  const budget = GATES.find((gate) => gate.id === 'test-budget')
  assert.equal(budget.reuse, 'never')
  assert.equal(budget.exclusive, true)
  assert.match(findReusedGate({ gate: budget, context: {} }).reason, /reuse: never/u)
  const mutated = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'test-budget' ? { ...gate, reuse: 'inputs' } : gate)),
  }
  assert.throws(() => validateGraph(mutated), /is exclusive and must not be reusable/u)
  assert.match(findReusedGate({ gate: { ...budget, reuse: 'inputs' }, context: {} }).reason, /exclusive gate always reruns/u)
})

test('a loaded host exits 3 before writing a result', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-budget-blocked-'))
  const report = join(directory, 'budget.json')
  try {
    const result = spawnSync(
      process.execPath,
      ['scripts/evidence/budget.mjs', '--samples', '1', '--warmup', '0', '--json', report],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 10_000,
        env: withoutLaneEnvironment(process.env, { BUDGET_LOADAVG: '1000000', BUDGET_MAX_LOAD: '0.7', BUDGET_LOAD_WAIT_MS: '100' }),
      },
    )
    assert.equal(result.status, 3, result.stderr)
    assert.match(result.stderr, /BLOCKED-ENV/)
    assert.doesNotMatch(result.stdout, /panel-api-latency|PASS budget/u)
    assert.equal(existsSync(report), false)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('a fault run skips the high-load precheck', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/evidence/budget.mjs', '--fault', 'tool-schema-bytes-over-budget'],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
      env: withoutLaneEnvironment(process.env, { BUDGET_LOADAVG: '1000000', BUDGET_MAX_LOAD: '0.7' }),
    },
  )
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stdout, /EXPECTED-FAILURE tool-schema-bytes:/)
  assert.doesNotMatch(result.stderr, /BLOCKED-ENV/)
})

test('host startup failure exits without hanging and removes metric temp roots', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-budget-failure-'))
  try {
    const startedAt = Date.now()
    const result = spawnSync(
      process.execPath,
      ['scripts/evidence/budget.mjs', '--samples', '1', '--warmup', '0'],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 10_000,
        env: withoutLaneEnvironment(process.env, {
          TMPDIR: directory,
          // Isolate the host matrix: an ambient DSH_BIN_LATEST/DSH_BIN_FLOOR
          // would satisfy the role resolution and boot a real host.
          DSH_BIN: join(directory, 'missing-dsh'),
          DSH_BIN_LATEST: '',
          DSH_BIN_FLOOR: '',
          BUDGET_LOADAVG: '0',
          BUDGET_MAX_LOAD: '0.7',
        }),
      },
    )
    const elapsedMs = Date.now() - startedAt
    assert.ok(result.status !== 0, 'startup failure must exit non-zero')
    assert.ok(elapsedMs < 10_000, `startup failure took ${String(elapsedMs)}ms`)
    assert.doesNotMatch(result.stdout, /panel-api-latency|PASS budget/u)
    assert.deepEqual(readdirSync(directory).filter((name) => name.startsWith('cowork-budget-latency-')), [])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
