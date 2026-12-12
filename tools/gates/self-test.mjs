/**
 * Synthetic counterexamples for the gate-graph validator.
 *
 * `npm run check:self-test` runs these through the same `validateGraph` the
 * scheduler calls before the first process starts, so a graph that the runner
 * would reject is rejected here too. The cases are the ones PLAN-V0.4 §7 E4 and
 * E6 name: a misspelled dependency, a dependency cycle (the message must carry
 * the cycle path), an unknown resource, a test gate that sets `retries`, and the
 * reuse rules (a reusable gate without inputs, an exclusive reusable gate, an
 * escaping input glob, and an unknown reuse policy). The `budget` lane is
 * exclusive and therefore covered by the same reusable-exclusive rule.
 *
 * The same suite proves the mutation switch in both states: the off build must
 * schedule no mutation gate, and the on build must restore `mutation` in
 * `pr`/`record`/`heavy` in the same selection the runner prints for
 * `--dry-run`. The full-scope run is not an aggregate in either state; the
 * mutation nightly workflow owns it, so no build may schedule it.
 */

import { buildModes, GATES, GRAPH, MODES, MUTATION_GATES_ENABLED } from './graph.mjs'
import { selectGates, validateGraph } from './runner.mjs'

/**
 * A minimal valid graph the counterexamples mutate.
 *
 * @returns {object} Gate graph accepted by `validateGraph`.
 */
export function syntheticGateGraph() {
  return {
    gates: [
      {
        id: 'graph-check',
        label: 'synthetic static check',
        command: 'node',
        args: ['-e', ''],
        env: {},
        needs: [],
        after: [],
        resource: null,
        exclusive: false,
        reach: [],
        inputs: [],
        reuse: 'never',
        shards: 0,
        allowFailure: false,
        testGate: false,
        retries: 0,
        retryReason: null,
        releaseLane: null,
      },
      {
        id: 'graph-build',
        label: 'synthetic build',
        command: 'node',
        args: ['-e', ''],
        env: {},
        needs: ['graph-check'],
        after: [],
        resource: null,
        exclusive: false,
        reach: [],
        inputs: [],
        reuse: 'never',
        shards: 0,
        allowFailure: false,
        testGate: false,
        retries: 0,
        retryReason: null,
        releaseLane: null,
      },
      {
        id: 'graph-test',
        label: 'synthetic test lane',
        command: 'node',
        args: ['-e', ''],
        env: {},
        needs: ['graph-build'],
        after: [],
        resource: 'host',
        exclusive: false,
        reach: ['state'],
        inputs: ['src/**'],
        reuse: 'inputs',
        shards: 0,
        allowFailure: false,
        testGate: true,
        retries: 0,
        retryReason: null,
        releaseLane: 'unit',
      },
    ],
    modes: { quick: ['graph-check', 'graph-build', 'graph-test'] },
    resources: { host: 1 },
    releaseLanes: ['unit'],
  }
}

/**
 * One mutation per validator rule, with the message fragment it must produce.
 *
 * @returns {Array<{name: string, pattern: RegExp, mutate: (graph: object) => void}>} Counterexamples.
 */
export function graphSelfTestCases() {
  return [
    {
      name: 'misspelled dependency name',
      pattern: /needs references unknown gate "graph-bulid"/u,
      mutate: (graph) => {
        graph.gates[1].needs = ['graph-bulid']
      },
    },
    {
      name: 'dependency cycle',
      pattern: /dependency cycle: graph-check -> graph-build -> graph-check/u,
      mutate: (graph) => {
        graph.gates[0].needs = ['graph-build']
      },
    },
    {
      name: 'unknown resource',
      pattern: /references unknown resource "gpu"/u,
      mutate: (graph) => {
        graph.gates[2].resource = 'gpu'
      },
    },
    {
      name: 'test gate with retries',
      pattern: /is a test gate and must not set retries/u,
      mutate: (graph) => {
        Object.assign(graph.gates[2], { retries: 1, retryReason: 'downloading a provider manifest' })
      },
    },
    {
      name: 'reusable gate without inputs',
      pattern: /is reusable but declares no inputs/u,
      mutate: (graph) => {
        graph.gates[2].inputs = []
      },
    },
    {
      name: 'exclusive gate marked reusable',
      pattern: /is exclusive and must not be reusable/u,
      mutate: (graph) => {
        Object.assign(graph.gates[2], { exclusive: true, resource: null })
      },
    },
    {
      name: 'input glob escaping the repository',
      pattern: /must be a repo-relative POSIX glob/u,
      mutate: (graph) => {
        graph.gates[2].inputs = ['../outside/**']
      },
    },
    {
      name: 'unknown reuse policy',
      pattern: /reuse must be "never" or "inputs"/u,
      mutate: (graph) => {
        graph.gates[2].reuse = 'sometimes'
      },
    },
  ]
}

/**
 * The counterexamples whose validation did not fail with the expected message,
 * plus the positive control: the unmutated synthetic graph must be accepted.
 *
 * @returns {string[]} One name per failed negative control.
 */
export function graphSelfTestFailures() {
  const failures = []
  for (const testCase of graphSelfTestCases()) {
    const graph = syntheticGateGraph()
    testCase.mutate(graph)
    try {
      validateGraph(graph)
      failures.push(testCase.name)
    } catch (error) {
      if (!testCase.pattern.test(error.message)) failures.push(testCase.name)
    }
  }
  try {
    validateGraph(syntheticGateGraph())
  } catch (error) {
    failures.push(`the synthetic gate graph is not valid: ${error.message}`)
  }
  return failures
}

/** The mutation gate each aggregate must gain when the switch is on. */
const EXPECTED_MUTATION_MODES = Object.freeze({
  pr: 'mutation',
  record: 'mutation',
  heavy: 'mutation',
})

/** The gate ids the mutation switch owns. */
const MUTATION_GATE_IDS = Object.freeze(['mutation'])

/** Whether one gate id belongs to the mutation switch. */
const isMutationGate = (id) => MUTATION_GATE_IDS.includes(id)

/**
 * The mutation-switch cases `npm run check:self-test` reports.
 *
 * @returns {Array<{name: string}>} Case names.
 */
export function mutationSwitchSelfTestCases() {
  return [
    { name: 'switch off schedules no mutation gate' },
    { name: 'switch on schedules mutation in pr, record, and heavy' },
    { name: 'the committed aggregate map is the committed switch build' },
    { name: 'the mutation gate declaration survives the switch' },
  ]
}

/** The gate ids the runner selects for one mode and switch build. */
function selectedGateIds(modes, mode) {
  return selectGates({ ...GRAPH, modes }, mode).gates.map((gate) => gate.id)
}

/** Failures for the off build: no aggregate or dry-run selection gains a gate. */
function offBuildFailures(off) {
  const failures = []
  for (const [mode, ids] of Object.entries(off)) {
    if (ids.some(isMutationGate)) failures.push(`buildModes(false) schedules a mutation gate in ${mode}`)
    if (selectedGateIds(off, mode).some(isMutationGate)) {
      failures.push(`dry-run selection schedules a mutation gate in ${mode} while off`)
    }
  }
  return failures
}

/** Failures for the on build: every mapped aggregate gains exactly its gate. */
function onBuildFailures(on) {
  const failures = []
  for (const [mode, expected] of Object.entries(EXPECTED_MUTATION_MODES)) {
    if (!on[mode]?.includes(expected)) {
      failures.push(`buildModes(true) does not schedule ${expected} in ${mode}`)
      continue
    }
    const extra = on[mode].filter(isMutationGate).filter((id) => id !== expected)
    if (extra.length > 0) failures.push(`buildModes(true) schedules unexpected ${extra.join(', ')} in ${mode}`)
    if (!selectedGateIds(on, mode).includes(expected)) {
      failures.push(`dry-run selection misses ${expected} in ${mode} while on`)
    }
  }
  return failures
}

/** Failures for the declared gate ids the switch depends on. */
function declarationFailures() {
  const failures = []
  for (const id of MUTATION_GATE_IDS) {
    if (!GATES.some((gate) => gate.id === id)) failures.push(`mutation gate ${id} is not declared`)
  }
  return failures
}

/**
 * Failures in the off and on switch behavior, including the selection the
 * runner uses for `--dry-run`.
 *
 * @returns {string[]} One message per failed check.
 */
export function mutationSwitchSelfTestFailures() {
  const failures = [
    ...offBuildFailures(buildModes(false)),
    ...onBuildFailures(buildModes(true)),
    ...declarationFailures(),
  ]
  if (JSON.stringify(MODES) !== JSON.stringify(buildModes(MUTATION_GATES_ENABLED))) {
    failures.push('the committed MODES map is not the build of the committed switch')
  }
  return failures
}
