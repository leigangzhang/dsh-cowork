/**
 * Synthetic contract fixtures and negative controls for the verification rules.
 *
 * The rules live in tools/invariant-catalog.mjs; this file owns one green
 * synthetic contract and one mutation per rule, so `npm run check:rules-self-test`
 * and tests/guards/invariants.test.mjs can prove every rule rejects its own
 * counterexample without a second copy of the rule set.
 */

import { invariantCatalogProblems } from './invariant-catalog.mjs'

// ---------------------------------------------------------------------------
// synthetic contract: one green baseline plus a negative control per rule
// ---------------------------------------------------------------------------

const SELF_TEST_FIXTURE_SOURCE = [
  'export const FIXTURE_FACTORIES = new Map([',
  "  ['createDefaultFixture', createDefaultFixture],",
  "  ['createWorkBranchFixture', createWorkBranchFixture],",
  '])',
].join('\n')

const SELF_TEST_FILES = new Map([
  ['tests/a.test.mjs', "test('a works', async () => {})\n"],
  ['tests/acceptance/negative/b-unit.test.mjs', ''],
  ['tests/acceptance/negative/a-seam-pass.test.mjs', ''],
  ['tests/acceptance/negative/a-transcript.test.mjs', ''],
  ['src/producer.ts', ''],
  ['src/consumer.ts', ''],
  ['src/feature/app.ts', ''],
  ['src/client/panel.tsx', ''],
  ['docs/plan/v0.1/PLAN.md', ''],
  ['docs/plan/v0.3/PLAN.md', '## 6. 分步计划\n\n### V8. synthetic live and budget lane\n'],
  ['docs/plan/v0.6/PLAN.md', '## 7. 分步计划\n\n### T2. synthetic merge lock\n'],
  ['docs/plan/v0.7/PLAN.md', '## 7. 分步计划\n\n### L7. synthetic host adapter\n'],
  ['tests/fixture.mjs', `${SELF_TEST_FIXTURE_SOURCE}\n`],
  ['tests/browser/fixtures.mjs', ''],
  ['tests/browser/scenarios/panel.mjs', "check('the panel check', true)\n"],
])

const SELF_TEST_SOURCE_FILES = ['src/client/panel.tsx', 'src/consumer.ts', 'src/feature/app.ts', 'src/producer.ts']

const SELF_TEST_ENVIRONMENTS = {
  formatVersion: 2,
  environments: [
    {
      id: 'default',
      fidelity: 'default',
      description: 'only main',
      reason: null,
      fixture: 'tests/fixture.mjs#createDefaultFixture',
      sources: ['docs/plan/v0.1/PLAN.md'],
    },
    {
      id: 'browser',
      fidelity: 'default',
      description: 'real Chromium',
      reason: null,
      fixture: 'tests/fixture.mjs#createDefaultFixture',
      sources: ['tests/browser/fixtures.mjs'],
    },
    {
      id: 'work',
      fidelity: 'variant',
      description: 'work branch',
      reason: 'merge needs a non-protected branch',
      fixture: 'tests/fixture.mjs#createWorkBranchFixture',
      sources: ['tests/fixture.mjs'],
    },
  ],
}

const SELF_TEST_MANIFEST = {
  scenarios: [
    { id: 'chain', mode: 'keyless', env: 'default', journeys: ['J-A'] },
    { id: 'live-chain', mode: 'live-model', env: 'default', journeys: ['J-A'] },
  ],
}

const SELF_TEST_SCENARIO_CHECKS = new Map([
  ['chain', { names: new Map([['the chain check', 1]]), problems: [] }],
  ['live-chain', { names: new Map([['the live check', 1]]), problems: [] }],
  ['live-controls', { names: new Map([['the live check', 1]]), problems: [] }],
])

const SELF_TEST_BUDGET_FAULTS = new Map([
  ['c-budget-over', { id: 'c-budget-over', metric: 'c-budget', description: 'inflate the latency sample' }],
])

const SELF_TEST_LIVE_CONTROL_FAULT = {
  id: 'live-check-control',
  scenario: 'live-controls',
  check: 'the live check',
  description: 'corrupt the live assertion state',
}

const SELF_TEST_FAULTS = new Map([
  ['chain-fault', { id: 'chain-fault', scenario: 'chain', check: 'the chain check', description: 'the chain boundary is broken' }],
  ['live-check-control', SELF_TEST_LIVE_CONTROL_FAULT],
])

const SELF_TEST_BROWSER_MANIFEST = {
  formatVersion: 1,
  env: 'browser',
  scenarios: [
    { id: 'panel', module: 'tests/browser/scenarios/panel.mjs', phase: 'before-reload', env: 'browser', journeys: ['J-A'] },
  ],
}

const SELF_TEST_BROWSER_CHECKS = new Map([
  ['panel', { names: new Map([['the panel check', 1]]), problems: [] }],
])

const SELF_TEST_BROWSER_FAULTS = new Map([
  ['panel-fault', { id: 'panel-fault', scenario: 'panel', check: 'the panel check', description: 'break the panel' }],
])

const SELF_TEST_TRANSCRIPT_CLAIMS = new Map([['presets#role-tool-isolation', 1]])

const SELF_TEST_TRANSCRIPT_FAULTS = new Map([
  ['presets-reviewer-extra-tool', {
    id: 'presets-reviewer-extra-tool',
    suite: 'presets',
    claim: 'role-tool-isolation',
    preset: 'cowork-reviewer',
    description: 'publish a merge tool to the reviewer capture',
  }],
  ['presets-master-followup-promise', {
    id: 'presets-master-followup-promise',
    suite: 'presets',
    claim: 'master-no-unsolicited-followup',
    preset: 'cowork-master',
    description: 'append a follow-up promise to the master prompt',
  }],
])

const SELF_TEST_CATALOG = {
  formatVersion: 2,
  invariants: [
    {
      id: 'INV-A-1',
      statement: 's',
      rationale: 'r',
      severity: 'high',
      owner: ['v0.6/T2'],
      decisions: ['docs/plan/v0.1/PLAN.md'],
      sources: ['L1'],
      journeys: ['J-A'],
      reach: ['state', 'user-flow'],
      status: 'violated',
      checks: [
        { id: 'a-missing', lane: 'unit', env: 'default', state: 'missing', description: 'd', evidence: [] },
        {
          id: 'a-e2e',
          lane: 'keyless-e2e',
          env: 'default',
          state: 'passing',
          description: 'd',
          evidence: ['e2e:chain#the chain check'],
          negativeControl: { kind: 'fault', fault: 'chain-fault', description: 'break the chain', expectedFailure: 'the chain check' },
        },
        { id: 'a-seam', lane: 'seam', env: 'default', state: 'missing', description: 'd', evidence: [], producer: 'src/producer.ts', consumer: 'src/consumer.ts' },
        {
          id: 'a-seam-pass',
          lane: 'seam',
          env: 'default',
          state: 'passing',
          description: 'd',
          evidence: ['tests/a.test.mjs#a works'],
          producer: 'src/producer.ts',
          consumer: 'src/consumer.ts',
          negativeControl: { kind: 'mutation', description: 'break the seam', expectedFailure: 'a works' },
        },
        {
          id: 'a-live',
          lane: 'live',
          env: 'default',
          state: 'missing',
          description: 'd',
          evidence: [],
        },
        {
          id: 'a-transcript',
          lane: 'transcript',
          env: 'default',
          state: 'passing',
          description: 'd',
          evidence: ['transcript:presets#role-tool-isolation'],
          negativeControl: { kind: 'fault', fault: 'presets-reviewer-extra-tool', description: 'publish a tool', expectedFailure: 'presets#role-tool-isolation' },
        },
      ],
      reproductions: [
        { id: 'a-repro', lane: 'unit', env: 'default', description: 'd', expectedFailure: 'a works', owner: ['v0.6/T2'], evidence: ['tests/a.test.mjs#a works'] },
      ],
    },
    {
      id: 'INV-B-1',
      statement: 's',
      rationale: 'r',
      severity: 'critical',
      owner: ['v0.3/V8'],
      decisions: [],
      sources: ['docs/plan/v0.1/PLAN.md'],
      journeys: ['J-A'],
      reach: ['ui', 'nonfunctional'],
      status: 'holds',
      checks: [
        {
          id: 'b-browser',
          lane: 'browser',
          env: 'browser',
          state: 'passing',
          description: 'd',
          evidence: ['browser:panel#the panel check'],
          negativeControl: { kind: 'fault', fault: 'panel-fault', description: 'break the panel', expectedFailure: 'the panel check' },
        },
        {
          id: 'b-unit',
          lane: 'unit',
          env: 'default',
          state: 'passing',
          description: 'd',
          evidence: ['tests/a.test.mjs#a works'],
          negativeControl: { kind: 'mutation', description: 'break the assertion', expectedFailure: 'a works' },
        },
      ],
      reproductions: [],
    },
    {
      id: 'INV-C-1',
      statement: 's',
      rationale: 'r',
      severity: 'low',
      owner: ['v0.3/V8'],
      decisions: ['docs/plan/v0.1/PLAN.md'],
      sources: ['L12', 'KI-76'],
      journeys: ['J-A'],
      reach: ['nonfunctional'],
      status: 'unverified',
      nextAction: 'v0.3/V8 sets the target',
      checks: [
        { id: 'c-budget', lane: 'budget', env: 'work', state: 'missing', description: 'd', evidence: [], metric: 'latency-ms', baselineMs: { overview: 850 }, targetMs: null },
        { id: 'c-budget-pass', lane: 'budget', env: 'work', state: 'missing', description: 'd', evidence: [], metric: 'latency-ms', baselineMs: { overview: 850 }, targetMs: { overview: 1000 } },
      ],
      reproductions: [],
    },
  ],
}


const SELF_TEST_REPORT = {
  formatVersion: 1,
  headSha: 'a'.repeat(40),
  baseSha: null,
  diffSha256: 'b'.repeat(64),
  porcelain: [],
  artifactSha256: 'c'.repeat(64),
  catalogSha256: 'd'.repeat(64),
  pluginVersion: '1.0.0',
  dshVersion: '1.0.0',
  nodeVersion: 'v22.0.0',
  generatedAt: '2026-01-01T00:00:00.000Z',
  commands: [{ command: 'npm test', exitCode: 0, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z' }],
  checks: [
    {
      id: 'a-e2e',
      invariant: 'INV-A-1',
      lane: 'keyless-e2e',
      env: 'default',
      status: 'passing',
      evidence: ['e2e:chain#the chain check'],
      negativeControl: { kind: 'fault', fault: 'chain-fault', expectedFailure: 'the chain check', passed: true, evidence: 'the faulted run named the check' },
    },
    {
      id: 'b-browser',
      invariant: 'INV-B-1',
      lane: 'browser',
      env: 'browser',
      status: 'passing',
      evidence: ['browser:panel#the panel check'],
      negativeControl: { kind: 'fault', fault: 'panel-fault', expectedFailure: 'the panel check', passed: true, evidence: 'the faulted browser run named the check' },
    },
    {
      id: 'b-unit',
      invariant: 'INV-B-1',
      lane: 'unit',
      env: 'default',
      status: 'passing',
      evidence: ['tests/a.test.mjs#a works'],
      negativeControl: { kind: 'mutation', expectedFailure: 'a works', passed: true, evidence: 'the mutated copy made the test fail' },
    },
  ],
  reproductions: [
    {
      id: 'a-repro',
      invariant: 'INV-A-1',
      lane: 'unit',
      env: 'default',
      evidence: ['tests/a.test.mjs#a works'],
      expectedFailure: 'a works',
      passed: true,
      matched: true,
      detail: 'the test passes and contains the fragment',
    },
  ],
  live: null,
  budgets: null,
  notRun: [
    { lane: 'live', reason: 'v0.3/V8 owns the live lane' },
    { lane: 'budgets', reason: 'v0.3/V8 owns the budget lane' },
  ],
  summary: {
    invariants: { holds: 1, violated: 1, unverified: 1 },
    bySeverity: {
      critical: { holds: 1, violated: 0, unverified: 0 },
      high: { holds: 0, violated: 1, unverified: 0 },
      medium: { holds: 0, violated: 0, unverified: 0 },
      low: { holds: 0, violated: 0, unverified: 1 },
    },
  },
}

const SELF_TEST_JOURNEYS = {
  formatVersion: 2,
  journeys: [
    {
      id: 'J-A',
      core: true,
      title: 'the only journey',
      actors: ['user'],
      preconditions: ['a project exists'],
      steps: ['the user acts'],
      outcomes: ['the promise holds'],
      invariants: ['INV-A-1', 'INV-B-1', 'INV-C-1'],
      paths: ['src/producer.ts', 'src/consumer.ts', 'src/feature/**', 'src/client/**'],
      requiredEnvs: ['default', 'work'],
      source: 'docs/plan/v0.1/PLAN.md',
    },
  ],
}

const SELF_TEST_NOTES = [
  {
    path: '.agents/notes/proposed/testing/2026-01-01-example.md',
    text: '# Proposal: example\n\n## Problem\n\np\n\n## Proposal\n\nd\n\n## Invariant impact\n\nChanges INV-A-1; does not change INV-B-1.\n\n## Alternatives considered\n\na\n\n## Acceptance criteria\n\n- [A1] x — `tests`\n',
  },
]

const SELF_TEST_TEMPLATES = [
  {
    path: '.agents/notes/proposed/TEMPLATE.md',
    text: '# Proposal: x\n\n## Problem\n\np\n\n## Proposal\n\nd\n\n## Invariant impact\n\n<impact>\n\n## Alternatives considered\n\na\n',
  },
  {
    path: '.agents/notes/implemented/TEMPLATE.md',
    text: '# Decision: x\n\n## Problem\n\np\n\n## Decision\n\nd\n\n## Invariant impact\n\n<impact>\n\n## Alternatives considered\n\na\n',
  },
]

/**
 * A deep-cloned synthetic contract input for one negative-control case.
 *
 * @param {(input: object) => void} [mutate] Mutation applied to the clone.
 * @returns {object} Arguments accepted by {@link invariantCatalogProblems}.
 */
export function syntheticInvariantContract(mutate = () => {}) {
  const input = {
    catalog: structuredClone(SELF_TEST_CATALOG),
    journeys: structuredClone(SELF_TEST_JOURNEYS),
    environments: structuredClone(SELF_TEST_ENVIRONMENTS),
    manifest: structuredClone(SELF_TEST_MANIFEST),
    notes: structuredClone(SELF_TEST_NOTES),
    templates: structuredClone(SELF_TEST_TEMPLATES),
    sourceFiles: [...SELF_TEST_SOURCE_FILES],
    scenarioChecks: new Map([...SELF_TEST_SCENARIO_CHECKS].map(([id, ledger]) => [id, structuredClone(ledger)])),
    faults: new Map([...SELF_TEST_FAULTS].map(([id, fault]) => [id, { ...fault }])),
    browserManifest: structuredClone(SELF_TEST_BROWSER_MANIFEST),
    browserChecks: new Map([...SELF_TEST_BROWSER_CHECKS].map(([id, ledger]) => [id, structuredClone(ledger)])),
    browserLedgerProblems: [],
    browserFaults: new Map([...SELF_TEST_BROWSER_FAULTS].map(([id, fault]) => [id, { ...fault }])),
    budgetFaults: new Map([...SELF_TEST_BUDGET_FAULTS].map(([id, fault]) => [id, { ...fault }])),
    transcriptClaims: new Map(SELF_TEST_TRANSCRIPT_CLAIMS),
    transcriptFaults: new Map([...SELF_TEST_TRANSCRIPT_FAULTS].map(([id, fault]) => [id, { ...fault }])),
    evidence: structuredClone(SELF_TEST_REPORT),
    rawTexts: [],
  }
  mutate(input)
  return {
    ...input,
    fileExists: (path) => SELF_TEST_FILES.has(path),
    readText: (path) => SELF_TEST_FILES.get(path),
  }
}

/**
 * One negative control per rule, plus the positive controls named above.
 *
 * A case with `accept: true` must leave the synthetic contract green; every
 * other mutation must produce a message matching its pattern. `named` marks the
 * controls whose names the `check:rules-self-test` pass line prints, so a required
 * format change is visible in CI output.
 *
 * @returns {Array<{ name: string, mutate: (input: object) => void, pattern?: RegExp, accept?: boolean, named?: boolean }>} Self-test cases.
 */
export function invariantSelfTestCases() {
  const check = (input, invariant, index) => input.catalog.invariants[invariant].checks[index]
  const workEnv = (input) => input.environments.environments.find((env) => env.id === 'work')
  const journey = (input) => input.journeys.journeys[0]
  const ledger = (input) => input.scenarioChecks.get('chain')
  return [
    { name: 'catalog: a v1 formatVersion is red', pattern: /formatVersion must be 2/, mutate: (input) => { input.catalog.formatVersion = 1 } },
    { name: 'catalog: a failing-expected state is red', pattern: /failing-expected is no longer a check state/, mutate: (input) => { input.rawTexts = ['"state": "failing-expected"'] } },
    { name: 'journeys: a v1 formatVersion is red', pattern: /journeys: formatVersion must be 2/, mutate: (input) => { input.journeys.formatVersion = 1 } },
    { name: 'environments: a v1 formatVersion is red', pattern: /formatVersion must be 2/, mutate: (input) => { input.environments.formatVersion = 1 } },
    { name: 'environments: a bad fidelity is red', pattern: /fidelity pure must be one of default\|variant\|test-only/, mutate: (input) => { input.environments.environments[1].fidelity = 'pure' } },
    { name: 'environments: the default environment must be default fidelity', pattern: /the default environment must declare fidelity default/, mutate: (input) => { input.environments.environments[0].fidelity = 'variant' } },
    { name: 'environments: a missing default is red', pattern: /the default environment is not registered/, mutate: (input) => { input.environments.environments[0].id = 'fresh' } },
    { name: 'environments: a duplicate id is red', pattern: /environment work: duplicate id/, mutate: (input) => { input.environments.environments.push(structuredClone(workEnv(input))) } },
    { name: 'environments: a variant environment needs its reason', pattern: /environment work: a variant or test-only environment must state its reason/, mutate: (input) => { workEnv(input).reason = null } },
    { name: 'environments: a null fixture needs its reason', pattern: /environment work: a null fixture needs a reason naming the step that adds it/, mutate: (input) => { workEnv(input).fixture = null; workEnv(input).reason = null } },
    { name: 'environments: a missing fixture file is red', pattern: /environment work: fixture tests\/gone\.mjs does not exist/, mutate: (input) => { workEnv(input).fixture = 'tests/gone.mjs#createFixture' } },
    { name: 'environments: a fixture anchor must resolve to a FIXTURE_FACTORIES entry', pattern: /has no FIXTURE_FACTORIES entry named createGone/, mutate: (input) => { input.environments.environments[1].fixture = 'tests/fixture.mjs#createGone' } },
    { name: 'environments: a fixture path must own FIXTURE_FACTORIES', pattern: /does not own FIXTURE_FACTORIES/, mutate: (input) => { input.environments.environments[1].fixture = 'src/producer.ts#createWorkBranchFixture' } },
    { name: 'environments: a fixture may name only one anchor', pattern: /at most one # anchor/, mutate: (input) => { input.environments.environments[1].fixture = 'tests/fixture.mjs#createWorkBranchFixture#again' } },
    { name: 'environments: a malformed fixture is red', pattern: /environment work: fixture must be a file path or null/, mutate: (input) => { workEnv(input).fixture = 42 } },
    { name: 'environments: a missing source file is red', pattern: /source tests\/gone\.mjs does not exist/, mutate: (input) => { input.environments.environments[1].sources = ['tests/gone.mjs'] } },
    { name: 'invariant: a duplicate invariant id is red', pattern: /duplicate invariant id/, mutate: (input) => { input.catalog.invariants[1].id = 'INV-A-1' } },
    { name: 'invariant: a malformed id is red', pattern: /id must match INV-/, mutate: (input) => { input.catalog.invariants[0].id = 'INVX' } },
    { name: 'invariant: a missing statement is red', pattern: /statement is required/, mutate: (input) => { input.catalog.invariants[0].statement = '' } },
    { name: 'invariant: a bad severity is red', pattern: /severity .* must be one of/, mutate: (input) => { input.catalog.invariants[0].severity = 'urgent' } },
    { name: 'invariant: a KI owner is red', pattern: /owner must be a non-empty array of v0\.<minor>\/<step>/, mutate: (input) => { input.catalog.invariants[2].owner = ['KI'] } },
    { name: 'invariant: the retired R5 owner is red', pattern: /owner must be a non-empty array of v0\.<minor>\/<step>/, named: true, mutate: (input) => { input.catalog.invariants[2].owner = ['R5'] } },
    { name: 'invariant: the v0.6/T2 owner is accepted', accept: true, named: true, mutate: (input) => { input.catalog.invariants[1].owner = ['v0.6/T2'] } },
    { name: 'invariant: an owner naming no plan step is red', pattern: /owner v0\.7\/L99 names no step L99 in docs\/plan\/v0\.7\/PLAN\.md/, named: true, mutate: (input) => { input.catalog.invariants[1].owner = ['v0.7/L99'] } },
    { name: 'invariant: an owner in a version with no PLAN.md is red', pattern: /owner v0\.9\/T1 needs docs\/plan\/v0\.9\/PLAN\.md, which does not exist/, named: true, mutate: (input) => { input.catalog.invariants[1].owner = ['v0.9/T1'] } },
    { name: 'invariant: an empty owner is red', pattern: /owner must be a non-empty array/, mutate: (input) => { input.catalog.invariants[0].owner = [] } },
    { name: 'invariant: a missing decision record is red', pattern: /decision record docs\/gone\.md does not exist/, mutate: (input) => { input.catalog.invariants[0].decisions = ['docs/gone.md'] } },
    { name: 'invariant: a bad source is red', pattern: /source docs\/gone\.md is neither a finding id, a KI id, nor an existing file/, mutate: (input) => { input.catalog.invariants[1].sources = ['docs/gone.md'] } },
    { name: 'invariant: an unknown journey is red', pattern: /journey J-GONE is not in tests\/acceptance\/journeys\.json/, mutate: (input) => { input.catalog.invariants[0].journeys = ['J-GONE'] } },
    { name: 'invariant: a bad reach value is red', pattern: /reach must be a non-empty array from/, mutate: (input) => { input.catalog.invariants[0].reach = ['telepathy'] } },
    { name: 'invariant: a bad status is red', pattern: /status broken is not allowed/, mutate: (input) => { input.catalog.invariants[0].status = 'broken' } },
    { name: 'invariant: empty checks are red', pattern: /checks must not be empty/, mutate: (input) => { input.catalog.invariants[0].checks = [] } },
    { name: 'check: a duplicate check id is red', pattern: /duplicate check id/, mutate: (input) => { check(input, 1, 0).id = 'a-missing' } },
    { name: 'check: a bad lane is red', pattern: /lane smoke is not allowed/, mutate: (input) => { check(input, 0, 0).lane = 'smoke' } },
    { name: 'check: an unregistered env is red', pattern: /env e2e-elsewhere is not registered/, mutate: (input) => { check(input, 0, 1).env = 'e2e-elsewhere' } },
    { name: 'check: a bad state is red', pattern: /state green is not allowed/, mutate: (input) => { check(input, 0, 0).state = 'green' } },
    { name: 'check: a missing description is red', pattern: /description is required/, mutate: (input) => { check(input, 0, 0).description = '' } },
    { name: 'check: a bad source is red', pattern: /source wishful is not allowed/, mutate: (input) => { check(input, 0, 0).source = 'wishful' } },
    { name: 'check: a bad ki is red', pattern: /ki must be KI-<n> or null/, mutate: (input) => { check(input, 0, 0).ki = 'KI-x' } },
    { name: 'check: a missing check citing evidence is red', pattern: /a missing check cites no evidence/, mutate: (input) => { check(input, 0, 0).evidence = ['tests/a.test.mjs#a works'] } },
    { name: 'check: a passing check without evidence is red', pattern: /a passing check needs evidence/, mutate: (input) => { check(input, 1, 0).evidence = [] } },
    { name: 'check: a missing evidence file is red', pattern: /evidence file tests\/gone\.test\.mjs does not exist/, mutate: (input) => { check(input, 1, 0).evidence = ['tests/gone.test.mjs#a works'] } },
    { name: 'check: a test name nobody registers is red', pattern: /registers no test named "a work"/, mutate: (input) => { check(input, 1, 0).evidence = ['tests/a.test.mjs#a work'] } },
    { name: 'check: a malformed evidence ref is red', pattern: /must be <test file>#<test name> or e2e:/, mutate: (input) => { check(input, 1, 0).evidence = ['tests/a.test.mjs'] } },
    { name: 'check: the scenario-level e2e form is retired', pattern: /scenario-level form is retired/, mutate: (input) => { check(input, 0, 1).evidence = ['e2e:chain'] } },
    { name: 'check: an unknown keyless scenario is red', pattern: /e2e:unknown#the chain check is not a keyless scenario/, mutate: (input) => { check(input, 0, 1).evidence = ['e2e:unknown#the chain check'] } },
    { name: 'check: a live scenario cannot be keyless evidence', pattern: /e2e:live-chain#the live check is not a keyless scenario/, mutate: (input) => { check(input, 0, 1).evidence = ['e2e:live-chain#the live check'] } },
    { name: 'check: a cited check must exist in the scenario ledger', pattern: /declares check "missing check" 0 times/, mutate: (input) => { check(input, 0, 1).evidence = ['e2e:chain#missing check'] } },
    { name: 'check: a duplicated scenario check name is red', pattern: /declares check "the chain check" 2 times/, mutate: (input) => { ledger(input).names.set('the chain check', 2) } },
    { name: 'check: env must equal the cited scenario env', pattern: /env work must equal the chain scenario env default/, mutate: (input) => { check(input, 0, 1).env = 'work' } },
    { name: 'check: a seam check needs both sides', pattern: /a seam check needs a producer module path/, mutate: (input) => { delete check(input, 0, 2).producer } },
    { name: 'check: a missing seam consumer is red', pattern: /consumer src\/gone\.ts does not exist/, mutate: (input) => { check(input, 0, 2).consumer = 'src/gone.ts' } },
    { name: 'check: a budget check needs its baseline', pattern: /needs baselineMs/, mutate: (input) => { check(input, 2, 0).baselineMs = {} } },
    { name: 'browser: an unknown scenario is red', pattern: /browser:unknown#the panel check is not a scenario in tests\/browser\/manifest\.json/, mutate: (input) => { check(input, 1, 0).evidence = ['browser:unknown#the panel check'] } },
    { name: 'browser: a missing browser check is red', pattern: /declares check "missing panel check" 0 times/, mutate: (input) => { check(input, 1, 0).evidence = ['browser:panel#missing panel check'] } },
    { name: 'browser: env must equal the browser scenario env', pattern: /env default must equal the panel scenario env browser/, mutate: (input) => { check(input, 1, 0).env = 'default' } },
    { name: 'browser: an unregistered browser fault is red', pattern: /not registered in tests\/browser\/faults\.mjs/, mutate: (input) => { input.browserFaults = new Map() } },
    { name: 'browser: a ui invariant without browser evidence is red', pattern: /a ui invariant needs at least one browser: check or reproduction/, mutate: (input) => { input.catalog.invariants[1].checks = input.catalog.invariants[1].checks.filter((entry) => entry.lane !== 'browser') } },
    { name: 'browser: a duplicated browser check name is red', pattern: /browser scenario panel/, mutate: (input) => { input.browserLedgerProblems = ['browser scenario panel: the module declares check name "x" 2 times'] } },
    { name: 'browser: an unknown journey is red', pattern: /browser scenario panel: journey J-GONE is not in tests\/acceptance\/journeys\.json/, mutate: (input) => { input.browserManifest.scenarios[0].journeys = ['J-GONE'] } },
    { name: 'check: a zero budget target is red', pattern: /targetMs must be a positive number/, mutate: (input) => { check(input, 2, 0).targetMs = 0 } },
    { name: 'check: a budget check needs a metric', pattern: /needs metric from latency-ms\|count\|bytes/, mutate: (input) => { delete check(input, 2, 0).metric } },
    { name: 'check: a latency target map must match the baseline keys', pattern: /targetMs keys must match baselineMs keys/, mutate: (input) => { check(input, 2, 1).targetMs = { inbox: 1000 } } },
    { name: 'check: a latency target beyond the budget ratchet is red', pattern: /targetMs overview 85000 exceeds baselineMs overview 850 × BUDGET_RATCHET 3 = 2550/, mutate: (input) => { check(input, 2, 1).targetMs = { overview: 85000 } } },
    { name: 'check: a count budget check needs a numeric baseline and target', pattern: /needs a positive measured baseline/, mutate: (input) => { check(input, 2, 1).metric = 'count'; delete check(input, 2, 1).baseline; check(input, 2, 1).target = 1 } },
    { name: 'check: a count budget check must not declare targetMs', pattern: /must not declare targetMs/, mutate: (input) => { check(input, 2, 1).metric = 'count'; check(input, 2, 1).baseline = 2; check(input, 2, 1).target = 1 } },
    { name: 'check: a live evidence ref must name a live scenario', pattern: /is not a live-model scenario/, mutate: (input) => { check(input, 0, 4).state = 'passing'; check(input, 0, 4).evidence = ['live:chain#the chain check'] } },
    { name: 'check: a live evidence ref must name a declared check', pattern: /declares check "gone" 0 times/, mutate: (input) => { check(input, 0, 4).state = 'passing'; check(input, 0, 4).evidence = ['live:live-chain#gone'] } },
    { name: 'check: a live control must run in a keyless scenario', pattern: /must run in a keyless control scenario/, mutate: (input) => { check(input, 0, 4).state = 'passing'; check(input, 0, 4).evidence = ['live:live-chain#the live check']; check(input, 0, 4).negativeControl = { kind: 'fault', fault: 'live-check-control', description: 'x', expectedFailure: 'the live check' }; input.faults.set('live-check-control', { ...input.faults.get('live-check-control'), scenario: 'live-chain' }) } },
    { name: 'check: a budget evidence ref must name a budget check', pattern: /is not a budget check/, mutate: (input) => { check(input, 2, 1).state = 'passing'; check(input, 2, 1).evidence = ['budget:gone'] } },
    { name: 'check: a budget-fixture fault must be registered', pattern: /not registered in scripts\/evidence\/budget.mjs/, mutate: (input) => { check(input, 2, 1).state = 'passing'; check(input, 2, 1).evidence = ['budget:c-budget-pass']; check(input, 2, 1).negativeControl = { kind: 'budget-fixture', fault: 'gone', description: 'x', expectedFailure: 'c-budget-pass' } } },
    { name: 'check: a budget-fixture fault must measure the check', pattern: /measures c-budget, not c-budget-pass/, mutate: (input) => { check(input, 2, 1).state = 'passing'; check(input, 2, 1).evidence = ['budget:c-budget-pass']; check(input, 2, 1).negativeControl = { kind: 'budget-fixture', fault: 'c-budget-over', description: 'x', expectedFailure: 'c-budget-pass' } } },
    { name: 'check: a budget-fixture expectedFailure is the metric id', pattern: /expectedFailure must equal the metric id/, mutate: (input) => { check(input, 2, 1).state = 'passing'; check(input, 2, 1).evidence = ['budget:c-budget-pass']; check(input, 2, 1).negativeControl = { kind: 'budget-fixture', fault: 'c-budget-pass-over', description: 'x', expectedFailure: 'other' }; input.budgetFaults.set('c-budget-pass-over', { id: 'c-budget-pass-over', metric: 'c-budget-pass', description: 'x' }) } },
    { name: 'check: a passing check needs a negative control', pattern: /a passing check must declare a fault negativeControl/, mutate: (input) => { delete check(input, 0, 1).negativeControl } },
    { name: 'check: a missing check cannot carry a negative control', pattern: /only a passing check may declare a negativeControl/, mutate: (input) => { check(input, 0, 0).negativeControl = { kind: 'mutation', description: 'x', expectedFailure: 'y' } } },
    { name: 'check: a negative control needs its failure fragment', pattern: /negativeControl needs an expectedFailure fragment/, mutate: (input) => { check(input, 1, 0).negativeControl = { kind: 'mutation', description: 'x' } } },
    { name: 'check: a negative control kind must match its lane', pattern: /a unit check needs negativeControl.kind mutation/, mutate: (input) => { check(input, 1, 1).negativeControl.kind = 'fault' } },
    { name: 'check: a unit negative control needs its mutation test', pattern: /a mutation negative control needs tests\/acceptance\/negative\/b-gone\.test\.mjs/, mutate: (input) => { check(input, 1, 1).id = 'b-gone' } },
    { name: 'check: a seam passing check needs a mutation control', pattern: /a seam check needs negativeControl.kind mutation/, mutate: (input) => { check(input, 0, 3).negativeControl.kind = 'fault' } },
    { name: 'check: a seam passing check without any control is red', pattern: /a passing check must declare a mutation negativeControl/, mutate: (input) => { delete check(input, 0, 3).negativeControl } },
    { name: 'check: a mutation control needs its meta test', pattern: /a mutation negative control needs tests\/acceptance\/negative\/a-seam-gone\.test\.mjs/, mutate: (input) => { check(input, 0, 3).id = 'a-seam-gone' } },
    { name: 'check: a transcript claim must be registered', pattern: /transcript evidence transcript:presets#gone must name exactly one claim/, mutate: (input) => { check(input, 0, 5).evidence = ['transcript:presets#gone'] } },
    { name: 'check: a malformed transcript reference is red', pattern: /must be transcript:<suite>#<claim>/, mutate: (input) => { check(input, 0, 5).evidence = ['transcript:presets'] } },
    { name: 'check: a transcript fault must come from the transcript registry', pattern: /not registered in tests\/acceptance\/transcripts\/faults\.mjs/, mutate: (input) => { check(input, 0, 5).negativeControl.fault = 'chain-fault' } },
    { name: 'check: a keyless fault must come from the E2E registry', pattern: /not registered in tests\/e2e\/support\/faults\.mjs/, mutate: (input) => { check(input, 0, 1).negativeControl.fault = 'presets-reviewer-extra-tool' } },
    { name: 'check: a transcript fault must break the cited claim', pattern: /breaks presets#master-no-unsolicited-followup, but the check does not cite/, mutate: (input) => { check(input, 0, 5).negativeControl.fault = 'presets-master-followup-promise' } },
    { name: 'check: a transcript fault expectedFailure must equal its claim key', pattern: /expectedFailure must equal its claim key/, mutate: (input) => { check(input, 0, 5).negativeControl.expectedFailure = 'something else' } },
    { name: 'check: a fault control needs a registered fault', pattern: /negativeControl.fault gone is not registered/, mutate: (input) => { check(input, 0, 1).negativeControl.fault = 'gone' } },
    { name: 'check: a fault expectedFailure must name the fault check', pattern: /expectedFailure must equal the fault's check name/, mutate: (input) => { check(input, 0, 1).negativeControl.expectedFailure = 'something else' } },
    { name: 'check: a fault must run in the cited scenario', pattern: /runs in live-chain, but the check cites chain/, mutate: (input) => { input.faults.set('chain-fault', { ...input.faults.get('chain-fault'), scenario: 'live-chain', check: 'the live check' }); check(input, 0, 1).negativeControl.expectedFailure = 'the live check' } },
    { name: 'status: holds with a missing check is red', pattern: /declared status holds does not match the evidence-computed unverified/, mutate: (input) => { input.catalog.invariants[1].checks[0].state = 'missing'; input.catalog.invariants[1].checks[0].evidence = [] } },
    { name: 'status: holds with an unconfirmed reproduction is red', pattern: /declared status holds does not match the evidence-computed unverified/, mutate: (input) => { input.catalog.invariants[1].reproductions = [{ id: 'r1', lane: 'unit', env: 'default', description: 'd', expectedFailure: 'f', owner: ['v0.6/T2'], evidence: ['tests/a.test.mjs#a works'] }] } },
    { name: 'status: a passing invariant declared unverified is red', pattern: /declared status unverified does not match the evidence-computed holds/, mutate: (input) => { input.catalog.invariants[1].status = 'unverified' } },
    { name: 'status: a matched reproduction on an unverified invariant is red', pattern: /declared status unverified does not match the evidence-computed violated/, mutate: (input) => { input.catalog.invariants[2].reproductions = [{ id: 'r2', lane: 'unit', env: 'default', description: 'd', expectedFailure: 'f', owner: ['v0.6/T2'], evidence: ['tests/a.test.mjs#a works'] }]; input.evidence.reproductions.push({ id: 'r2', invariant: 'INV-C-1', lane: 'unit', env: 'default', evidence: ['tests/a.test.mjs#a works'], expectedFailure: 'f', passed: true, matched: true }) } },
    { name: 'status: a failed negative control demotes a holds claim', pattern: /declared status holds does not match the evidence-computed unverified/, mutate: (input) => { input.evidence.checks[1].negativeControl.passed = false } },
    { name: 'status: a violated invariant needs a finding or KI', pattern: /must cite at least one finding or KI/, mutate: (input) => { input.catalog.invariants[0].sources = ['docs/plan/v0.1/PLAN.md'] } },
    { name: 'status: a violated invariant needs an owner', pattern: /must name its owner/, mutate: (input) => { input.catalog.invariants[0].owner = [] } },
    { name: 'status: an unverified invariant needs a nextAction', pattern: /unverified invariant needs a nextAction/, mutate: (input) => { delete input.catalog.invariants[2].nextAction } },
    { name: 'status: an unverified invariant needs an unproven check', pattern: /must name at least one missing or blocked check/, mutate: (input) => { input.catalog.invariants[2].checks = [structuredClone(input.catalog.invariants[1].checks[0])] } },
    { name: 'status: a check must run in a default fidelity environment', pattern: /no check runs in a default fidelity environment/, mutate: (input) => { for (const entry of input.catalog.invariants[0].checks) entry.env = 'work' } },
    { name: 'status: holds needs proof from a default fidelity environment', pattern: /no check runs in a default fidelity environment/, mutate: (input) => { check(input, 1, 1).env = 'work'; check(input, 1, 0).env = 'work' } },
    { name: 'reproduction: a bad lane is red', pattern: /reproduction:r1: lane smoke is not allowed/, mutate: (input) => { input.catalog.invariants[0].reproductions = [{ id: 'r1', lane: 'smoke', env: 'default', description: 'd', expectedFailure: 'f', owner: ['v0.6/T2'], evidence: ['tests/a.test.mjs#a works'] }] } },
    { name: 'reproduction: a missing expectedFailure is red', pattern: /expectedFailure is required/, mutate: (input) => { input.catalog.invariants[0].reproductions = [{ id: 'r1', lane: 'unit', env: 'default', description: 'd', owner: ['v0.6/T2'], evidence: ['tests/a.test.mjs#a works'] }] } },
    { name: 'reproduction: an unknown env is red', pattern: /env nowhere is not registered/, mutate: (input) => { input.catalog.invariants[0].reproductions = [{ id: 'r1', lane: 'unit', env: 'nowhere', description: 'd', expectedFailure: 'f', owner: ['v0.6/T2'], evidence: ['tests/a.test.mjs#a works'] }] } },
    { name: 'journey: a duplicate id is red', pattern: /duplicate journey id/, mutate: (input) => { input.journeys.journeys.push(structuredClone(journey(input))) } },
    { name: 'journey: a malformed id is red', pattern: /id must match J-/, mutate: (input) => { journey(input).id = 'A'; input.catalog.invariants.forEach((entry) => { entry.journeys = ['A'] }) } },
    { name: 'journey: a missing title is red', pattern: /title is required/, mutate: (input) => { journey(input).title = '' } },
    { name: 'journey: empty steps are red', pattern: /steps must be a non-empty array/, mutate: (input) => { journey(input).steps = [] } },
    { name: 'journey: a path outside src is red', pattern: /path README\.md must be under src\//, mutate: (input) => { journey(input).paths = ['README.md'] } },
    { name: 'journey: the catch-all path is red', pattern: /is the catch-all glob/, mutate: (input) => { journey(input).paths = ['src/**'] } },
    { name: 'journey: a path matching nothing is red', pattern: /path src\/gone\/\*\* matches no product source file/, mutate: (input) => { journey(input).paths = [...journey(input).paths, 'src/gone/**'] } },
    { name: 'journey: an unregistered required env is red', pattern: /required env unregistered-env is not registered/, mutate: (input) => { journey(input).requiredEnvs = ['unregistered-env'] } },
    { name: 'journey: a missing source is red', pattern: /source docs\/gone\.md does not exist/, mutate: (input) => { journey(input).source = 'docs/gone.md' } },
    { name: 'journey: an unknown invariant is red', pattern: /invariant INV-GONE-1 is not in tests\/acceptance\/invariants\.json/, mutate: (input) => { journey(input).invariants = ['INV-GONE-1'] } },
    { name: 'journey: the back-link must exist on both sides', pattern: /does not list this invariant back/, mutate: (input) => { journey(input).invariants = journey(input).invariants.filter((id) => id !== 'INV-B-1') } },
    { name: 'journey: core must be a boolean when present', pattern: /core must be a boolean when present/, mutate: (input) => { journey(input).core = 'yes' } },
    { name: 'journey: a core journey needs the default environment', pattern: /a core journey's requiredEnvs must include default/, mutate: (input) => { journey(input).requiredEnvs = ['work'] } },
    { name: 'manifest: a scenario must declare its journeys', pattern: /journeys must be a non-empty array of journey ids/, mutate: (input) => { delete input.manifest.scenarios[0].journeys } },
    { name: 'manifest: a scenario journey must resolve to the catalog', pattern: /manifest scenario chain: journey J-GONE is not in tests\/acceptance\/journeys\.json/, mutate: (input) => { input.manifest.scenarios[0].journeys = ['J-GONE'] } },
    { name: 'core journey: no E2E evidence at all is red', pattern: /core journey J-A has no E2E evidence/, mutate: (input) => { check(input, 0, 1).evidence = ['tests/a.test.mjs#a works'] } },
    { name: 'core journey: variant-only E2E evidence is red', pattern: /core journey J-A has no keyless default E2E evidence from a scenario that declares it/, mutate: (input) => { input.manifest.scenarios[0].env = 'work'; check(input, 0, 1).env = 'work' } },
    { name: 'coverage: an unclaimed source file is red', pattern: /src\/orphan\.ts: no journey path covers this product source file/, mutate: (input) => { input.sourceFiles = [...input.sourceFiles, 'src/orphan.ts'] } },
    { name: 'notes: an unknown invariant reference is red', pattern: /unknown invariant id INV-GONE-1/, mutate: (input) => { input.notes = [{ path: '.agents/notes/proposed/testing/2026-01-01-x.md', text: 'INV-GONE-1\n' }] } },
    { name: 'notes: an empty invariant impact is red', pattern: /## Invariant impact is empty/, mutate: (input) => { input.notes = [{ path: '.agents/notes/proposed/testing/2026-01-01-x.md', text: '## Invariant impact\n\n## Alternatives considered\n' }] } },
    { name: 'notes: an impact section must list ids or state none', pattern: /must list invariant ids or state that the change does not alter a product invariant/, mutate: (input) => { input.notes = [{ path: '.agents/notes/proposed/testing/2026-01-01-x.md', text: '## Invariant impact\n\nThings change.\n\n## Alternatives considered\n' }] } },
    { name: 'notes: a record dated on or after the cutoff needs its impact section', pattern: /## Invariant impact is required for records dated on or after 2026-12-01/, mutate: (input) => { input.notes = [{ path: '.agents/notes/proposed/testing/2026-12-02-x.md', text: '# Proposal: x\n\n## Problem\n\np\n' }] } },
    { name: 'templates: a missing impact section is red', pattern: /missing ## Invariant impact/, mutate: (input) => { input.templates = [input.templates[0]]; input.templates[0].text = input.templates[0].text.replace('## Invariant impact', '## Something else') } },
    { name: 'templates: the impact section must sit between proposal and alternatives', pattern: /must sit between ## Proposal and ## Alternatives considered/, mutate: (input) => { input.templates[0].text = input.templates[0].text.replace('## Invariant impact\n\n<impact>\n\n', '').replace('## Problem', '## Invariant impact\n\n<impact>\n\n## Problem') } },
  ]
}

/**
 * Names of self-test cases that did not go red.
 *
 * The unmutated synthetic contract must be green first; a rule that fails the
 * baseline cannot prove that it detects its own counterexample.
 *
 * @returns {string[]} Failed case names; empty when every control went red.
 */
export function invariantSelfTestFailures() {
  const failures = []
  const baseline = invariantCatalogProblems(syntheticInvariantContract())
  if (baseline.length > 0) {
    baseline.forEach((problem) => failures.push(`green baseline: ${problem}`))
  }
  for (const testCase of invariantSelfTestCases()) {
    const problems = invariantCatalogProblems(syntheticInvariantContract(testCase.mutate))
    if (testCase.accept === true) {
      if (problems.length > 0) failures.push(testCase.name)
      continue
    }
    if (!problems.some((problem) => testCase.pattern.test(problem))) failures.push(testCase.name)
  }
  return failures
}
