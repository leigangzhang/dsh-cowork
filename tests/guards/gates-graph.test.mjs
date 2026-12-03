import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  GATES,
  GRAPH,
  MODES,
  RELEASE_LANES,
  RESOURCES,
  defaultFailFast,
} from '../../tools/gates/graph.mjs'
import { validateGraph } from '../../tools/gates/runner.mjs'
import { graphSelfTestCases, graphSelfTestFailures, syntheticGateGraph } from '../../tools/gates/self-test.mjs'

/**
 * The gate graph declaration owned by `tools/gates/graph.mjs`.
 *
 * These assertions are the contract PLAN-V0.4 §4.1 names: every gate declares
 * the same fields, every command is an existing npm script, every aggregate is
 * known, and the graph the scheduler validates is the graph the plan describes.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const REQUIRED_FIELDS = [
  'id',
  'label',
  'command',
  'args',
  'env',
  'needs',
  'after',
  'resource',
  'exclusive',
  'reach',
  'inputs',
  'shards',
  'allowFailure',
  'retries',
  'releaseLane',
]
const MODE_NAMES = ['quick', 'pr', 'record', 'ci-unit', 'pre-merge', 'heavy']

test('the graph validates through the same validateGraph the scheduler runs', () => {
  assert.doesNotThrow(() => validateGraph(GRAPH))
  assert.deepEqual(graphSelfTestFailures(), [])
})

test('GATES declares every field with a legal shape on every gate', () => {
  assert.ok(GATES.length > 0)
  for (const gate of GATES) {
    for (const field of REQUIRED_FIELDS) {
      assert.ok(Object.hasOwn(gate, field), `${gate.id} is missing ${field}`)
    }
    assert.equal(typeof gate.id, 'string')
    assert.equal(typeof gate.label, 'string')
    assert.ok(gate.label.length > 0)
    assert.equal(typeof gate.command, 'string')
    assert.ok(Array.isArray(gate.args) && gate.args.every((arg) => typeof arg === 'string'))
    assert.equal(typeof gate.env, 'object')
    assert.ok(Object.values(gate.env).every((value) => typeof value === 'string'))
    for (const field of ['needs', 'after', 'reach', 'inputs']) {
      assert.ok(Array.isArray(gate[field]), `${gate.id} ${field} must be an array`)
    }
    assert.ok(gate.resource === null || Object.hasOwn(RESOURCES, gate.resource))
    assert.equal(typeof gate.exclusive, 'boolean')
    assert.equal(typeof gate.shards, 'number')
    assert.equal(typeof gate.allowFailure, 'boolean')
    assert.equal(typeof gate.retries, 'number')
    assert.equal(typeof gate.testGate, 'boolean')
    assert.ok(gate.releaseLane === null || RELEASE_LANES.includes(gate.releaseLane))
  }
  assert.equal(new Set(GATES.map((gate) => gate.id)).size, GATES.length)
})

test('every gate command is an existing npm script', () => {
  for (const gate of GATES) {
    assert.equal(gate.command, 'npm', `${gate.id} must run an npm script`)
    assert.equal(gate.args[0], 'run')
    assert.ok(Object.hasOwn(packageJson.scripts, gate.args[1]), `${gate.id} runs missing script ${gate.args[1]}`)
    for (const arg of gate.args) assert.match(arg, /^\{?(?:base|runId)\}?$|^[^"'`;|&$><]+$/u)
  }
  assert.equal(packageJson.scripts.gates, 'node tools/gates/cli.mjs')
})

test('MODES declares the six aggregates the plan names', () => {
  assert.deepEqual(Object.keys(MODES).sort(), [...MODE_NAMES].sort())
  const known = new Set(GATES.map((gate) => gate.id))
  const covered = new Set()
  for (const [mode, ids] of Object.entries(MODES)) {
    assert.ok(ids.length > 0, `${mode} is empty`)
    for (const id of ids) {
      assert.ok(known.has(id), `${mode} names unknown gate ${id}`)
      covered.add(id)
    }
  }
  assert.deepEqual([...covered].sort(), [...known].sort(), 'every declared gate belongs to at least one aggregate')
  assert.deepEqual(MODES['pre-merge'], ['check', 'unit-coverage'])
  assert.ok(MODES.record.includes('verify'))
  assert.ok(MODES.record.includes('compose'))
  assert.ok(MODES.heavy.includes('layered'))
  assert.ok(!MODES.quick.includes('build'), 'quick stays the local inner loop')
})

test('RESOURCES starts host and live at one, and release lanes cover every blocking lane', () => {
  assert.deepEqual(RESOURCES, { host: 1, live: 1 })
  const declared = new Set(GATES.map((gate) => gate.releaseLane).filter((lane) => lane !== null))
  assert.deepEqual([...declared].sort(), [...RELEASE_LANES].sort())
  assert.equal(GATES.find((gate) => gate.id === 'build').releaseLane, 'build')
  assert.equal(GATES.find((gate) => gate.id === 'unit-coverage').releaseLane, 'unit')
  assert.equal(GATES.find((gate) => gate.id === 'e2e').releaseLane, 'keyless-e2e')
  assert.equal(GATES.find((gate) => gate.id === 'live').releaseLane, 'live')
  assert.equal(GATES.find((gate) => gate.id === 'budget').releaseLane, 'budget')
})

test('fail-fast defaults on for CI aggregates and off for quick', () => {
  assert.equal(defaultFailFast('quick'), false)
  for (const mode of ['pr', 'record', 'ci-unit', 'pre-merge', 'heavy']) assert.equal(defaultFailFast(mode), true)
})

test('the plan-named scheduling shape survives: budget alone, live on its own resource, outputs at the end', () => {
  const budget = GATES.find((gate) => gate.id === 'budget')
  assert.equal(budget.exclusive, true)
  assert.equal(budget.resource, 'host')
  assert.equal(GATES.find((gate) => gate.id === 'live').resource, 'live')
  assert.equal(GATES.find((gate) => gate.id === 'negative').shards, 2)
  assert.equal(GATES.find((gate) => gate.id === 'verify').needs.includes('compose'), true)
  assert.equal(GATES.find((gate) => gate.id === 'compose').needs.includes('release-build'), true)
  assert.equal(GATES.find((gate) => gate.id === 'release-build').exclusive, true)
  assert.equal(GATES.find((gate) => gate.id === 'coverage-gaps').allowFailure, true)
  assert.equal(GATES.find((gate) => gate.id === 'e2e-bash').allowFailure, true)
})

test('the four graph counterexamples stay wired into check:self-test through the shared validator', () => {
  const cases = graphSelfTestCases()
  assert.deepEqual(cases.map((testCase) => testCase.name), [
    'misspelled dependency name',
    'dependency cycle',
    'unknown resource',
    'test gate with retries',
  ])
  const verifySource = readFileSync(resolve(root, 'tools/verify-invariants.mjs'), 'utf8')
  assert.match(verifySource, /graphSelfTestCases/u)
  assert.match(verifySource, /graphSelfTestFailures/u)
  assert.match(verifySource, /label: 'gate-graph'/u)
  for (const testCase of cases) {
    const graph = syntheticGateGraph()
    testCase.mutate(graph)
    assert.throws(() => validateGraph(graph), testCase.pattern, testCase.name)
  }
})
