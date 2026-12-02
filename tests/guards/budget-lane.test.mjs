import test from 'node:test'
import assert from 'node:assert/strict'
import { BUDGET_FAULTS, percentileOf, summarizeLatency } from '../../scripts/evidence/budget.mjs'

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
  assert.deepEqual([...BUDGET_FAULTS.keys()].sort(), ['panel-api-latency-over-budget', 'tool-schema-bytes-over-budget'])
  for (const fault of BUDGET_FAULTS.values()) {
    assert.equal(typeof fault.metric, 'string')
    assert.ok(fault.metric.length > 0)
    assert.equal(typeof fault.description, 'string')
  }
})
