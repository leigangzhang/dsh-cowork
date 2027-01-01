import { BUILD_CHECK_GATES, DIGEST_VERSION, HOST_CHECK_NAMES } from '../../scripts/lib/build-record.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computedInvariantStatus,
  evidenceSummary,
  isEvidenceOnlyPath,
  releaseEvidenceProblems,
  reuseFreshnessProblems,
} from '../../tools/invariant-evidence.mjs'
import { scenarioCheckNames } from '../../scripts/lib/checks.mjs'
import { catalogSha256 } from '../../scripts/lib/catalog.mjs'
import { tapTestFailed } from '../acceptance/negative/support.mjs'
import { execFileSync } from 'node:child_process'

/**
 * The release evidence contract.
 *
 * `tests/acceptance/evidence/release.json` is the only release evidence source;
 * this test proves the committed report matches the catalog structure, and that
 * each structural and freshness rule rejects its own synthetic counterexample.
 * The reuse tests pin the E6 increment: a command row reused from an ancestor
 * HEAD is stale once a path changed since that HEAD falls inside its gate's
 * inputs, and the message names the gate, both HEADs, and the paths.
 */

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const packageVersion = JSON.parse(read('package.json')).version
const catalog = JSON.parse(read('tests/acceptance/invariants.json'))

const CHECK = {
  id: 'a-unit',
  lane: 'unit',
  env: 'default',
  state: 'passing',
  description: 'd',
  evidence: ['tests/a.test.mjs#a works'],
  negativeControl: { kind: 'mutation', description: 'd', expectedFailure: 'a works' },
}
const SYNTHETIC_CATALOG = {
  invariants: [
    {
      id: 'INV-A-1',
      severity: 'high',
      status: 'holds',
      checks: [CHECK],
      reproductions: [],
    },
    {
      id: 'INV-B-1',
      severity: 'low',
      status: 'violated',
      checks: [{ ...CHECK, id: 'b-unit', evidence: ['tests/a.test.mjs#a works'] }],
      reproductions: [{ id: 'b-repro', lane: 'unit', env: 'default', evidence: ['tests/a.test.mjs#a works'], expectedFailure: 'a works' }],
    },
  ],
}
const REPORT = {
  formatVersion: 1,
  generatedAt: '2026-01-01T00:00:00.000Z',
  command: 'npm run evidence:record',
  headSha: 'a'.repeat(40),
  baseSha: null,
  diffSha256: 'b'.repeat(64),
  porcelain: [],
  artifactSha256: 'c'.repeat(64),
  catalogSha256: 'd'.repeat(64),
  pluginVersion: '1.0.0',
  dshVersion: '1.0.0',
  hosts: [
    { role: 'floor', version: '1.0.0', binarySha256: 'f'.repeat(64), gates: ['test-host-smoke-floor', 'test-e2e-floor'] },
    { role: 'latest', version: '1.0.0', binarySha256: 'e'.repeat(64), gates: ['test-host-smoke', 'test-e2e'] },
  ],
  nodeVersion: 'v22.0.0',
  commands: [{ command: 'npm test', exitCode: 0, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z' }],
  checks: [
    {
      id: 'a-unit',
      invariant: 'INV-A-1',
      lane: 'unit',
      env: 'default',
      status: 'passing',
      evidence: ['tests/a.test.mjs#a works'],
      negativeControl: { kind: 'mutation', expectedFailure: 'a works', passed: true, evidence: 'ran' },
    },
    {
      id: 'b-unit',
      invariant: 'INV-B-1',
      lane: 'unit',
      env: 'default',
      status: 'passing',
      evidence: ['tests/a.test.mjs#a works'],
      negativeControl: { kind: 'mutation', expectedFailure: 'a works', passed: true, evidence: 'ran' },
    },
  ],
  reproductions: [
    {
      id: 'b-repro',
      invariant: 'INV-B-1',
      lane: 'unit',
      env: 'default',
      evidence: ['tests/a.test.mjs#a works'],
      expectedFailure: 'a works',
      passed: true,
      matched: true,
      detail: 'reproduced',
    },
  ],
  live: {
    command: 'npm run test:e2e:live',
    generatedAt: '2026-01-01T00:00:00.000Z',
    model: { provider: 'deepseek-official', model: 'deepseek-flash', effort: 'high' },
    promptVersion: { source: 'tests/acceptance/transcripts/snapshots.json', preset: 'cowork-master', sha256: 'e'.repeat(64) },
    // Mirrors the current TOOL_SCHEMA_BUDGET_BYTES; the gate only requires a
    // positive integer, so the fixture stays a frozen sample of the live section.
    toolVersion: { source: 'tests/guards/tool-schema-budget.test.mjs', schemaBudgetBytes: 27083 },
    trials: 1,
    passedTrials: 1,
    passRate: 1,
    tokens: { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    latencyMs: { llmMs: 100, ttftMs: 50 },
    costUsd: 0.001,
    pricing: { source: 'https://api-docs.deepseek.com/quick_start/pricing', checkedAt: '2026-12-02', peak: true, currency: 'USD', perMillionTokens: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 } },
    checks: [{ scenario: 'live-x', check: 'x', ran: 1, passedTrials: 1, attempted: 1, met: true }],
    failures: [],
  },
  budgets: {
    command: 'npm run test:budget',
    generatedAt: '2026-01-01T00:00:00.000Z',
    env: 'budget',
    warmup: 3,
    samples: 20,
    result: 'pass',
    metrics: {},
  },
  notRun: [],
  summary: {
    invariants: { holds: 1, violated: 1, unverified: 0 },
    bySeverity: {
      critical: { holds: 0, violated: 0, unverified: 0 },
      high: { holds: 1, violated: 0, unverified: 0 },
      medium: { holds: 0, violated: 0, unverified: 0 },
      low: { holds: 0, violated: 1, unverified: 0 },
    },
  },
}

/**
 * One structural evaluation with an optional mutation.
 *
 * @param {(report: object) => void} [mutate] Report mutation.
 * @returns {string[]} Problems.
 */
function structureProblems(mutate = () => {}) {
  const report = structuredClone(REPORT)
  mutate(report)
  return releaseEvidenceProblems({ report, catalog: SYNTHETIC_CATALOG, packageVersion: '1.0.0' })
}

/**
 * One full evaluation with an optional report mutation and freshness overrides.
 *
 * @param {object} input Freshness inputs.
 * @param {(report: object) => void} [input.mutate] Report mutation.
 * @returns {string[]} Problems.
 */
function fullProblems({ mutate = () => {}, ...freshness } = {}) {
  const report = structuredClone(REPORT)
  report.formatVersion = 2
  report.runId = 'run-fixture'
  report.measurementArtifact = { mode: 'measurement', digestVersion: DIGEST_VERSION, sha256: 'a'.repeat(64), fileCount: 5 }
  report.buildArtifact = { mode: 'release', digestVersion: DIGEST_VERSION, sha256: 'b'.repeat(64), fileCount: 4 }
  report.buildChecks = BUILD_CHECK_GATES.map(gateId => {
    const release = gateId === 'release-build' || gateId.startsWith('test-host-smoke')
    const host = report.hosts.find(row => row.gates.includes(gateId))
    return {
      runId: report.runId, headSha: report.headSha, gateId,
      artifact: { ...(release ? report.buildArtifact : report.measurementArtifact) },
      ...(release ? { tarballSha256: report.artifactSha256 } : {}),
      ...(host ? { host: { role: host.role, version: host.version, binarySha256: host.binarySha256 } } : {}),
      ...(gateId.startsWith('test-host-smoke') ? { installed: true, checks: HOST_CHECK_NAMES.map(name => ({ name, passed: true })) } : {}),
    }
  })
  report.commands = [
    ['build', 'npm run build'],
    ['test-unit', 'node --test tests/a.test.mjs'],
    ['test-unit', 'node --test tests/b.test.mjs'],
    ['test-e2e', 'node scripts/lanes/e2e.mjs'],
    ['test-browser', 'node scripts/lanes/browser-panel.mjs'],
    ['test-e2e-live', 'node scripts/lanes/e2e.mjs --mode live'],
    ['test-budget', 'node scripts/lanes/budget.mjs --json <tmp>/budget.json'],
    ['test-negative-controls', 'node scripts/lanes/negative-controls.mjs'],
    ['test-reproductions', 'node tests/acceptance/reproductions/index.mjs'],
    ['release-build', 'npm run release:build -- --run run-fixture'],
  ].map(([gateId, command]) => ({ ...REPORT.commands[0], command, gateId }))
  const currentBuildArtifact = { ...report.buildArtifact }
  mutate(report)
  return releaseEvidenceProblems({
    report,
    catalog: SYNTHETIC_CATALOG,
    packageVersion: '1.0.0',
    mode: 'full',
    currentBuildArtifact,
    headSha: 'a'.repeat(40),
    headAncestor: true,
    changedPathsSinceHead: [],
    catalogSha256: 'd'.repeat(64),
    currentDiffSha256: 'b'.repeat(64),
    currentArtifactSha256: 'c'.repeat(64),
    ...freshness,
  })
}

test('a passing transcript claim requires a matching command in both verification modes', () => {
  const catalog = structuredClone(SYNTHETIC_CATALOG)
  catalog.invariants[0].checks.push({ ...CHECK, id: 'claim', lane: 'transcript' })
  for (const mode of ['structure', 'full']) {
    const check = mutate => fullProblems({ catalog, mode, mutate })
    assert.ok(check(() => {}).some(problem => problem.includes('invalid reuse source for check-transcripts')))
    const addCommand = report => {
      report.commands.push({ ...report.commands[0], gateId: 'check-transcripts', command: 'node scripts/lanes/transcripts.mjs' })
    }
    assert.ok(!check(addCommand).some(problem => problem.includes('buildChecks:')))
    assert.ok(check(report => {
      addCommand(report)
      report.commands.at(-1).command = 'node other/transcripts.mjs'
    }).some(problem => problem.includes('invalid command owner')))
    assert.ok(check(report => {
      addCommand(report)
      report.commands.at(-1).reusedFrom = { gateId: 'check-transcripts', runId: 'prior', headSha: 'b'.repeat(40) }
    }).some(problem => problem.includes('invalid reuse source for check-transcripts')))
  }
})

test('the committed release evidence matches the catalog structure', () => {
  const report = JSON.parse(read('tests/acceptance/evidence/release.json'))
  assert.deepEqual(releaseEvidenceProblems({ report, catalog, packageVersion }), [])
})

test('the synthetic evidence fixture is green', () => {
  assert.deepEqual(structureProblems(), [])
  assert.deepEqual(fullProblems(), [])
})

test('full verification requires both host roles while structure accepts the pre-matrix report', () => {
  const withoutHosts = structuredClone(REPORT)
  delete withoutHosts.hosts
  assert.deepEqual(releaseEvidenceProblems({ report: withoutHosts, catalog: SYNTHETIC_CATALOG, packageVersion: '1.0.0' }), [], 'structure alone does not demand the matrix')
  assert.ok(fullProblems({ mutate: (report) => { delete report.hosts } })
    .some((problem) => /hosts\[\] is missing; a release needs one host record per role/u.test(problem)))
  assert.ok(fullProblems({ mutate: (report) => { report.hosts = report.hosts.filter((row) => row.role !== 'floor') } })
    .some((problem) => /hosts\[\] is missing the floor host record/u.test(problem)))
  assert.ok(fullProblems({ mutate: (report) => { report.hosts[0].binarySha256 = 'not-a-digest' } })
    .some((problem) => /binarySha256 must be a binary-path SHA-256/u.test(problem)))
})

test('v2 refuses disagreement between a producer, a consumer and the installed package', () => {
  for (const mutate of [
    report => { report.measurementArtifact.sha256 = 'd'.repeat(64) },
    report => { report.measurementArtifact.fileCount += 1 },
    report => { report.buildArtifact.sha256 = report.measurementArtifact.sha256 },
    report => { report.buildChecks.pop() },
    report => { report.buildChecks[0].runId = 'other' },
    report => { report.buildChecks.find(row => row.gateId === 'test-host-smoke').tarballSha256 = 'd'.repeat(64) },
  ]) assert.ok(fullProblems({ mutate }).length > 0)
  assert.ok(fullProblems({ mutate: report => { report.formatVersion = 1 } }).some(problem => problem.includes('requires formatVersion 2')))
})

test('v2 checks require complete smoke results and matching reuse provenance', () => {
  const changes = [
    report => { report.buildChecks.find(row => row.gateId === 'test-host-smoke').checks.pop() },
    report => { report.buildChecks.find(row => row.gateId === 'test-host-smoke-floor').checks[0].name = 'unknown' },
    report => { const checks = report.buildChecks.find(row => row.gateId === 'test-host-smoke').checks; checks[1] = checks[0] },
    report => { report.buildChecks.find(row => row.gateId === 'test-host-smoke').checks[0].detail = '/tmp/rr3-path-sentinel' },
    report => { report.commands[0].reusedFrom = { gateId: 'test-browser', runId: 'previous', headSha: 'a'.repeat(40) } },
    report => { report.commands[0].reusedFrom = { gateId: 'test-e2e', runId: 'previous', headSha: 'a'.repeat(40) } },
    report => { report.buildChecks.find(row => row.gateId === 'test-browser').reusedFrom = { gateId: 'test-browser', runId: 'previous', headSha: 'a'.repeat(40) } },
    report => { report.buildChecks.find(row => row.gateId === 'test-budget').reusedFrom = { gateId: 'test-budget', runId: 'previous', headSha: 'a'.repeat(40) } },
  ]
  for (const mode of ['structure', 'full']) {
    for (const mutate of changes) assert.ok(fullProblems({ mode, mutate }).some(message => message.includes('buildChecks')))
  }
})

function reuseGate(report, gateId) {
  const source = { gateId, runId: 'previous', headSha: report.headSha }
  const row = report.buildChecks.find(item => item.gateId === gateId)
  if (row) row.reusedFrom = source
  for (const command of report.commands) {
    if (command.gateId === gateId) command.reusedFrom = source
  }
  return source
}

test('v2 provenance is bound to every command and its gate in both verification modes', () => {
  const changes = [
    ['browser claims unit reuse', report => {
      report.commands.find(row => row.gateId === 'test-browser').reusedFrom = reuseGate(report, 'test-unit')
    }],
    ['one unit command omits reuse', report => {
      reuseGate(report, 'test-unit')
      delete report.commands.find(row => row.gateId === 'test-unit').reusedFrom
    }],
    ['one browser command omits reuse', report => {
      reuseGate(report, 'test-browser')
      const command = report.commands.find(row => row.gateId === 'test-browser')
      report.commands.push({ ...command, reusedFrom: undefined })
    }],
    ['release claims measurement reuse', report => {
      report.commands.at(-1).reusedFrom = reuseGate(report, 'build')
    }],
    ['browser renames its gate', report => {
      const browser = report.commands.find(row => row.gateId === 'test-browser')
      browser.gateId = 'test-unit'
      reuseGate(report, 'test-unit')
    }],
    ['browser has no command', report => {
      report.commands = report.commands.filter(row => row.gateId !== 'test-browser')
    }],
    ['browser has a different source run', report => {
      const source = reuseGate(report, 'test-browser')
      report.commands.find(row => row.gateId === 'test-browser').reusedFrom = { ...source, runId: 'other' }
    }],
    ['live changes to keyless mode', report => {
      report.commands.find(row => row.gateId === 'test-e2e-live').command = 'node scripts/lanes/e2e.mjs'
    }],
    ['measurement and release swap gates', report => {
      report.commands[0].gateId = 'release-build'
      report.commands.at(-1).gateId = 'build'
    }],
    ...['test-e2e', 'test-budget', 'release-build'].map(gateId => [gateId, report => reuseGate(report, gateId)]),
  ]
  const accepted = []
  for (const mode of ['structure', 'full']) {
    for (const [name, mutate] of changes) {
      if (!fullProblems({ mode, mutate }).some(message => message.includes('buildChecks'))) accepted.push(mode + ' ' + name)
    }
  }
  assert.deepEqual(accepted, [])
})

test('v2 accepts matching unit and measurement reuse and same-run floor provenance', () => {
  for (const mode of ['structure', 'full']) {
    const mutate = report => {
      for (const gateId of ['test-unit', 'build', 'test-browser']) reuseGate(report, gateId)
      const [floor, latest] = report.hosts
      floor.binarySha256 = latest.binarySha256
      floor.reusedFrom = latest.gates.map(gateId => ({ gateId, runId: report.runId, headSha: report.headSha }))
      for (const source of floor.reusedFrom) {
        const row = report.buildChecks.find(item => item.gateId === source.gateId + '-floor')
        row.host.binarySha256 = floor.binarySha256
        row.reusedFrom = source
      }
    }
    assert.deepEqual(fullProblems({ mode, mutate }), [])
  }
})

test('statuses are recomputed from the evidence rows', () => {
  assert.equal(computedInvariantStatus(SYNTHETIC_CATALOG.invariants[0], REPORT), 'holds')
  assert.equal(computedInvariantStatus(SYNTHETIC_CATALOG.invariants[1], REPORT), 'violated')
  assert.equal(computedInvariantStatus(SYNTHETIC_CATALOG.invariants[0], null), 'unverified')
  const failedControl = structuredClone(REPORT)
  failedControl.checks[0].negativeControl.passed = false
  assert.equal(computedInvariantStatus(SYNTHETIC_CATALOG.invariants[0], failedControl), 'unverified')
  assert.deepEqual(evidenceSummary(SYNTHETIC_CATALOG, REPORT).invariants, { holds: 1, violated: 1, unverified: 0 })
})

test('structure rejects every malformed identity and row shape', () => {
  assert.ok(structureProblems((report) => { report.formatVersion = 3 }).some((problem) => problem.includes('formatVersion must be 1')))
  assert.ok(structureProblems((report) => { report.headSha = 'short' }).some((problem) => problem.includes('headSha must be a full commit SHA')))
  assert.ok(structureProblems((report) => { report.commands = [] }).some((problem) => problem.includes('commands must be a non-empty array')))
  assert.ok(structureProblems((report) => { report.checks = [] }).some((problem) => problem.includes('has no measured row')))
  assert.ok(structureProblems((report) => { report.checks[0].status = 'missing' }).some((problem) => problem.includes('status must be passing')))
  assert.ok(structureProblems((report) => { report.checks[0].negativeControl.passed = false }).some((problem) => problem.includes('negative control must pass')))
  assert.ok(structureProblems((report) => { report.reproductions[0].matched = false }).some((problem) => problem.includes('captured failure must contain expectedFailure')))
  assert.ok(structureProblems((report) => { report.live = null }).some((problem) => problem.includes('live must be an object')))
  assert.ok(structureProblems((report) => { report.budgets = null }).some((problem) => problem.includes('budgets must be an object')))
  assert.ok(structureProblems((report) => { report.live.model = {} }).some((problem) => problem.includes('model.provider is required')))
  assert.ok(structureProblems((report) => { report.notRun = [{ lane: 'live', reason: 'x' }] }).some((problem) => problem.includes('live is measured in V8')))
  assert.ok(structureProblems((report) => { report.budgets.metrics.ghost = {} }).some((problem) => problem.includes('does not match a budget check')))
  assert.ok(structureProblems((report) => { report.summary.invariants.holds = 0 }).some((problem) => problem.includes('summary must equal')))
  assert.ok(structureProblems((report) => { report.checks.push({ ...report.checks[0], id: 'ghost', invariant: 'INV-A-1' }) }).some((problem) => problem.includes('does not match a passing check')))
})

test('freshness rejects a moved tree, a changed catalog, and a changed artifact', () => {
  assert.ok(fullProblems({ headSha: 'e'.repeat(40), headAncestor: false }).some((problem) => problem.includes('is not an ancestor of HEAD')))
  assert.ok(fullProblems({ headSha: 'e'.repeat(40), changedPathsSinceHead: ['src/app/apply.ts'] }).some((problem) => problem.includes('runtime files changed after the recorded head')))
  assert.deepEqual(fullProblems({ headSha: 'e'.repeat(40), changedPathsSinceHead: ['docs/testing.md', 'tests/acceptance/evidence/release.json'] }), [])
  assert.ok(fullProblems({ headSha: 'e'.repeat(40), changedPathsSinceHead: ['README.md'] }).some((problem) => problem.includes('runtime files changed after the recorded head')))
  assert.ok(fullProblems({ catalogSha256: 'e'.repeat(64) }).some((problem) => problem.includes('catalogSha256 does not match')))
  assert.ok(fullProblems({ currentDiffSha256: 'e'.repeat(64) }).some((problem) => problem.includes('diffSha256 does not match')))
  assert.ok(fullProblems({ currentArtifactSha256: 'e'.repeat(64) }).some((problem) => problem.includes('artifactSha256 does not match')))
  assert.ok(fullProblems({ mutate: (report) => { report.porcelain = ['src/app/apply.ts'] } }).some((problem) => problem.includes('clean worktree')))
})


/** A release report whose single command is reused from `headSha` at `gateId`. */
function reusedReport({ headSha, gateId = 'test-e2e', reusedFrom } = {}) {
  return {
    ...structuredClone(REPORT),
    commands: [{
      command: 'node scripts/lanes/e2e.mjs --out <tmp>/e2e.json',
      exitCode: 0,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
      reusedFrom: reusedFrom ?? { runId: 'run-2026-12-03-origin', headSha, gateId },
    }],
  }
}

/** One reuse-freshness evaluation with injectable git facts. */
function reuseProblems({ report, gateInputs = new Map([['test-e2e', ['tests/e2e/**']]]), headSha = 'f'.repeat(40), ancestor = true, changed = [] }) {
  return reuseFreshnessProblems({
    report,
    gateInputs,
    headSha,
    isAncestor: () => ancestor,
    changedPathsBetween: () => changed,
  })
}

test('reuse freshness accepts a current record and rejects every stale one', () => {
  const head = 'f'.repeat(40)
  assert.deepEqual(reuseProblems({ report: structuredClone(REPORT) }), [], 'a report without reuse records needs no check')
  assert.deepEqual(reuseProblems({ report: reusedReport({ headSha: head }), headSha: head }), [], 'a record from the current HEAD is current')
  assert.deepEqual(
    reuseProblems({ report: reusedReport({ headSha: 'e'.repeat(40) }), changed: ['src/app/apply.ts'] }),
    [],
    'a change outside the gate inputs does not expire the record',
  )
  assert.deepEqual(
    reuseProblems({
      report: reusedReport({ headSha: 'e'.repeat(40) }),
      changed: ['tests/acceptance/evidence/release.json', 'docs/testing.md'],
    }),
    [],
    'an evidence-only commit never expires a reused channel',
  )
  const stale = reuseProblems({
    report: reusedReport({ headSha: 'e'.repeat(40) }),
    changed: ['src/app/apply.ts', 'tests/e2e/scenarios/x.mjs'],
  })
  assert.equal(stale.length, 1)
  assert.match(stale[0], /gate test-e2e/u)
  assert.match(stale[0], /HEAD e{40}/u)
  assert.match(stale[0], /current HEAD f{40}/u)
  assert.match(stale[0], /tests\/e2e\/scenarios\/x\.mjs/u)
  assert.ok(!stale[0].includes('src/app/apply.ts'), 'the message lists only the intersecting paths')

  const nonAncestor = reuseProblems({ report: reusedReport({ headSha: 'e'.repeat(40) }), ancestor: false, changed: ['tests/e2e/x.mjs'] })
  assert.equal(nonAncestor.length, 1)
  assert.match(nonAncestor[0], /not an ancestor/u)

  const unknown = reuseProblems({ report: reusedReport({ headSha: 'e'.repeat(40), gateId: 'ghost' }) })
  assert.match(unknown[0], /does not declare that gate/u)

  const noInputs = reuseProblems({ report: reusedReport({ headSha: 'e'.repeat(40) }), gateInputs: new Map([['test-e2e', []]]) })
  assert.match(noInputs[0], /declares no inputs/u)

  const malformed = reuseProblems({ report: reusedReport({ reusedFrom: { runId: 'run-x', gateId: 'test-e2e' } }) })
  assert.match(malformed[0], /reusedFrom\.headSha must be a full commit SHA/u)
})

test('structure rejects a malformed reuse record before freshness runs', () => {
  const report = reusedReport({ headSha: 'e'.repeat(40) })
  report.commands[0].reusedFrom = { runId: 'run-x', gateId: 'test-e2e' }
  assert.ok(structureProblems((value) => { value.commands = report.commands }).some((problem) => problem.includes('commands[0].reusedFrom.headSha')))
  const missingRun = reusedReport({ reusedFrom: { headSha: 'e'.repeat(40), gateId: 'test-e2e' } })
  assert.ok(structureProblems((value) => { value.commands = missingRun.commands }).some((problem) => problem.includes('commands[0].reusedFrom.runId')))
})

/** Write one file and commit it in a temporary git repository. */
function commitRepo(dir, message) {
  execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', message], { stdio: 'ignore' })
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
}

test('a real changed path inside the reuse inputs marks that channel stale', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cowork-reuse-stale-'))
  try {
    execFileSync('git', ['-C', directory, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
    await mkdir(join(directory, 'tests/e2e'), { recursive: true })
    await writeFile(join(directory, 'tests/e2e/scenario.mjs'), 'export const first = 1\n')
    await writeFile(join(directory, 'README.md'), '# fixture\n')
    const originHead = commitRepo(directory, 'base')
    await writeFile(join(directory, 'tests/e2e/scenario.mjs'), 'export const second = 2\n')
    const head = commitRepo(directory, 'change the e2e scenario')
    const git = (args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim()
    const report = reusedReport({ headSha: originHead })
    const problems = reuseFreshnessProblems({
      report,
      gateInputs: new Map([['test-e2e', ['tests/e2e/**']]]),
      headSha: head,
      isAncestor: (prior) => {
        try {
          execFileSync('git', ['-C', directory, 'merge-base', '--is-ancestor', prior, head])
          return true
        } catch {
          return false
        }
      },
      changedPathsBetween: (prior) => git(['diff', '--name-only', '--no-renames', `${prior}..${head}`]).split('\n').filter(Boolean),
    })
    assert.equal(problems.length, 1)
    assert.match(problems[0], new RegExp(`HEAD ${originHead}`, 'u'))
    assert.match(problems[0], new RegExp(`current HEAD ${head}`, 'u'))
    assert.match(problems[0], /tests\/e2e\/scenario\.mjs/u)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('committing the evidence file keeps the reused channels current', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cowork-reuse-evidence-'))
  try {
    execFileSync('git', ['-C', directory, 'init', '-q', '-b', 'main'], { stdio: 'ignore' })
    await mkdir(join(directory, 'tests/e2e'), { recursive: true })
    await writeFile(join(directory, 'tests/e2e/scenario.mjs'), 'export const first = 1\n')
    const originHead = commitRepo(directory, 'base')
    await mkdir(join(directory, 'tests/acceptance/evidence'), { recursive: true })
    await writeFile(join(directory, 'tests/acceptance/evidence/release.json'), '{"recorded":true}\n')
    const evidenceHead = commitRepo(directory, 'record evidence')
    const git = (args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim()
    const evaluate = (head) => reuseFreshnessProblems({
      report: reusedReport({ headSha: originHead }),
      gateInputs: new Map([['test-e2e', ['tests/**']]]),
      headSha: head,
      isAncestor: () => true,
      changedPathsBetween: (prior) => git(['diff', '--name-only', '--no-renames', `${prior}..${head}`]).split('\n').filter(Boolean),
    })
    assert.deepEqual(evaluate(evidenceHead), [], 'the evidence-only commit must not expire the channel')
    await writeFile(join(directory, 'tests/e2e/scenario.mjs'), 'export const second = 2\n')
    const realHead = commitRepo(directory, 'change an input')
    const stale = evaluate(realHead)
    assert.equal(stale.length, 1)
    assert.match(stale[0], /tests\/e2e\/scenario\.mjs/u)
    assert.ok(!stale[0].includes('tests/acceptance/evidence/release.json'), 'the message names only the real input')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('the evidence-only path predicate names the neutral homes', () => {
  assert.equal(isEvidenceOnlyPath('docs/testing.md'), true)
  assert.equal(isEvidenceOnlyPath('tests/acceptance/evidence/release.json'), true)
  assert.equal(isEvidenceOnlyPath('.agents/notes/implemented/testing/x.md'), true)
  assert.equal(isEvidenceOnlyPath('tests/e2e/manifest.json'), false)
  assert.equal(isEvidenceOnlyPath('.agents/skills/code-review/SKILL.md'), false)
  assert.equal(isEvidenceOnlyPath('README.md'), false)
  assert.equal(isEvidenceOnlyPath('src/app/apply.ts'), false)
})

test('the catalog digest covers every e2e file except the evidence directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cowork-catalog-'))
  try {
    await writeFile(join(directory, 'a.json'), '{}\n')
    await mkdir(join(directory, 'evidence'))
    await writeFile(join(directory, 'evidence', 'record.json'), '{}\n')
    const first = await catalogSha256(directory)
    await writeFile(join(directory, 'evidence', 'record.json'), '{"changed":true}\n')
    assert.equal(await catalogSha256(directory), first, 'a recorded evidence file must not change the catalog identity')
    await writeFile(join(directory, 'a.json'), '{"changed":true}\n')
    assert.notEqual(await catalogSha256(directory), first, 'a catalog file change must change the identity')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a check name must be a live string literal, not a comment or a template', () => {
  const commented = scenarioCheckNames("// ctx.check('gone', true)\nctx.check('kept', true)\n")
  assert.deepEqual([...commented.names.keys()], ['kept'])
  assert.deepEqual(commented.problems, [])
  const dynamic = scenarioCheckNames('ctx.check(`dynamic-${x}`, true)\n')
  assert.ok(dynamic.problems.some((problem) => problem.includes('quoted literal')))
  const duplicate = scenarioCheckNames("ctx.check('a', true)\nctx.check('a', true)\n")
  assert.ok(duplicate.problems.some((problem) => problem.includes('2 times')))
})

test('a unit negative control counts only the named test as failed', () => {
  assert.equal(tapTestFailed('not ok 1 - target\nok 2 - sibling', 'target'), true)
  assert.equal(tapTestFailed('ok 1 - target\nnot ok 2 - sibling', 'target'), false)
  assert.equal(tapTestFailed('not ok 1 - target two', 'target'), false)
})
