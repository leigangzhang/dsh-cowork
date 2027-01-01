import { buildRunLedger, finalizeRecord } from '../../tools/gates/finalize.mjs'
import { GRAPH } from '../../tools/gates/modes.mjs'
import { BASE_EQUALS_HEAD_SKIP_REASON, collectIdentity, initialRecords } from '../../tools/gates/ledger.mjs'
import { HOST_CHECK_NAMES, withBuildLock } from '../../scripts/lib/build-record.mjs'
import { fixtureInputs, fixtureRecord } from './build-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseEvidenceProblems } from '../../tools/invariant-evidence.mjs'
import { laneCoverage } from '../../tools/release-gate.mjs'
import {
  catalogDigestOf,
  verifyStagedEvidence,
  REQUIRED_LANES,
  composeReleaseEvidence,
  composeReport,
  laneRunProblems,
  packArtifact,
  requiredLanes,
} from '../../scripts/evidence/evidence-compose.mjs'
import { gitDiffSha256, gitHeadSha, sha256 } from '../../scripts/lib/identity.mjs'
import { laneIdentity, readLaneResults, writeLaneResult } from '../../scripts/lib/lane-result.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

/**
 * The compose contract.
 *
 * A fixture repository proves that lane results rebuild the legacy
 * `release.json` shape and pass the structure gate; the CLI proves that a
 * missing lane and mismatched identities are non-zero refusals that write
 * nothing. The reuse tests prove that a lane copied from an ancestor run keeps
 * its `reusedFrom` record on every command row and that an incomplete record is
 * refused instead of written.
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
    owner: ['v0.6/T2'],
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

/**
 * The lane payloads a complete record run for {@link CATALOG} produces.
 *
 * Only the recorder-written lanes (build, unit, budget) carry
 * `results.commands`; the runner-written lanes carry their single command at the
 * lane top level, exactly as the real runners write them.
 *
 * @param {string} runId Release build run.
 * @returns {Record<string, {top: object, results: object}>} Lane payloads.
 */
function lanePayloads(runId) {
  const unitCommand = commandLine('node --test tests/a.test.mjs')
  const budgetCommand = commandLine('node scripts/lanes/budget.mjs --json <tmp>/budget.json')
  return {
    build: {
      top: commandLine(`npm run release:build -- --run ${runId}`),
      results: { commands: [commandLine('npm run build'), commandLine(`npm run release:build -- --run ${runId}`)] },
    },
    unit: {
      top: unitCommand,
      results: { tests: { 'tests/a.test.mjs': { 'a works': true } }, commands: [unitCommand] },
    },
    'test-e2e': {
      top: commandLine('node scripts/lanes/e2e.mjs --out <tmp>/e2e.json'),
      results: { scenarios: [{ id: 'e2e-x', checks: [{ name: 'x', passed: true }] }] },
    },
    'test-browser': {
      top: commandLine('DSH_BROWSER_STRICT=1 node scripts/lanes/browser-panel.mjs --json <tmp>/browser.json'),
      results: { scenarios: [{ id: 'browser-x', checks: [{ name: 'x', passed: true }] }] },
    },
    'test-e2e-live': {
      top: commandLine('node scripts/lanes/e2e.mjs --mode live --out <tmp>/live.json'),
      results: { live: LIVE_SECTION },
    },
    budget: {
      top: budgetCommand,
      results: { budgets: BUDGET_SECTION, commands: [budgetCommand] },
    },
    'test-negative-controls': {
      top: commandLine('node scripts/lanes/negative-controls.mjs --json <tmp>/negative.json'),
      results: {
        controls: [
          { id: 'unit-check', lane: 'unit', passed: true, expectedFailure: 'frag-unit', evidence: 'mutation ran' },
          { id: 'e2e-check', lane: 'keyless-e2e', passed: true, expectedFailure: 'frag-e2e', evidence: 'fault ran' },
          { id: 'browser-check', lane: 'browser', passed: true, expectedFailure: 'frag-browser', evidence: 'fault ran' },
          { id: 'live-check', lane: 'live', passed: true, expectedFailure: 'frag-live', evidence: 'fault ran' },
        ],
      },
    },
    'test-reproductions': {
      top: commandLine('node tests/acceptance/reproductions/index.mjs --json <tmp>/reproduce.json'),
      results: { reproductions: [] },
    },
  }
}

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

/** A committed fixture repository with one synthetic catalog and lane result set. */
async function fixtureRepo({ runId = 'run-fixture', withLiveHost = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-compose-'))
  git(dir, ['init', '-q', '-b', 'main'])
  git(dir, ['config', 'user.email', 'compose@example.invalid'])
  git(dir, ['config', 'user.name', 'compose'])
  writeFileSync(join(dir, '.gitignore'), '.dsh-cowork/\ncoverage/\nlib/\nnode_modules/\n')
  writeFileSync(join(dir, 'package.json'), '{"name":"compose-fixture","version":"1.0.0"}\n')
  mkdirSync(join(dir, 'tests/acceptance'), { recursive: true })
  writeFileSync(join(dir, 'tests/acceptance/invariants.json'), `${JSON.stringify(CATALOG, null, 2)}\n`)
  mkdirSync(join(dir, 'lib'), { recursive: true })
  writeFileSync(join(dir, 'lib/index.js'), 'export const built = 1\n')
  fixtureInputs(dir)
  git(dir, ['commit', '--allow-empty', '-qm', 'base'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'fixture'])
  const { measurement, release } = await fixtureRecord(dir, runId)
  const identity = laneIdentity(dir, measurement.record)
  for (const [gateId, payload] of Object.entries(lanePayloads(runId))) {
    writeLaneResult({
      cwd: dir,
      gateId,
      runId,
      identity,
      command: payload.top,
      results: payload.results,
      ...(withLiveHost && gateId === 'test-e2e-live' ? { host: { role: 'latest', version: '1.0.0', binarySha256: 'b'.repeat(64) } } : {}),
      inputsSha256: {},
    })
  }
  return { dir, runId, identity, release, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

async function stagedFixture(baseRef = null) {
  const fixture = await fixtureRepo({ withLiveHost: true })
  const keys = ['DSH_GATE_MODE', 'DSH_GATE_ID', 'DSH_GATE_RUN', 'DSH_PREVIOUS_EVIDENCE']
  const saved = keys.map(key => process.env[key])
  try {
    writeHostLanes(fixture, 'a'.repeat(64), 'b'.repeat(64))
    mkdirSync(join(fixture.dir, 'tests/e2e'))
    if (baseRef) git(fixture.dir, ['update-ref', 'refs/remotes/origin/main', baseRef])
    Object.assign(process.env, {
      DSH_GATE_MODE: 'record', DSH_GATE_ID: 'evidence-compose', DSH_GATE_RUN: fixture.runId,
      DSH_PREVIOUS_EVIDENCE: 'absent',
    })
    const report = await composeReleaseEvidence({
      cwd: fixture.dir, runId: fixture.runId, checkRun: true,
      pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }),
      hostVersion: () => '0.2.1-rc.2', log: () => {},
    })
    assert.equal(existsSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), false)
    const stage = join(fixture.dir, '.dsh-cowork/builds', fixture.runId, 'evidence-stage.json')
    assert.deepEqual(JSON.parse(readFileSync(stage, 'utf8')), report)
    return { ...fixture, report, stage }
  } catch (error) {
    fixture.cleanup()
    throw error
  } finally {
    for (const [index, key] of keys.entries()) {
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    }
  }
}

test('a record child stages bytes without replacing the official report', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
})

function publicationContext({ dir, runId, report }, base = 'HEAD') {
  const ids = GRAPH.modes.record
  const records = initialRecords(ids)
  const gates = GRAPH.gates.filter(gate => ids.includes(gate.id))
  for (const gate of gates) {
    const record = records.get(gate.id)
    const artifact = report.buildChecks.find(row => row.gateId === gate.id)?.artifact
    Object.assign(record, gate.base === 'required' && base === 'HEAD'
      ? { state: 'skipped', skipReason: BASE_EQUALS_HEAD_SKIP_REASON }
      : { state: 'passed', exitCode: 0, buildIdentity: artifact ?? null })
  }
  Object.assign(records.get('evidence-compose'), { startedAt: report.generatedAt, finishedAt: report.generatedAt })
  return {
    cwd: dir, runId, mode: 'record', graph: GRAPH, records, modeGateIds: ids,
    selectedIds: new Set(ids), selection: { gates }, pending: [], running: new Map(),
    identity: collectIdentity(dir, base),
    ledgerDir: join(dir, '.dsh-cowork/gates'), startedMs: Date.now(), startedAt: TIMESTAMP,
    lock: { queueMs: 0 }, evidenceSnapshot: null, buildAbort: new AbortController(),
    env: {}, log: () => {},
  }
}

async function finalizeFixture(ctx) {
  const digest = await catalogDigestOf(ctx.cwd)
  return withBuildLock(ctx.cwd, () => finalizeRecord(ctx, () => verifyStagedEvidence(ctx.cwd, ctx.runId, null, digest)))
}

test('a different scheduling base has its own digest and permits a clean record', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
  const { dir, runId } = fixture
  const earlier = git(dir, ['rev-parse', 'HEAD^'])
  const ctx = publicationContext(fixture, earlier)
  assert.notEqual(ctx.identity.diffSha256, fixture.report.diffSha256)
  assert.equal(fixture.report.diffSha256, sha256(''))
  const original = ctx.identity.diffSha256
  ctx.identity.diffSha256 = fixture.report.diffSha256
  await assert.rejects(finalizeFixture(ctx), /record ledger diff/)
  ctx.identity.diffSha256 = original
  const result = await finalizeFixture(ctx)
  assert.equal(result.exitCode, 0)
  assert.deepEqual(await composeReleaseEvidence({ cwd: dir, runId, checkRun: true, log: () => {} }), fixture.report)
  rmSync(join(dir, 'tests/acceptance/evidence/release.json'))
  assert.deepEqual(await composeReleaseEvidence({ cwd: dir, runId, checkRun: true, log: () => {} }), fixture.report)
})

async function legacyFixture(t, baseRef) {
  const fixture = await stagedFixture(baseRef)
  t.after(fixture.cleanup)
  const ctx = publicationContext(fixture)
  const ledger = buildRunLedger(ctx)
  const ledgerPath = join(ctx.ledgerDir, fixture.runId + '.json')
  const receiptPath = join(dirname(fixture.stage), 'evidence.json')
  const target = join(fixture.dir, 'tests/acceptance/evidence/release.json')
  const bytes = readFileSync(fixture.stage)
  mkdirSync(ctx.ledgerDir, { recursive: true })
  writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n')
  writeFileSync(receiptPath, JSON.stringify({ runId: fixture.runId, sha256: sha256(bytes) }) + '\n')
  rmSync(fixture.stage)
  return { ...fixture, target, bytes, ledgerPath, receiptPath }
}

test('an old successful ledger alone cannot authorize a new official report', async t => {
  const fixture = await legacyFixture(t)
  const options = { cwd: fixture.dir, runId: fixture.runId, checkRun: true, log: () => {} }
  await assert.rejects(composeReleaseEvidence(options), /historical evidence/)
  assert.equal(existsSync(fixture.target), false)
})

for (const baseRef of ['HEAD', 'HEAD^', null]) {
  test(`legacy replay retains its recorded base after origin/main moves from ${baseRef}`, async t => {
    const fixture = await legacyFixture(t, baseRef)
    const { dir, target, ledgerPath, receiptPath, bytes } = fixture
    const ledger = readFileSync(ledgerPath)
    const receipt = readFileSync(receiptPath)
    const options = { cwd: dir, runId: fixture.runId, checkRun: true, log: () => {} }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, bytes)
    git(dir, ['add', 'tests/acceptance/evidence/release.json'])
    const tree = git(dir, ['write-tree'])
    const child = git(dir, ['commit-tree', tree, '-p', 'HEAD', '-m', 'evidence'])
    git(dir, ['update-ref', 'refs/remotes/origin/main', child])
    git(dir, ['reset', '--quiet', 'HEAD', '--', 'tests/acceptance/evidence/release.json'])
    const inode = statSync(target).ino
    assert.deepEqual(await composeReleaseEvidence(options), fixture.report)
    assert.equal(statSync(target).ino, inode)
    rmSync(target)
    assert.deepEqual(await composeReleaseEvidence(options), fixture.report)
    assert.deepEqual(readFileSync(target), bytes)
    assert.deepEqual(readFileSync(ledgerPath), ledger)
    assert.deepEqual(readFileSync(receiptPath), receipt)
  })
}

test('a forged report digest or lane identity cannot authorize publication', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
  const ctx = publicationContext(fixture)
  const original = readFileSync(fixture.stage)
  const receipt = join(dirname(fixture.stage), 'evidence.json')
  const originalReceipt = readFileSync(receipt)
  const forged = JSON.stringify({ ...fixture.report, diffSha256: 'a'.repeat(64) }, null, 2) + '\n'
  writeFileSync(fixture.stage, forged)
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(originalReceipt), sha256: sha256(forged) }) + '\n')
  await assert.rejects(finalizeFixture(ctx), /lane identity mismatch|inputs changed/)
  writeFileSync(fixture.stage, original)
  writeFileSync(receipt, originalReceipt)
  const lane = join(fixture.dir, '.dsh-cowork/lanes', fixture.runId, 'test-browser.json')
  const payload = JSON.parse(readFileSync(lane, 'utf8'))
  payload.identity.diffSha256 = 'a'.repeat(64)
  writeFileSync(lane, JSON.stringify(payload))
  await assert.rejects(finalizeFixture(ctx), /diffSha256|worktree diff/)
  assert.equal(existsSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), false)
})

test('default composition cannot write official evidence without publication authority', async t => {
  const fixture = await fixtureRepo({ withLiveHost: true })
  t.after(fixture.cleanup)
  writeHostLanes(fixture, 'a'.repeat(64), 'b'.repeat(64))
  const target = join(fixture.dir, 'tests/acceptance/evidence/release.json')
  const opts = {
    cwd: fixture.dir, runId: fixture.runId, log: () => {},
    pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }),
    hostVersion: () => '0.2.1-rc.2', catalogDigest: async () => 'd'.repeat(64),
  }
  await assert.rejects(composeReleaseEvidence(opts), /official evidence/)
  assert.equal(existsSync(target), false)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, 'old')
  git(fixture.dir, ['add', 'tests/acceptance/evidence/release.json'])
  git(fixture.dir, ['commit', '-qm', 'old'])
  const inode = statSync(target).ino
  await assert.rejects(composeReleaseEvidence({ ...opts, outPath: target }), /official evidence/)
  assert.equal(readFileSync(target, 'utf8'), 'old')
  assert.equal(statSync(target).ino, inode)
  await assert.rejects(composeReleaseEvidence({ ...opts, checkRun: true }))
  assert.equal(readFileSync(target, 'utf8'), 'old')
})

test('a staged report cannot supply its own version or clean status', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
  const receipt = join(dirname(fixture.stage), 'evidence.json')
  const original = JSON.parse(readFileSync(receipt))
  for (const mutation of [{ nodeVersion: 'v0' }, { dshVersion: 'fake' }, { porcelain: [' M fake'] }, { generatedAt: 'invalid' }, { baseSha: 'a'.repeat(40) }]) {
    const bytes = JSON.stringify({ ...fixture.report, ...mutation }, null, 2) + '\n'
    writeFileSync(fixture.stage, bytes)
    writeFileSync(receipt, JSON.stringify({ ...original, sha256: sha256(bytes) }) + '\n')
    await assert.rejects(finalizeFixture(publicationContext(fixture)), /changed|identity|version/)
    assert.equal(existsSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), false)
  }
})

test('old exports need a complete ledger even when every lane exists', async t => {
  const fixture = await legacyFixture(t)
  const opts = {
    cwd: fixture.dir, runId: fixture.runId, outPath: 'export.json', checkRun: true, log: () => {},
    pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }), hostVersion: () => '0.2.1-rc.2',
  }
  const ledger = JSON.parse(readFileSync(fixture.ledgerPath))
  const missing = { ...ledger, gates: ledger.gates.filter(row => row.id !== 'check-repo-rules') }
  writeFileSync(fixture.ledgerPath, JSON.stringify(missing, null, 2) + '\n')
  await assert.rejects(composeReleaseEvidence(opts), /complete record ledger/)
  assert.equal(existsSync(join(fixture.dir, 'export.json')), false)
  writeFileSync(fixture.ledgerPath, JSON.stringify(ledger, null, 2) + '\n')
  await composeReleaseEvidence(opts)
  assert.equal(existsSync(join(fixture.dir, 'export.json')), true)
  assert.equal(existsSync(fixture.target), false)
})

test('record publishes the staged bytes only after the complete ledger is on disk', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
  const ctx = publicationContext(fixture)
  const result = await finalizeFixture(ctx)
  assert.equal(result.exitCode, 0)
  const ledger = JSON.parse(readFileSync(result.ledgerPath, 'utf8'))
  assert.equal(ledger.summary.verdict, 'passed')
  assert.equal(ledger.publication.sha256, sha256(readFileSync(fixture.stage)))
  assert.deepEqual(readFileSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), readFileSync(fixture.stage))
  assert.equal(JSON.parse(readFileSync(join(dirname(fixture.stage), 'evidence.json'))).committed, true)
})

test('completed record supports idempotent verification and a new publication attempt', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
  const ctx = publicationContext(fixture)
  const result = await finalizeFixture(ctx)
  const original = readFileSync(result.ledgerPath)
  const target = join(fixture.dir, 'tests/acceptance/evidence/release.json')
  const inode = statSync(target).ino
  const replay = options => composeReleaseEvidence({ cwd: fixture.dir, runId: fixture.runId, checkRun: true, log: () => {}, ...options })
  assert.deepEqual(await replay(), fixture.report)
  assert.equal(statSync(target).ino, inode)
  const exported = join(fixture.dir, '.dsh-cowork/export.json')
  await replay({ outPath: exported })
  assert.deepEqual(readFileSync(exported), readFileSync(target))
  await assert.rejects(replay({ outPath: fixture.stage }), /reserved output/)
  writeFileSync(join(fixture.dir, 'extra'), 'extra')
  await assert.rejects(replay(), /inputs changed/)
  rmSync(join(fixture.dir, 'extra'))
  rmSync(target)
  await replay()
  assert.deepEqual(readFileSync(target), readFileSync(fixture.stage))
  assert.deepEqual(readFileSync(result.ledgerPath), original)
})

test('cancellation after ledger persistence cannot promote an interrupted candidate', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
  const ctx = publicationContext(fixture)
  const target = join(fixture.dir, 'tests/acceptance/evidence/release.json')
  const digest = await catalogDigestOf(ctx.cwd)
  const operation = withBuildLock(ctx.cwd, () => finalizeRecord(ctx, () => {
    const staged = verifyStagedEvidence(ctx.cwd, ctx.runId, null, digest)
    queueMicrotask(() => ctx.buildAbort.abort())
    return staged
  }))
  await assert.rejects(operation, /cancelled/)
  assert.equal(existsSync(target), false)
  const ledger = JSON.parse(readFileSync(join(ctx.ledgerDir, ctx.runId + '.json'), 'utf8'))
  assert.equal(ledger.summary.verdict, 'passed')
  await assert.rejects(composeReleaseEvidence({ cwd: ctx.cwd, runId: ctx.runId, checkRun: true }), /not committed/)
  assert.equal(existsSync(target), false)
})

test('a later blocking failure, a partial graph and a damaged candidate cannot publish', async t => {
  const fixture = await stagedFixture()
  t.after(fixture.cleanup)
  const ctx = publicationContext(fixture)
  const gate = ctx.records.get('check-repo-rules')
  Object.assign(gate, { state: 'failed', exitCode: 1 })
  assert.equal((await finalizeFixture(ctx)).exitCode, 1)
  Object.assign(gate, { state: 'passed', exitCode: 0 })
  ctx.selectedIds.delete('check-repo-rules')
  await assert.rejects(finalizeFixture(ctx), /complete selection/)
  ctx.selectedIds.add('check-repo-rules')
  writeFileSync(fixture.stage, '{}')
  await assert.rejects(finalizeFixture(ctx), /invalid staged evidence/)
  assert.equal(existsSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), false)
})

test('compose binds both builds and the installed host package to exported evidence', async () => {
  const fixture = await fixtureRepo({ withLiveHost: true })
  try {
    writeHostLanes(fixture, 'a'.repeat(64), 'b'.repeat(64))
    const report = await composeReleaseEvidence({
      cwd: fixture.dir,
      runId: fixture.runId,
      outPath: 'export.json',
      pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }),
      hostVersion: () => '0.2.1-rc.2',
      catalogDigest: async () => 'd'.repeat(64),
      log: () => {},
    })
    assert.deepEqual(releaseEvidenceProblems({ report, catalog: CATALOG, packageVersion: '1.0.0' }), [])
    assert.deepEqual(Object.keys(report).sort(), [
      'measurementArtifact', 'buildArtifact', 'buildChecks', 'runId', 'artifactSha256', 'baseSha', 'budgets', 'catalogSha256', 'checks', 'command', 'commands',
      'diffSha256', 'dshVersion', 'formatVersion', 'generatedAt', 'headSha', 'hosts', 'live',
      'nodeVersion', 'notRun', 'pluginVersion', 'porcelain', 'reproductions', 'summary',
    ].sort())
    assert.equal(report.hosts.length, 2)
    assert.equal(report.measurementArtifact.sha256, fixture.identity.artifactSha256)
    assert.equal(report.buildArtifact.sha256, fixture.release.record.artifactSha256)
    assert.deepEqual(Object.keys(report.checks[0]).sort(), ['env', 'evidence', 'id', 'invariant', 'lane', 'negativeControl', 'status'])
    assert.equal(report.command, 'npm run evidence:record')
    assert.deepEqual(report.checks.map((check) => check.id), ['unit-check', 'e2e-check', 'browser-check', 'live-check'])
    assert.equal(report.commands.length, 9, 'build(2) + unit + five runner lanes + budget(1) + release build')
    assert.equal(report.commands[0].command, 'npm run build')
    assert.equal(report.commands.at(-1).command, `npm run release:build -- --run ${fixture.runId}`)
    assert.deepEqual(report.commands.map(row => row.gateId), [
      'build', 'test-unit', 'test-e2e', 'test-browser', 'test-e2e-live', 'test-budget',
      'test-negative-controls', 'test-reproductions', 'release-build',
    ])
    assert.deepEqual(laneCoverage(report.commands).problems, [], 'every blocking lane has a recorded command')
    for (const marker of ['scripts/lanes/e2e.mjs', 'scripts/lanes/browser-panel.mjs', 'scripts/lanes/e2e.mjs --mode live', 'scripts/lanes/negative-controls.mjs', 'tests/acceptance/reproductions/index.mjs']) {
      assert.ok(report.commands.some((row) => row.command.includes(marker)), `missing runner command: ${marker}`)
    }
    assert.deepEqual(report.reproductions, [])
    assert.deepEqual(report.live, LIVE_SECTION)
    assert.deepEqual(report.budgets, BUDGET_SECTION)
    assert.deepEqual(report.summary.invariants, { holds: 1, violated: 0, unverified: 0 })
    assert.deepEqual(report.porcelain, [])
    const written = JSON.parse(readFileSync(join(fixture.dir, 'export.json'), 'utf8'))
    assert.deepEqual(written, report)
  } finally {
    fixture.cleanup()
  }
})

test('a live trace JSON beside a lane result never replaces the lane', async () => {
  const fixture = await fixtureRepo()
  try {
    const laneDir = join(fixture.dir, '.dsh-cowork', 'lanes', fixture.runId)
    writeFileSync(join(laneDir, 'test-e2e-live.trace.json'), `${JSON.stringify({
      formatVersion: 1,
      gateId: 'test-e2e-live',
      runId: fixture.runId,
      requests: [],
    })}\n`)
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    assert.equal(lanes.get('test-e2e-live').identity.headSha, fixture.identity.headSha)
    assert.deepEqual(laneRunProblems({ lanes, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir }), [])
    writeHostLanes(fixture, 'a'.repeat(64), 'b'.repeat(64))
    const report = await composeReleaseEvidence({
      cwd: fixture.dir,
      runId: fixture.runId,
      outPath: 'export.json',
      pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }),
      hostVersion: () => '0.2.1-rc.2',
      catalogDigest: async () => 'd'.repeat(64),
      log: () => {},
    })
    assert.deepEqual(releaseEvidenceProblems({ report, catalog: CATALOG, packageVersion: '1.0.0' }), [])
  } finally {
    fixture.cleanup()
  }
})

test('a failed or mismatched lane is refused before composition', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    assert.deepEqual(laneRunProblems({ lanes, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir }), [])
    const failed = new Map(lanes)
    failed.set('unit', { ...lanes.get('unit'), command: { ...lanes.get('unit').command, exitCode: 1 } })
    assert.ok(laneRunProblems({ lanes: failed, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir })
      .some((problem) => problem.includes('the recorded command exited 1')))
    const mismatched = new Map(lanes)
    mismatched.set('test-browser', { ...lanes.get('test-browser'), identity: { ...lanes.get('test-browser').identity, artifactSha256: 'f'.repeat(64) } })
    assert.ok(laneRunProblems({ lanes: mismatched, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir })
      .some((problem) => problem.includes('identity.artifactSha256 does not match')))
    const missing = new Map(lanes)
    missing.delete('test-e2e-live')
    assert.ok(laneRunProblems({ lanes: missing, runId: fixture.runId, required: REQUIRED_LANES, cwd: fixture.dir })
      .some((problem) => problem.includes('lane result test-e2e-live.json is missing')))
  } finally {
    fixture.cleanup()
  }
})

test('host lanes compose one row per role and refuse a missing or disagreeing host', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    const HOST = (role, binary) => ({ role, version: '0.2.1-rc.2', binarySha256: binary })
    lanes.set('test-e2e', { ...lanes.get('test-e2e'), host: HOST('latest', 'b'.repeat(64)) })
    lanes.set('test-host-smoke', { ...lanes.get('test-e2e'), gateId: 'test-host-smoke', host: HOST('latest', 'b'.repeat(64)) })
    lanes.set('test-e2e-floor', { ...lanes.get('test-e2e'), gateId: 'test-e2e-floor', host: HOST('floor', 'a'.repeat(64)) })
    lanes.set('test-host-smoke-floor', { ...lanes.get('test-e2e'), gateId: 'test-host-smoke-floor', host: HOST('floor', 'a'.repeat(64)) })
    const report = composeReport({ catalog: CATALOG, lanes, identity: reportIdentity(fixture) })
    assert.deepEqual(report.hosts, [
      { role: 'floor', version: '0.2.1-rc.2', binarySha256: 'a'.repeat(64), gates: ['test-host-smoke-floor', 'test-e2e-floor'] },
      { role: 'latest', version: '0.2.1-rc.2', binarySha256: 'b'.repeat(64), gates: ['test-host-smoke', 'test-e2e'] },
    ])
    assert.deepEqual(releaseEvidenceProblems({ report, catalog: CATALOG, packageVersion: '1.0.0' }), [])
    const missing = new Map(lanes)
    missing.delete('test-e2e-floor')
    assert.throws(() => composeReport({ catalog: CATALOG, lanes: missing, identity: reportIdentity(fixture) }), /test-e2e-floor lane is missing/u)
    const disagreeing = new Map(lanes)
    disagreeing.set('test-host-smoke-floor', { ...lanes.get('test-host-smoke-floor'), host: HOST('floor', 'c'.repeat(64)) })
    assert.throws(() => composeReport({ catalog: CATALOG, lanes: disagreeing, identity: reportIdentity(fixture) }), /disagree on the host version or binary/u)
    const wrongRole = new Map(lanes)
    wrongRole.set('test-e2e-floor', { ...lanes.get('test-e2e-floor'), host: HOST('latest', 'a'.repeat(64)) })
    assert.throws(() => composeReport({ catalog: CATALOG, lanes: wrongRole, identity: reportIdentity(fixture) }), /recorded role "latest"/u)
  } finally {
    fixture.cleanup()
  }
})

test('a floor host row reused from the latest lanes carries its provenance annotation', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    const HOST = (role, binary) => ({ role, version: '0.2.1-rc.2', binarySha256: binary })
    const reused = (gateId) => ({ runId: 'run-2026-12-03-origin', headSha: 'e'.repeat(40), gateId })
    lanes.set('test-e2e', { ...lanes.get('test-e2e'), host: HOST('latest', 'b'.repeat(64)) })
    lanes.set('test-host-smoke', { ...lanes.get('test-e2e'), gateId: 'test-host-smoke', host: HOST('latest', 'b'.repeat(64)) })
    lanes.set('test-e2e-floor', { ...lanes.get('test-e2e'), gateId: 'test-e2e-floor', host: HOST('floor', 'b'.repeat(64)), reusedFrom: reused('test-e2e') })
    lanes.set('test-host-smoke-floor', { ...lanes.get('test-e2e'), gateId: 'test-host-smoke-floor', host: HOST('floor', 'b'.repeat(64)), reusedFrom: reused('test-host-smoke') })
    const report = composeReport({ catalog: CATALOG, lanes, identity: reportIdentity(fixture) })
    assert.deepEqual(report.hosts[0].reusedFrom, [reused('test-host-smoke'), reused('test-e2e')])
    assert.equal(report.hosts[1].reusedFrom, undefined, 'the latest row ran and carries no reuse annotation')
    assert.deepEqual(releaseEvidenceProblems({ report, catalog: CATALOG, packageVersion: '1.0.0' }), [])

    const partial = new Map(lanes)
    partial.set('test-e2e-floor', { ...lanes.get('test-e2e-floor'), reusedFrom: undefined })
    assert.throws(
      () => composeReport({ catalog: CATALOG, lanes: partial, identity: reportIdentity(fixture) }),
      /disagree on reuse provenance/u,
      'one annotated floor lane and one plain lane must be refused',
    )
    const malformed = new Map(lanes)
    malformed.set('test-e2e-floor', { ...lanes.get('test-e2e-floor'), reusedFrom: { runId: 'run-x' } })
    assert.throws(
      () => composeReport({ catalog: CATALOG, lanes: malformed, identity: reportIdentity(fixture) }),
      /reuse provenance: reusedFrom\.headSha/u,
      'a malformed reuse annotation must be refused',
    )
  } finally {
    fixture.cleanup()
  }
})

/**
 * Write the four matrix lanes on one run, recording the binary each role ran.
 *
 * The existing `e2e` results are kept so the catalog's e2e check stays measured;
 * the remaining matrix lanes need only their host block for composition.
 *
 * @param {{dir: string, runId: string, identity: object}} fixture Fixture repository.
 * @param {string} floorBinary SHA-256 the floor role recorded.
 * @param {string} latestBinary SHA-256 the latest role recorded.
 */
const HOST_SCRIPTS = Object.freeze({ 'test-e2e': 'e2e', 'test-host-smoke': 'host-smoke', 'test-e2e-floor': 'e2e', 'test-host-smoke-floor': 'host-smoke' })

function writeHostLanes(fixture, floorBinary, latestBinary) {
  const existing = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
  const lane = (gateId, role, binary) => writeLaneResult({
    cwd: fixture.dir,
    gateId,
    runId: fixture.runId,
    identity: gateId.startsWith('test-host-smoke') ? laneIdentity(fixture.dir, fixture.release.record) : fixture.identity,
    command: commandLine(`node scripts/lanes/${HOST_SCRIPTS[gateId]}.mjs`),
    results: existing.get(gateId)?.results ?? { checks: HOST_CHECK_NAMES.map(name => ({ name, passed: true })), installed: true, tarballSha256: fixture.release.record.tarballSha256 },
    host: { role, version: '0.2.1-rc.2', binarySha256: binary },
  })
  lane('test-e2e', 'latest', latestBinary)
  lane('test-host-smoke', 'latest', latestBinary)
  lane('test-e2e-floor', 'floor', floorBinary)
  lane('test-host-smoke-floor', 'floor', floorBinary)
}

/** Compose one fixture run and return the recorded log lines. */
async function composeLogs(fixture) {
  const logs = []
  await composeReleaseEvidence({
    cwd: fixture.dir,
    runId: fixture.runId,
    outPath: 'export.json',
    pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }),
    hostVersion: () => '0.2.1-rc.2',
    catalogDigest: async () => 'd'.repeat(64),
    log: (message) => logs.push(message),
  })
  return logs
}

test('compose warns when both roles recorded the same binary', async () => {
  const fixture = await fixtureRepo()
  try {
    writeHostLanes(fixture, 'a'.repeat(64), 'a'.repeat(64))
    const logs = await composeLogs(fixture)
    const warning = logs.find((line) => line.startsWith('WARNING host matrix:'))
    assert.ok(warning !== undefined, logs.join('\n'))
    assert.match(warning, /floor and latest are the same binary/u)
    assert.match(warning, /not dual-version evidence/u)
    assert.match(warning, /KI-95/u)
  } finally {
    fixture.cleanup()
  }
})

test('compose stays quiet when the roles recorded different binaries', async () => {
  const fixture = await fixtureRepo()
  try {
    writeHostLanes(fixture, 'a'.repeat(64), 'b'.repeat(64))
    const logs = await composeLogs(fixture)
    assert.equal(logs.some((line) => line.includes('WARNING host matrix:')), false, logs.join('\n'))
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
  assert.deepEqual(requiredLanes(withTranscript), [...REQUIRED_LANES, 'check-transcripts'])
})


/** The provenance a reused lane and its command rows carry. */
const REUSED = Object.freeze({
  runId: 'run-2026-12-03-origin',
  headSha: 'e'.repeat(40),
  gateId: 'test-e2e',
})

test('compose writes reusedFrom on every command row of a reused lane', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    lanes.set('test-e2e', { ...lanes.get('test-e2e'), reusedFrom: REUSED })
    const report = composeReport({ catalog: CATALOG, lanes, identity: reportIdentity(fixture) })
    const e2eRow = report.commands.find((row) => row.command.includes('scripts/lanes/e2e.mjs'))
    assert.deepEqual(e2eRow.reusedFrom, REUSED)
    const otherRow = report.commands.find((row) => row.command.includes('browser-panel.mjs'))
    assert.equal(Object.hasOwn(otherRow, 'reusedFrom'), false, 'a lane that ran must not claim a reuse record')
    assert.deepEqual(releaseEvidenceProblems({ report, catalog: CATALOG, packageVersion: '1.0.0' }), [])
    const written = composeReport({ catalog: CATALOG, lanes, identity: reportIdentity(fixture) })
    assert.deepEqual(written.commands, report.commands)
  } finally {
    fixture.cleanup()
  }
})

test('a lane-level reuse record reaches the derived unit rows through their own record', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    const reused = { runId: 'run-2026-12-03-origin', headSha: 'e'.repeat(40), gateId: 'test-unit' }
    lanes.set('unit', {
      ...lanes.get('unit'),
      reusedFrom: reused,
      results: {
        ...lanes.get('unit').results,
        commands: lanes.get('unit').results.commands.map((row) => ({ ...row, reusedFrom: reused })),
      },
    })
    const report = composeReport({ catalog: CATALOG, lanes, identity: reportIdentity(fixture) })
    const unitRows = report.commands.filter((row) => row.command.startsWith('node --test'))
    assert.ok(unitRows.length > 0)
    for (const row of unitRows) assert.deepEqual(row.reusedFrom, reused)
  } finally {
    fixture.cleanup()
  }
})

test('an incomplete reuse record is refused before composing', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanePath = join(fixture.dir, '.dsh-cowork', 'lanes', fixture.runId, 'test-e2e.json')
    const lane = JSON.parse(readFileSync(lanePath, 'utf8'))
    lane.reusedFrom = { runId: 'run-2026-12-03-origin', gateId: 'test-e2e' }
    writeFileSync(lanePath, `${JSON.stringify(lane, null, 2)}\n`)
    await assert.rejects(
      composeReleaseEvidence({
        cwd: fixture.dir,
        runId: fixture.runId,
        outPath: 'export.json',
        pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }),
        hostVersion: () => '0.2.1-rc.2',
        catalogDigest: async () => 'd'.repeat(64),
        log: () => {},
      }),
      /lane test-e2e: reusedFrom\.headSha must be a full commit SHA/u,
    )
    assert.equal(existsSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), false, 'the refusal writes no report')
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    assert.ok(laneRunProblems({ lanes, runId: fixture.runId, required: REQUIRED_LANES })
      .some((problem) => problem.includes('reusedFrom.headSha')))
  } finally {
    fixture.cleanup()
  }
})

test('an invalid nested command reuse record is refused', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    const unit = lanes.get('unit')
    lanes.set('unit', {
      ...unit,
      results: {
        ...unit.results,
        commands: [{ ...unit.results.commands[0], reusedFrom: { runId: 'run-x' } }],
      },
    })
    assert.ok(laneRunProblems({ lanes, runId: fixture.runId, required: REQUIRED_LANES })
      .some((problem) => problem.includes('results.commands[0]: reusedFrom.headSha')))
  } finally {
    fixture.cleanup()
  }
})

/**
 * The report identity a fixture compose uses; only the digests matter here.
 *
 * @param {{identity: object}} fixture Fixture repository.
 * @returns {object} Identity fields.
 */
function reportIdentity(fixture) {
  return {
    ...fixture.identity,
    baseSha: null,
    porcelain: [],
    catalogSha256: 'd'.repeat(64),
    pluginVersion: '1.0.0',
    dshVersion: 'dsh-fixture',
    nodeVersion: process.version,
    generatedAt: TIMESTAMP,
  }
}

/**
 * The lane payload a transcript capture writes; a reproduction run embeds one
 * even when the catalog has no transcript check.
 *
 * @param {{runId: string, identity: object}} fixture Fixture repository.
 * @returns {object} Lane result.
 */
function transcriptsLane(fixture) {
  return {
    formatVersion: 1,
    gateId: 'check-transcripts',
    runId: fixture.runId,
    identity: fixture.identity,
    command: commandLine('node scripts/lanes/transcripts.mjs --json <tmp>/transcripts.json'),
    results: { claims: [{ id: 'suite#claim', passed: true, detail: 'prompt holds' }] },
    inputsSha256: {},
  }
}

test('an incidental transcripts lane adds no command when the catalog does not require it', async () => {
  const fixture = await fixtureRepo()
  try {
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    lanes.set('check-transcripts', transcriptsLane(fixture))
    const report = composeReport({ catalog: CATALOG, lanes, identity: reportIdentity(fixture) })
    assert.equal(report.commands.length, 9)
    assert.ok(!report.commands.some((row) => row.command.includes('scripts/lanes/transcripts.mjs')))
  } finally {
    fixture.cleanup()
  }
})

test('a required transcripts lane contributes exactly one command in order', async () => {
  const fixture = await fixtureRepo()
  try {
    const catalog = structuredClone(CATALOG)
    catalog.invariants[0].checks.push({
      id: 'transcript-check',
      lane: 'transcript',
      env: 'default',
      state: 'passing',
      description: 'd',
      evidence: ['transcript:suite#claim'],
      negativeControl: { kind: 'fault', description: 'd', expectedFailure: 'frag-transcript' },
    })
    const lanes = readLaneResults({ cwd: fixture.dir, runId: fixture.runId })
    lanes.set('check-transcripts', transcriptsLane(fixture))
    lanes.get('test-negative-controls').results.controls.push({ id: 'transcript-check', lane: 'transcript', passed: true, expectedFailure: 'frag-transcript', evidence: 'fault ran' })
    const report = composeReport({ catalog, lanes, identity: reportIdentity(fixture) })
    const transcriptCommands = report.commands.filter((row) => row.command.includes('scripts/lanes/transcripts.mjs'))
    assert.equal(transcriptCommands.length, 1)
    assert.deepEqual(report.commands.map((row) => row.command), [
      'npm run build',
      'node --test tests/a.test.mjs',
      'node scripts/lanes/e2e.mjs --out <tmp>/e2e.json',
      'node scripts/lanes/transcripts.mjs --json <tmp>/transcripts.json',
      'DSH_BROWSER_STRICT=1 node scripts/lanes/browser-panel.mjs --json <tmp>/browser.json',
      'node scripts/lanes/e2e.mjs --mode live --out <tmp>/live.json',
      'node scripts/lanes/budget.mjs --json <tmp>/budget.json',
      'node scripts/lanes/negative-controls.mjs --json <tmp>/negative.json',
      'node tests/acceptance/reproductions/index.mjs --json <tmp>/reproduce.json',
      `npm run release:build -- --run ${fixture.runId}`,
    ])
    assert.ok(report.checks.some((row) => row.id === 'transcript-check' && row.status === 'passing'))
    assert.deepEqual(laneCoverage(report.commands).problems, [])
  } finally {
    fixture.cleanup()
  }
})

test('compose refuses commands that do not cover every blocking lane and writes no report', async () => {
  const fixture = await fixtureRepo()
  try {
    writeHostLanes(fixture, 'a'.repeat(64), 'b'.repeat(64))
    const lanePath = join(fixture.dir, '.dsh-cowork', 'lanes', fixture.runId, 'test-e2e.json')
    const lane = JSON.parse(readFileSync(lanePath, 'utf8'))
    lane.command = commandLine('node scripts/lanes/transcripts.mjs --json <tmp>/wrong.json')
    writeFileSync(lanePath, `${JSON.stringify(lane, null, 2)}\n`)
    await assert.rejects(
      composeReleaseEvidence({
        cwd: fixture.dir,
        runId: fixture.runId,
        outPath: 'export.json',
        pack: () => ({ artifactSha256: fixture.release.record.tarballSha256 }),
        hostVersion: () => '0.2.1-rc.2',
        catalogDigest: async () => 'd'.repeat(64),
        log: () => {},
      }),
      /do not cover every blocking lane[\s\S]*keyless-e2e has no recorded command/,
    )
    assert.equal(existsSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), false, 'the refusal writes no report')
  } finally {
    fixture.cleanup()
  }
})

test('direct composition rejects an incomplete record run even with completed lanes', async () => {
  const fixture = await fixtureRepo()
  try {
    writeHostLanes(fixture, 'a'.repeat(64), 'b'.repeat(64))
    const ledgerDir = join(fixture.dir, '.dsh-cowork/gates')
    mkdirSync(ledgerDir, { recursive: true })
    writeFileSync(join(ledgerDir, fixture.runId + '.json'), JSON.stringify({
      mode: 'record', runId: fixture.runId, identity: fixture.identity,
      summary: { verdict: 'passed' }, gates: [],
    }))
    await assert.rejects(composeReleaseEvidence({
      cwd: fixture.dir, runId: fixture.runId, checkRun: true,
    }), /needs a completed record run/)
    assert.equal(existsSync(join(fixture.dir, 'tests/acceptance/evidence/release.json')), false)
  } finally {
    fixture.cleanup()
  }
})

test('the CLI refuses a run with no lane results and writes nothing', () => {
  const runId = `guard-compose-missing-${String(process.pid)}`
  const result = spawnSync(process.execPath, ['scripts/evidence/evidence-compose.mjs', '--run', runId], {
    cwd: repoRoot,
    env: withoutLaneEnvironment(process.env),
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
        identity: gateId === 'test-e2e' ? { ...identity, artifactSha256: 'b'.repeat(64) } : identity,
        command,
        results: {},
        inputsSha256: {},
      }
      writeFileSync(join(directory, `${gateId}.json`), `${JSON.stringify(lane, null, 2)}\n`)
    }
    const output = join(directory, 'release.json')
    const result = spawnSync(process.execPath, ['scripts/evidence/evidence-compose.mjs', '--run', runId], {
      cwd: repoRoot,
      env: withoutLaneEnvironment(process.env),
      encoding: 'utf8',
      timeout: 60_000,
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /lane test-e2e: identity\.artifactSha256 does not match lane build/)
    assert.equal(existsSync(output), false, 'the refusal writes no report')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('packArtifact keeps permission bits the checkout, not git, decides out of the identity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-pack-mode-'))
  try {
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
      name: 'pack-mode-fixture',
      version: '1.0.0',
      files: ['lib/**/*.js', 'lib/**/*.d.ts', 'LICENSE'],
    }, null, 2)}\n`)
    mkdirSync(join(dir, 'lib', 'types'), { recursive: true })
    writeFileSync(join(dir, 'lib', 'index.js'), 'export const built = 1\n')
    writeFileSync(join(dir, 'lib', 'client.js'), 'window.__ModuleLoader__ = {}\n')
    writeFileSync(join(dir, 'lib', 'types', 'index.d.ts'), 'export declare const built: 1\n')
    writeFileSync(join(dir, 'LICENSE'), 'fixture license\n')
    // Git records only the executable bit; every other mode bit comes from the
    // checkout's umask. npm copies the on-disk mode into each tar header, so a
    // pack taken from the worktree would change the artifact digest without a
    // source change. The same committed tree must pack to the same digest.
    chmodSync(join(dir, 'LICENSE'), 0o600)
    chmodSync(join(dir, 'lib', 'index.js'), 0o700)
    const restricted = packArtifact(dir)
    chmodSync(join(dir, 'LICENSE'), 0o644)
    chmodSync(join(dir, 'lib', 'index.js'), 0o755)
    const readable = packArtifact(dir)
    assert.equal(restricted.artifactSha256, readable.artifactSha256)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
