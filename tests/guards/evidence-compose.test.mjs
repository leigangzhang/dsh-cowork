import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseEvidenceProblems } from '../../tools/invariant-evidence.mjs'
import {
  REQUIRED_LANES,
  composeReleaseEvidence,
  laneRunProblems,
  requiredLanes,
} from '../../scripts/evidence/evidence-compose.mjs'
import { gitDiffSha256, gitHeadSha } from '../../scripts/evidence/git-state.mjs'
import { laneIdentity, readLaneResults, writeLaneResult } from '../../scripts/evidence/lane-result.mjs'

/**
 * The compose contract.
 *
 * A fixture repository proves that lane results rebuild the legacy
 * `release.json` shape and pass the structure gate; the CLI proves that a
 * missing lane and mismatched identities are non-zero refusals that write
 * nothing.
 */

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const TIMESTAMP = '2026-01-01T00:00:00.000Z'
const DENY_WRITE = () => { throw new Error('the compose fixture must not pack or probe a host') }

const CATALOG = {
  formatVersion: 2,
  invariants: [{
    id: 'INV-FIXTURE-1',
    severity: 'high',
    statement: 'fixture statement',
    rationale: 'fixture rationale',
    owner: ['R1'],
    decisions: [],
    sources: [],
    journeys: [],
    reach: ['state'],
    status: 'holds',
    checks: [
      { id: 'unit-check', lane: 'unit', env: 'default', state: 'passing', description: 'd', evidence: ['tests/a.test.mjs#a works'], negativeControl: { kind: 'mutation', description: 'd', expectedFailure: 'frag-unit' } },
      { id: 'e2e-check', lane: 'keyless-e2e', env: 'default', state: 'passing', description: 'd', evidence: ['e2e:e2e-x#x'], negativeControl: { kind: 'fault', description: 'd', expectedFailure: 'frag-e2e' } },
      { id: 'browser-check', lane: 'browser', env: 'default', state: 'passing', description: 'd', evidence: ['browser:browser-x#x'], negativeControl: { kind: 'fault', description: 'd', expectedFailure: 'frag-browser' } },
      { id: 'live-check', lane: 'live', env: 'default', state: 'passing', description: 'd', evidence: ['live:live-x#x'], negativeControl: { kind: 'fault', description: 'd', expectedFailure: 'frag-live' } },
    ],
    reproductions: [],
  }],
}

const LIVE_SECTION = {
  command: 'npm run test:e2e:live',
  generatedAt: TIMESTAMP,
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
}

const BUDGET_SECTION = {
  command: 'npm run test:budget',
  generatedAt: TIMESTAMP,
  env: 'budget',
  warmup: 3,
  samples: 20,
  result: 'pass',
  metrics: {},
}

function commandLine(command) {
  return { command, exitCode: 0, startedAt: TIMESTAMP, finishedAt: TIMESTAMP }
}

/** The lane payloads a complete record run for {@link CATALOG} produces. */
function lanePayloads() {
  return {
    build: { commands: [commandLine('npm run build'), commandLine('npm run build')] },
    unit: {
      tests: { 'tests/a.test.mjs': { 'a works': true } },
      commands: [commandLine('node --test --test-reporter=tap tests/a.test.mjs')],
    },
    e2e: {
      scenarios: [{ id: 'e2e-x', checks: [{ name: 'x', passed: true }] }],
      commands: [commandLine('node scripts/evidence/e2e.mjs --out <tmp>/run.json')],
    },
    browser: {
      scenarios: [{ id: 'browser-x', checks: [{ name: 'x', passed: true }] }],
      commands: [commandLine('DSH_BROWSER_STRICT=1 node scripts/evidence/browser-panel.mjs --json <tmp>/browser.json')],
    },
    live: {
      live: LIVE_SECTION,
      commands: [commandLine('node scripts/evidence/e2e.mjs --mode live --out <tmp>/live.json')],
    },
    budget: {
      budgets: BUDGET_SECTION,
      commands: [commandLine('node scripts/evidence/budget.mjs --json <tmp>/budget.json')],
    },
    negative: {
      controls: [
        { id: 'unit-check', lane: 'unit', passed: true, expectedFailure: 'frag-unit', evidence: 'mutation ran' },
        { id: 'e2e-check', lane: 'keyless-e2e', passed: true, expectedFailure: 'frag-e2e', evidence: 'fault ran' },
        { id: 'browser-check', lane: 'browser', passed: true, expectedFailure: 'frag-browser', evidence: 'fault ran' },
        { id: 'live-check', lane: 'live', passed: true, expectedFailure: 'frag-live', evidence: 'fault ran' },
      ],
      commands: [commandLine('node scripts/evidence/negative-controls.mjs --json <tmp>/negative.json')],
    },
    reproduction: {
      reproductions: [],
      commands: [commandLine('node tests/acceptance/reproductions/index.mjs --json <tmp>/reproduce.json')],
    },
  }
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

/** A committed fixture repository with one synthetic catalog and lane result set. */
function fixtureRepo({ runId = 'run-fixture' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-compose-'))
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'compose@example.invalid'])
  git(dir, ['config', 'user.name', 'compose'])
  writeFileSync(join(dir, '.gitignore'), '.dsh-cowork/\ncoverage/\n')
  writeFileSync(join(dir, 'package.json'), '{"name":"compose-fixture","version":"1.0.0"}\n')
  mkdirSync(join(dir, 'tests/acceptance'), { recursive: true })
  writeFileSync(join(dir, 'tests/acceptance/invariants.json'), `${JSON.stringify(CATALOG, null, 2)}\n`)
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'lib/index.js'), 'export const built = 1\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'fixture'])
  const identity = laneIdentity(dir)
  for (const [gateId, results] of Object.entries(lanePayloads())) {
    writeLaneResult({
      cwd: dir,
      gateId,
      runId,
      identity,
      command: results.commands[0],
      results,
      inputsSha256: {},
    })
  }
  return { dir, runId, identity, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('compose rebuilds the legacy release.json shape from lane results', async () => {
  const fixture = fixtureRepo()
  try {
    const report = await composeReleaseEvidence({
      cwd: fixture.dir,
      runId: fixture.runId,
      outPath: 'tests/acceptance/evidence/release.json',
      pack: () => ({ artifactSha256: 'c'.repeat(64) }),
      hostVersion: () => 'dsh-fixture',
      catalogDigest: async () => 'd'.repeat(64),
      log: () => {},
    })
    assert.deepEqual(releaseEvidenceProblems({ report, catalog: CATALOG, packageVersion: '1.0.0' }), [])
    assert.deepEqual(Object.keys(report).sort(), [
      'artifactSha256', 'baseSha', 'budgets', 'catalogSha256', 'checks', 'command', 'commands',
      'diffSha256', 'dshVersion', 'formatVersion', 'generatedAt', 'headSha', 'live',
      'nodeVersion', 'notRun', 'pluginVersion', 'porcelain', 'reproductions', 'summary',
    ].sort())
    assert.deepEqual(Object.keys(report.checks[0]).sort(), ['env', 'evidence', 'id', 'invariant', 'lane', 'negativeControl', 'status'])
    assert.equal(report.command, 'npm run evidence:record')
    assert.deepEqual(report.checks.map((check) => check.id), ['unit-check', 'e2e-check', 'browser-check', 'live-check'])
    assert.equal(report.commands.length, 9)
    assert.equal(report.commands[0].command, 'npm run build')
    assert.equal(report.commands.at(-1).command, 'npm run build')
    assert.deepEqual(report.reproductions, [])
    assert.deepEqual(report.live, LIVE_SECTION)
    assert.deepEqual(report.budgets, BUDGET_SECTION)
    assert.deepEqual(report.summary.invariants, { holds: 1, violated: 0, unverified: 0 })
    assert.deepEqual(report.porcelain, [])
    const written = JSON.parse(readFileSync(join(fixture.dir, 'tests/acceptance/evidence/release.json'), 'utf8'))
    assert.deepEqual(written, report)
  } finally {
    fixture.cleanup()
  }
})

test('a failed or mismatched lane is refused before composition', () => {
  const fixture = fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    assert.deepEqual(laneRunProblems({ lanes, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir }), [])
    const failed = new Map(lanes)
    failed.set('unit', { ...lanes.get('unit'), command: { ...lanes.get('unit').command, exitCode: 1 } })
    assert.ok(laneRunProblems({ lanes: failed, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir })
      .some((problem) => problem.includes('the recorded command exited 1')))
    const mismatched = new Map(lanes)
    mismatched.set('browser', { ...lanes.get('browser'), identity: { ...lanes.get('browser').identity, artifactSha256: 'f'.repeat(64) } })
    assert.ok(laneRunProblems({ lanes: mismatched, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir })
      .some((problem) => problem.includes('identity.artifactSha256 does not match')))
    const missing = new Map(lanes)
    missing.delete('live')
    assert.ok(laneRunProblems({ lanes: missing, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir })
      .some((problem) => problem.includes('lane result live.json is missing')))
  } finally {
    fixture.cleanup()
  }
})

test('requiredLanes adds transcripts only when a passing check cites one', () => {
  assert.deepEqual(requiredLanes(CATALOG), [...REQUIRED_LANES])
  const withTranscript = structuredClone(CATALOG)
  withTranscript.invariants[0].checks.push({
    id: 'transcript-check',
    lane: 'transcript',
    env: 'default',
    state: 'passing',
    description: 'd',
    evidence: ['transcript:suite#claim'],
    negativeControl: { kind: 'fault', description: 'd', expectedFailure: 'frag-transcript' },
  })
  assert.deepEqual(requiredLanes(withTranscript), [...REQUIRED_LANES, 'transcripts'])
})

test('the CLI refuses a run with no lane results and writes nothing', () => {
  const runId = `guard-compose-missing-${String(process.pid)}`
  const result = spawnSync(process.execPath, ['scripts/evidence/evidence-compose.mjs', '--run', runId], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, new RegExp(`lane result build\\.json is missing under \\.dsh-cowork/lanes/${runId}`))
  assert.match(result.stderr, /is not composable/)
})

test('the CLI refuses lanes whose identity disagrees, before packing', () => {
  const runId = `guard-compose-mismatch-${String(process.pid)}`
  const directory = join(repoRoot, '.dsh-cowork', 'lanes', runId)
  mkdirSync(directory, { recursive: true })
  try {
    const identity = { headSha: gitHeadSha(repoRoot), artifactSha256: 'a'.repeat(64), diffSha256: gitDiffSha256(repoRoot) }
    const command = commandLine('node fixture')
    for (const gateId of REQUIRED_LANES) {
      const lane = {
        formatVersion: 1,
        gateId,
        runId,
        identity: gateId === 'e2e' ? { ...identity, artifactSha256: 'b'.repeat(64) } : identity,
        command,
        results: {},
        inputsSha256: {},
      }
      writeFileSync(join(directory, `${gateId}.json`), `${JSON.stringify(lane, null, 2)}\n`)
    }
    const result = spawnSync(process.execPath, ['scripts/evidence/evidence-compose.mjs', '--run', runId, '--out', join(directory, 'release.json')], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /lane e2e: identity\.artifactSha256 does not match lane build/)
    assert.equal(existsSync(join(directory, 'release.json')), false, 'the refusal writes no report')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
