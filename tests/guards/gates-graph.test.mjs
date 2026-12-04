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
  STANDALONE_GATES,
  defaultFailFast,
} from '../../tools/gates/graph.mjs'
import { patternMatches } from '../../tools/doc-gate-engine.mjs'
import { validateGraph } from '../../tools/gates/runner.mjs'
import { graphSelfTestCases, graphSelfTestFailures, syntheticGateGraph } from '../../tools/gates/self-test.mjs'

/**
 * The gate graph declaration owned by `tools/gates/graph.mjs`.
 *
 * These assertions are the contract PLAN-V0.4 §4.1 names: every gate declares
 * the same fields, every command is an existing npm script, every aggregate is
 * known, and the graph the scheduler validates is the graph the plan describes.
 * The E6 assertions pin the reuse fields: every reusable gate hashes its own
 * runner script, the machine-sensitive gates can never be reused, and the V9
 * replay change set stays off the heavy channels.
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
  'reuse',
  'shards',
  'allowFailure',
  'retries',
  'releaseLane',
]
const MODE_NAMES = ['quick', 'pr', 'record', 'ci-unit', 'pre-merge', 'heavy']
/** The lanes `record` adds on top of the whole `pr` aggregate. */
const RECORD_EXTRAS = ['negative', 'reproduce', 'live', 'budget', 'release-build', 'compose']

/**
 * Missing and unexpected ids when `record` is compared with `pr` plus the
 * record-only lanes. The R1 order keeps `verify` out of `record`: `compose`
 * writes the evidence file and `verify:evidence` only passes after that
 * evidence-only change is committed.
 *
 * @param {readonly string[]} record Aggregate under test.
 * @returns {{missing: string[], unexpected: string[]}} Set-relation violations.
 */
function recordAggregateProblems(record) {
  const expected = new Set([...MODES.pr, ...RECORD_EXTRAS])
  return {
    missing: [...expected].filter((id) => !record.includes(id)),
    unexpected: record.filter((id) => !expected.has(id)),
  }
}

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
    assert.ok(gate.reuse === 'never' || gate.reuse === 'inputs', `${gate.id} reuse must be never or inputs`)
    if (gate.inputs.length === 0) assert.equal(gate.reuse, 'never', `${gate.id} declares no inputs and must not be reusable`)
    if (gate.reuse === 'inputs') assert.ok(gate.inputs.length > 0, `${gate.id} is reusable without inputs`)
  }
  assert.equal(new Set(GATES.map((gate) => gate.id)).size, GATES.length)
})

/**
 * The script files one gate's npm script runs. A heavy-lock wrapper appears as
 * well as the channel script; matching one of them is what the guard needs.
 *
 * @param {object} gate Gate declaration.
 * @returns {string[]} Repo-relative script paths.
 */
function gateScriptFiles(gate) {
  const source = packageJson.scripts[gate.args[1]]
  return [...source.matchAll(/[A-Za-z0-9_./-]+\.(?:mjs|js|sh)/gu)].map((match) => match[0])
}

test('every reusable gate hashes its own runner script through its inputs', () => {
  for (const gate of GATES.filter((entry) => entry.reuse === 'inputs')) {
    const scripts = gateScriptFiles(gate)
    assert.ok(scripts.length > 0, `${gate.id} names no script to check`)
    assert.ok(
      scripts.some((file) => gate.inputs.some((pattern) => patternMatches(pattern, file))),
      `${gate.id} is reusable but none of its inputs match its runner script (${scripts.join(', ')})`,
    )
  }
})

test('the machine-sensitive gates can never be reused', () => {
  for (const id of ['budget', 'compose', 'release-build', 'layered', 'verify', 'invariant-delta']) {
    const gate = GATES.find((entry) => entry.id === id)
    assert.equal(gate.reuse, 'never', `${id} must not be reusable`)
  }
  assert.ok(
    GATES.find((entry) => entry.id === 'invariant-delta').inputs.includes('scripts/ci/invariant-delta.mjs'),
    'the invariant-delta channel hashes its own runner script even though it always runs',
  )
  const budget = GATES.find((entry) => entry.id === 'budget')
  assert.equal(budget.exclusive, true)
  const mutated = {
    ...GRAPH,
    gates: GRAPH.gates.map((gate) => (gate.id === 'budget' ? { ...gate, reuse: 'inputs' } : gate)),
  }
  assert.throws(() => validateGraph(mutated), /is exclusive and must not be reusable/u, 'the budget guard must be able to go red')
})

test('the V9 replay change set reruns only the channels that own those files', () => {
  // PLAN-V0.4 §7 E6's acceptance experiment edits `scripts/ci/invariant-delta.mjs`
  // and `tests/guards/invariant-delta.test.mjs`, then records again: the heavy
  // channels must stay reusable or the second `gates record` cannot finish.
  // `typecheck` reads `scripts/**`, `unit-coverage` reads `tests/**` and
  // `scripts/**`; every other reusable channel must stay outside the change set.
  const changed = ['scripts/ci/invariant-delta.mjs', 'tests/guards/invariant-delta.test.mjs']
  const touched = GATES
    .filter((gate) => gate.reuse === 'inputs')
    .filter((gate) => gate.inputs.some((pattern) => changed.some((path) => patternMatches(pattern, path))))
    .map((gate) => gate.id)
  assert.deepEqual(touched, ['typecheck', 'unit-coverage'])
  for (const id of ['build', 'host-smoke', 'e2e', 'transcripts', 'browser', 'live', 'reproduce']) {
    assert.ok(!touched.includes(id), `${id} must reuse across the replay; its inputs must not cover the changed files`)
  }
  assert.ok(
    GATES.find((gate) => gate.id === 'invariant-delta').inputs.includes('scripts/ci/invariant-delta.mjs'),
    'the replayed channel hashes its own runner script',
  )
  // A guard anywhere under tests/ also invalidates the mutation controls; the
  // scheduler rule is covered in gates-runner, and this pins the file shape it
  // relies on.
  assert.ok(changed.some((path) => path.startsWith('tests/')), 'the replay includes a test file for the negative-control rule')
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
  const scheduled = new Set()
  for (const [mode, ids] of Object.entries(MODES)) {
    assert.ok(ids.length > 0, `${mode} is empty`)
    for (const id of ids) {
      assert.ok(known.has(id), `${mode} names unknown gate ${id}`)
      scheduled.add(id)
    }
  }
  for (const id of STANDALONE_GATES) {
    assert.ok(known.has(id), `standalone gate ${id} is not declared`)
    assert.ok(!scheduled.has(id), `standalone gate ${id} must not join an aggregate`)
  }
  assert.deepEqual(
    [...scheduled, ...STANDALONE_GATES].sort(),
    [...known].sort(),
    'every declared gate is scheduled by an aggregate or declared standalone',
  )
  assert.deepEqual(MODES['pre-merge'], ['check', 'unit-coverage'])
  assert.ok(MODES.heavy.includes('layered'))
  assert.ok(!MODES.quick.includes('build'), 'quick stays the local inner loop')
})

test('record is exactly the pr aggregate plus the record-only lanes', () => {
  assert.deepEqual(recordAggregateProblems(MODES.record), { missing: [], unexpected: [] })
  assert.deepEqual(MODES.record.slice(0, MODES.pr.length), [...MODES.pr], 'record starts with every pr gate in order')
  assert.ok(MODES.record.includes('layered'), 'record includes the layered coverage merge that pr runs')
  assert.equal(MODES.record.at(-1), 'compose', 'record ends at the evidence compose step')
  assert.ok(!MODES.record.includes('verify'), 'verify runs after the evidence-only commit, not inside record')
})

test('the record aggregate guard rejects a dropped pr gate and a re-added verify', () => {
  assert.deepEqual(recordAggregateProblems(MODES.record.filter((id) => id !== 'layered')).missing, ['layered'])
  assert.deepEqual(recordAggregateProblems([...MODES.record, 'verify']).unexpected, ['verify'])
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

test('observation gates wait for the input they read', () => {
  assert.deepEqual(GATES.find((gate) => gate.id === 'coverage-gaps').after, ['browser', 'layered'])
  assert.deepEqual(GATES.find((gate) => gate.id === 'e2e-bash').after, ['build'])
})

test('the graph counterexamples stay wired into check:self-test through the shared validator', () => {
  const cases = graphSelfTestCases()
  assert.deepEqual(cases.map((testCase) => testCase.name), [
    'misspelled dependency name',
    'dependency cycle',
    'unknown resource',
    'test gate with retries',
    'reusable gate without inputs',
    'exclusive gate marked reusable',
    'input glob escaping the repository',
    'unknown reuse policy',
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
