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
} from '../../tools/invariant-evidence.mjs'
import { scenarioCheckNames } from '../../tests/e2e/support/checks.mjs'
import { catalogSha256 } from '../../tests/e2e/support/catalog.mjs'
import { tapTestFailed } from '../acceptance/negative/support.mjs'

/**
 * The release evidence contract.
 *
 * `tests/acceptance/evidence/release.json` is the only release evidence source;
 * this test proves the committed report matches the catalog structure, and that
 * each structural and freshness rule rejects its own synthetic counterexample.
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
    toolVersion: { source: 'tests/guards/tool-schema-budget.test.mjs', schemaBudgetBytes: 19308 },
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
  mutate(report)
  return releaseEvidenceProblems({
    report,
    catalog: SYNTHETIC_CATALOG,
    packageVersion: '1.0.0',
    mode: 'full',
    headSha: 'a'.repeat(40),
    headAncestor: true,
    changedPathsSinceHead: [],
    catalogSha256: 'd'.repeat(64),
    currentDiffSha256: 'b'.repeat(64),
    currentArtifactSha256: 'c'.repeat(64),
    ...freshness,
  })
}

test('the committed release evidence matches the catalog structure', () => {
  const report = JSON.parse(read('tests/acceptance/evidence/release.json'))
  assert.deepEqual(releaseEvidenceProblems({ report, catalog, packageVersion }), [])
})

test('the synthetic evidence fixture is green', () => {
  assert.deepEqual(structureProblems(), [])
  assert.deepEqual(fullProblems(), [])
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
  assert.ok(structureProblems((report) => { report.formatVersion = 2 }).some((problem) => problem.includes('formatVersion must be 1')))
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
