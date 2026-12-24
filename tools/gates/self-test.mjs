/**
 * Synthetic counterexamples for the gate-graph validator.
 *
 * `npm run check:rules-self-test` runs these through the same `validateGraph` the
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

import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GATES, HEAVY_JOB_TIMEOUT_MS, MUTATION_GATES_ENABLED } from './graph.mjs'
import { buildModes, GRAPH, MODES } from './modes.mjs'
import { validateGraph } from './graph-validation.mjs'
import { selectGates } from './selection.mjs'

const CODE_HEALTH_SCRIPT = fileURLToPath(new URL('../code-health/cli.mjs', import.meta.url))
const FALLOW_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).devDependencies.fallow

/** One synthetic audit report plus a matching measured-coverage stub. */
function codeHealthFixture({ findings = [], introduced = 0, worsened = 0 } = {}) {
  return {
    report: {
      kind: 'audit',
      version: FALLOW_VERSION,
      base_ref: 'a'.repeat(40),
      head_sha: 'b'.repeat(40),
      attribution: { complexity_introduced: introduced, complexity_worsened: worsened },
      complexity: {
        findings,
        summary: { istanbul_files_matched: 1, istanbul_matched: 1 },
      },
    },
    coverage: {
      'src/a.ts': {
        statementMap: { '0': { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } },
        s: { '0': 1 },
        fnMap: {},
        f: {},
      },
    },
  }
}

/**
 * Run the local code-health command over synthetic files and return its status
 * and output. The directory is removed before returning.
 */
function runCodeHealthFixture({ report, coverage }, missingCoverage = false) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-code-health-selftest-'))
  try {
    const reportPath = join(directory, 'audit.json')
    const coveragePath = join(directory, 'coverage-final.json')
    writeFileSync(reportPath, JSON.stringify(report), 'utf8')
    writeFileSync(coveragePath, JSON.stringify(coverage), 'utf8')
    const env = { ...process.env }
    delete env.GITHUB_STEP_SUMMARY
    const result = spawnSync(process.execPath, [
      CODE_HEALTH_SCRIPT,
      '--audit', reportPath,
      '--coverage', missingCoverage ? join(directory, 'missing-coverage.json') : coveragePath,
    ], { encoding: 'utf8', env })
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** An introduced error-severity complexity finding must make the local gate red. */
function introducedComplexityGoesRed() {
  const fixture = codeHealthFixture({
    findings: [{ path: 'src/a.ts', name: 'a', line: 1, introduced: true, effective_severity: 'error' }],
    introduced: 1,
  })
  const result = runCodeHealthFixture(fixture)
  return result.status === 1 && /introduced complexity finding src\/a\.ts:1 a has effective severity error/u.test(result.stderr)
}

/** Missing measured coverage degrades to a warning that names test:unit. */
function missingCoverageDegrades() {
  const result = runCodeHealthFixture(codeHealthFixture(), true)
  return result.status === 0 && /npm run test:unit/u.test(result.stderr)
}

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
        requiresBuild: false,
        shards: 0,
        allowFailure: false,
        testGate: false,
        retries: 0,
        retryReason: null,
        releaseLane: null,
        base: 'none',
        cleanupBudgetMs: 15_000,
        summary: 'gate',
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
        requiresBuild: false,
        shards: 0,
        allowFailure: false,
        testGate: false,
        retries: 0,
        retryReason: null,
        releaseLane: null,
        base: 'none',
        cleanupBudgetMs: 15_000,
        summary: 'gate',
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
        requiresBuild: false,
        shards: 0,
        allowFailure: false,
        testGate: true,
        retries: 0,
        retryReason: null,
        releaseLane: 'unit',
        base: 'none',
        cleanupBudgetMs: 15_000,
        summary: 'gate',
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
 * @returns {Array<{name: string, pattern?: RegExp, mutate?: (graph: object) => void, check?: () => boolean}>} Counterexamples.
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
    {
      name: 'unknown base requirement',
      pattern: /base must be "required", "identity-only", or "none"/u,
      mutate: (graph) => {
        graph.gates[2].base = 'sometimes'
      },
    },
    {
      name: 'non-boolean requiresBuild',
      pattern: /requiresBuild must be a boolean/u,
      mutate: (graph) => {
        graph.gates[2].requiresBuild = 'yes'
      },
    },
    {
      name: 'build consumer without a mode-local build dependency',
      pattern: /mode "quick" schedules gate "graph-test" which requires the build artifact/u,
      mutate: (graph) => {
        graph.gates.push({
          ...graph.gates[0],
          id: 'build',
          label: 'synthetic artifact build',
        })
        graph.gates[2].requiresBuild = true
        graph.gates[2].needs = []
        graph.modes = { quick: ['graph-check', 'graph-build', 'build', 'graph-test'] }
      },
    },
    {
      name: 'non-positive gate timeout',
      pattern: /timeoutMs must be a positive integer or null/u,
      mutate: (graph) => {
        graph.gates[2].timeoutMs = 0
      },
    },
    {
      name: 'non-positive cleanup budget',
      pattern: /cleanupBudgetMs must be a positive integer/u,
      mutate: (graph) => {
        graph.gates[2].cleanupBudgetMs = -1
      },
    },
    {
      name: 'unknown summary kind',
      pattern: /summary must be one of gate\|unit\|code-health\|invariant-delta/u,
      mutate: (graph) => {
        graph.gates[2].summary = 'narrative'
      },
    },
    {
      name: 'timeout plus cleanup grace beyond the job limit',
      pattern: /mode "heavy" gate "graph-check" timeoutMs \d+ plus cleanup \d+ must stay below the \d+ms job limit/u,
      mutate: (graph) => {
        graph.gates[0].timeoutMs = HEAVY_JOB_TIMEOUT_MS
        graph.modes = { quick: ['graph-check', 'graph-build', 'graph-test'], heavy: ['graph-check'] }
      },
    },
    {
      name: 'introduced complexity makes the local code-health gate red',
      check: introducedComplexityGoesRed,
    },
    {
      name: 'missing measured coverage degrades the local code-health gate to a warning',
      check: missingCoverageDegrades,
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
    if (typeof testCase.check === 'function') {
      if (!testCase.check()) failures.push(testCase.name)
      continue
    }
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
  pr: 'test-mutation',
  record: 'test-mutation',
  heavy: 'test-mutation',
})

/** The gate ids the mutation switch owns. */
const MUTATION_GATE_IDS = Object.freeze(['test-mutation'])

/** Whether one gate id belongs to the mutation switch. */
const isMutationGate = (id) => MUTATION_GATE_IDS.includes(id)

/**
 * The mutation-switch cases `npm run check:rules-self-test` reports.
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
