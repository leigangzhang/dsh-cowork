import { recordCheckedClaims } from '../../scripts/lanes/transcripts.mjs'
import { readBuildReceipt } from '../../scripts/lib/build-record.mjs'
import { fixtureRecord } from './build-fixture.mjs'
import { laneIdentity } from '../../scripts/lib/lane-result.mjs'
import { gitDiffSha256 } from '../../scripts/lib/identity.mjs'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, fork } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { cpSync, existsSync, linkSync, symlinkSync } from 'node:fs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { fixtureInputs } from './build-fixture.mjs'
import { once } from 'node:events'
import { claimCoverage, prepareCoverageEndpoint } from '../../tools/gates/coverage-bundle.mjs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { GATES } from '../../tools/gates/graph.mjs'
import { startGate } from '../../tools/gates/process.mjs'
import { MODES } from '../../tools/gates/modes.mjs'
import {
  DERIVED_LANES,
  LANE_GATES,
  assertRequiredLanes,
  budgetReportPath,
  createReuseContext,
  deriveRecordLanes,
  findReusedGate,
  parseGateCommands,
  requiredRecordLanes,
  reuseKeyOf,
  reuseVersions,
  writeReusedLane,
} from '../../tools/gates/record-lanes.mjs'
import { REQUIRED_LANES, laneRunProblems, requiredLanes } from '../../scripts/evidence/evidence-compose.mjs'
import { readLaneResults, writeLaneResult } from '../../scripts/lib/lane-result.mjs'
import { laneCoverage } from '../../tools/release-gate.mjs'

/**
 * The record-mode lane derivation that makes `npm run gates -- record` composable.
 *
 * The fixture is a run directory with the lanes the real channel scripts write
 * plus the scheduler's `DSH_GATE_COMMANDS` payload; the tests prove the derived
 * build/unit/budget lanes satisfy `evidence-compose` and the release-lane
 * matchers, and that deleting any lane source makes the run uncomposable.
 * The reuse tests here pin the key's inputs and the decision's refusals; the
 * scheduler-level behavior lives in `gates-runner.test.mjs`.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const recordLanesScript = resolve(root, 'tools/gates/record-lanes.mjs')
const exec = promisify(execFile)
const RUN_ID = 'run-2026-12-03-fixture'
const IDENTITY = Object.freeze({
  headSha: 'a'.repeat(40),
  diffSha256: 'b'.repeat(64),
  artifactSha256: 'c'.repeat(64),
})
const TIMES = Object.freeze({ startedAt: '2026-12-03T10:00:00.000Z', finishedAt: '2026-12-03T10:01:00.000Z' })

let fixtures

before(async () => {
  fixtures = await mkdtemp(join(tmpdir(), 'gates-record-'))
})

after(async () => {
  await rm(fixtures, { recursive: true, force: true })
})

/** One command record. */
function command(commandLine) {
  return { command: commandLine, exitCode: 0, startedAt: TIMES.startedAt, finishedAt: TIMES.finishedAt }
}

/** The scheduler payload for a complete record run. */
function gateCommands({ buildExit = 0, omit = [] } = {}) {
  const entries = [
    { id: 'build', command: 'npm run build', exitCode: buildExit, ...TIMES },
    { id: 'release-build', command: 'npm run release:build -- --run run-2026-12-03-fixture', exitCode: 0, ...TIMES },
    { id: 'test-unit', command: 'npm run test:unit', exitCode: 0, ...TIMES },
    { id: 'test-budget', command: `npm run test:budget -- --json ${budgetReportPath(RUN_ID)}`, exitCode: 0, ...TIMES },
  ]
  return JSON.stringify(entries.filter((entry) => !omit.includes(entry.id)))
}

/** A lane the channel scripts write during a record run. */
function lane(gateId, commandLine, results = {}) {
  return { gateId, command: command(commandLine), results }
}

/** Write the fixture run: catalog, package files, channel lanes, and the budget report. */
async function makeRun(name = 'run', options = {}) {
  const cwd = join(fixtures, name)
  await mkdir(join(cwd, 'tests/acceptance'), { recursive: true })
  await mkdir(join(cwd, '.dsh-cowork/gates', RUN_ID), { recursive: true })
  await writeFile(join(cwd, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n')
  await writeFile(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}\n')
  await writeFile(join(cwd, 'tests/acceptance/invariants.json'), JSON.stringify({ formatVersion: 2, invariants: [] }))
  const { measurement } = await fixtureRecord(cwd, RUN_ID)
  const lanes = [
    lane('test-unit', 'node scripts/lanes/test-coverage.mjs', {
      jobs: 2,
      testFiles: {
        'tests/tools/route.test.mjs': { 'layer 1 reuses the focus topic': true },
        'tests/acceptance/properties/review.test.mjs': { 'review request records a verdict': true },
      },
      totals: { lines: { total: 10, covered: 10 } },
      diagnostics: {},
      modules: 1,
      testFileCount: 2,
    }),
    lane('test-e2e', 'node scripts/lanes/e2e.mjs --out <tmp>/e2e.json', { scenarios: [] }),
    lane('test-browser', 'node scripts/lanes/browser-panel.mjs --json <tmp>/browser.json', { scenarios: [] }),
    lane('test-e2e-live', 'node scripts/lanes/e2e.mjs --mode live --out <tmp>/live.json', { live: [] }),
    lane('test-negative-controls', 'node scripts/lanes/negative-controls.mjs --json <tmp>/negative.json', { controls: [] }),
    lane('test-reproductions', 'node tests/acceptance/reproductions/index.mjs --json <tmp>/reproduce.json', { reproductions: [] }),
    lane('check-transcripts', 'node scripts/lanes/transcripts.mjs --json <tmp>/transcripts.json', { transcripts: [] }),
  ]
  for (const entry of lanes) {
    if (options.omitLane === entry.gateId) continue
    writeLaneResult({ cwd, gateId: entry.gateId, runId: RUN_ID, identity: laneIdentity(cwd, entry.gateId === 'test-unit' ? null : measurement.record), command: entry.command, results: entry.results })
  }
  if (options.omitBudgetReport !== true) {
    await writeFile(join(cwd, budgetReportPath(RUN_ID)), JSON.stringify({ metrics: { 'budget-check': { passed: true, samples: 3 } } }))
  }
  return cwd
}


/** The provenance record a reused lane and its commands carry. */
const REUSED = Object.freeze({
  runId: 'run-2026-12-03-origin',
  headSha: 'e'.repeat(40),
  gateId: 'test-unit',
})

/** A directory with one input file, for reuse-key tests. */
async function inputFixture(name) {
  const cwd = join(fixtures, name)
  await mkdir(join(cwd, 'inputs'), { recursive: true })
  await writeFile(join(cwd, 'inputs/a.txt'), 'one\n')
  return cwd
}

test('the reuse key covers input content, the build artifact, and toolchain versions', async () => {
  const cwd = await inputFixture('reuse-key')
  const gate = { id: 'check-typescript', inputs: ['inputs/**'], reuse: 'inputs' }
  const versions = { nodeVersion: 'v1', dshVersion: 'dsh1', modelVersion: null }
  const base = reuseKeyOf({ gate, cwd, versions })
  assert.match(base.key, /^[0-9a-f]{64}$/u)
  assert.equal(base.files, 1)
  assert.equal(reuseKeyOf({ gate, cwd, versions }).key, base.key, 'an unchanged tree must key identically')
  await writeFile(join(cwd, 'inputs/a.txt'), 'two\n')
  const changed = reuseKeyOf({ gate, cwd, versions })
  assert.notEqual(changed.key, base.key, 'rewritten content must change the key')
  assert.notEqual(
    reuseKeyOf({ gate, cwd, versions, artifactSha256: 'a'.repeat(64) }).key,
    reuseKeyOf({ gate, cwd, versions, artifactSha256: 'b'.repeat(64) }).key,
    'the build artifact digest is part of the key',
  )
  assert.notEqual(
    reuseKeyOf({ gate, cwd, versions: { ...versions, nodeVersion: 'v2' } }).key,
    reuseKeyOf({ gate, cwd, versions }).key,
    'the Node version is part of the key',
  )
  assert.notEqual(
    reuseKeyOf({ gate, cwd, versions: { ...versions, dshVersion: 'dsh2' } }).key,
    reuseKeyOf({ gate, cwd, versions }).key,
    'the DSH version is part of the key',
  )
  const live = { ...gate, id: 'test-e2e-live' }
  assert.notEqual(
    reuseKeyOf({ gate: live, cwd, versions: { ...versions, modelVersion: 'deepseek-official/m1@high' } }).key,
    reuseKeyOf({ gate: live, cwd, versions: { ...versions, modelVersion: 'deepseek-official/m2@high' } }).key,
    'the live model version is part of the key',
  )
  assert.equal(
    reuseKeyOf({ gate, cwd, versions: { ...versions, modelVersion: 'deepseek-official/m1@high' } }).key,
    reuseKeyOf({ gate, cwd, versions }).key,
    'a non-live gate ignores the model version',
  )
  const noVersion = reuseKeyOf({ gate, cwd, versions: { nodeVersion: 'v1', dshVersion: null, modelVersion: null } })
  assert.notEqual(noVersion.key, base.key, 'a missing version must not silently equal a known one')
})

test('the reuse decision refuses machine gates, missing versions, a dirty tree, and no prior run', async () => {
  const graph = { gates: [], modes: {}, resources: {}, releaseLanes: [] }
  const contextOf = (overrides) => createReuseContext({
    cwd: fixtures,
    headSha: 'a'.repeat(40),
    clean: true,
    artifactSha256: null,
    versions: { nodeVersion: 'v1', dshVersion: 'dsh1', modelVersion: null },
    ledgers: [],
    graph,
    ...overrides,
  })
  const typescriptCheck = { id: 'check-typescript', inputs: ['inputs/**'], reuse: 'inputs' }
  const budget = GATES.find((gate) => gate.id === 'test-budget')
  assert.match(findReusedGate({ gate: budget, context: contextOf() }).reason, /reuse: never/u)
  assert.match(findReusedGate({ gate: { ...budget, reuse: 'inputs' }, context: contextOf() }).reason, /exclusive gate always reruns/u)
  assert.match(findReusedGate({ gate: typescriptCheck, context: contextOf({ clean: false }) }).reason, /dirty/u)
  assert.match(findReusedGate({ gate: typescriptCheck, context: contextOf({ versions: { nodeVersion: 'v1', dshVersion: null, modelVersion: null } }) }).reason, /DSH version/u)
  const noFiles = join(fixtures, 'reuse-empty')
  await mkdir(noFiles, { recursive: true })
  assert.match(
    findReusedGate({ gate: typescriptCheck, context: contextOf({ cwd: noFiles }) }).reason,
    /no file matches/u,
  )
  const withInputs = await inputFixture('reuse-no-prior')
  assert.match(
    findReusedGate({ gate: typescriptCheck, context: contextOf({ cwd: withInputs }) }).reason,
    /no prior passing run/u,
  )
  const dependentGraph = {
    gates: [GATES.find((gate) => gate.id === 'build'), GATES.find((gate) => gate.id === 'test-browser')],
    modes: {},
    resources: {},
    releaseLanes: [],
  }
  const missingArtifact = createReuseContext({
    cwd: withInputs,
    headSha: 'a'.repeat(40),
    clean: true,
    artifactSha256: null,
    versions: { nodeVersion: 'v1', dshVersion: 'dsh1', modelVersion: null },
    ledgers: [],
    graph: dependentGraph,
  })
  assert.match(
    findReusedGate({ gate: GATES.find((gate) => gate.id === 'test-browser'), context: missingArtifact }).reason,
    /build artifact hash is missing/u,
    'a gate that depends on build must not reuse without the artifact digest',
  )
})

test('reuseVersions keeps an unavailable host version null and reads the live model', () => {
  assert.deepEqual(reuseVersions({ env: {}, hostVersion: () => 'dsh-fixture', floorVersion: () => null }), {
    nodeVersion: process.version,
    dshVersion: 'dsh-fixture',
    dshFloorVersion: null,
    modelVersion: null,
  })
  assert.deepEqual(reuseVersions({ env: {}, hostVersion: () => { throw new Error('no host') }, floorVersion: () => null }), {
    nodeVersion: process.version,
    dshVersion: null,
    dshFloorVersion: null,
    modelVersion: null,
  })
  assert.deepEqual(
    reuseVersions({ env: { DEEPSEEK_MODE: 'deepseek-flash', DEEPSEEK_MODE_LEVEL: 'high' }, hostVersion: () => 'dsh-fixture' }).modelVersion,
    'deepseek-official/deepseek-flash@high',
  )
  assert.equal(reuseVersions({ env: { DEEPSEEK_MODE: 'deepseek-flash' }, hostVersion: () => 'dsh-x' }).modelVersion, null)
})

test('a reused channel contributes its provenance to the derived unit lane', async () => {
  const cwd = await makeRun('reuse-derived')
  writeLaneResult({
    cwd,
    gateId: 'test-unit',
    runId: RUN_ID,
    identity: laneIdentity(cwd),
    command: command('node scripts/lanes/test-coverage.mjs'),
    results: { testFiles: { 'tests/tools/route.test.mjs': { 'layer 1 reuses the focus topic': true } } },
    reusedFrom: REUSED,
  })
  const payload = JSON.parse(gateCommands())
  payload.find((entry) => entry.id === 'test-unit').reusedFrom = REUSED
  deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(JSON.stringify(payload)) })
  const lanes = readLaneResults({ cwd, runId: RUN_ID })
  const unit = lanes.get('unit')
  assert.deepEqual(unit.reusedFrom, REUSED)
  assert.deepEqual(unit.command.reusedFrom, REUSED)
  assert.deepEqual(unit.results.commands[0].reusedFrom, REUSED)
  assert.deepEqual(unit.results.commands[0].command, 'node --test tests/tools/route.test.mjs')
  assert.equal(lanes.get('build').reusedFrom, undefined, 'a mixed build lane carries no lane-level reuse record')
})

test('a reuse record without the original HEAD is refused by the command reader and the lane writer', async () => {
  const cwd = await makeRun('reuse-invalid')
  const payload = JSON.parse(gateCommands())
  payload.find((entry) => entry.id === 'build').reusedFrom = { runId: 'run-x' }
  assert.throws(() => parseGateCommands(JSON.stringify(payload)), /reusedFrom\.headSha must be a full commit SHA/u)
  assert.throws(
    () => writeLaneResult({
      cwd,
      gateId: 'test-unit',
      runId: RUN_ID,
      identity: IDENTITY,
      command: command('node fixture'),
      results: {},
      reusedFrom: { runId: 'run-x', gateId: 'test-unit' },
    }),
    /reusedFrom\.headSha/u,
  )
  assert.throws(
    () => writeLaneResult({
      cwd,
      gateId: 'test-unit',
      runId: RUN_ID,
      identity: IDENTITY,
      command: command('node fixture'),
      results: {},
      reuse: { key: 'short', files: 1 },
    }),
    /reuse\.key/u,
  )
})

test('a missing or invalid source cannot relabel a shared sidecar', async () => {
  const cwd = await makeRun('reuse-sidecar')
  await mkdir(join(cwd, 'coverage'), { recursive: true })
  for (const gateId of ['test-unit', 'test-browser']) {
    const file = join(cwd, 'coverage', gateId === 'test-unit' ? 'unit.json' : 'client.json')
    const original = JSON.stringify({ artifact: { head: IDENTITY.headSha }, gateArtifact: { formatVersion: 1 } })
    await writeFile(file, original)
    assert.throws(() => writeReusedLane({
      cwd, runId: RUN_ID, gateId, reusedFrom: { ...REUSED, gateId },
      key: { key: 'd'.repeat(64), files: 3 },
      lane: { identity: IDENTITY, command: command('node fixture'), results: {} },
      headSha: 'f'.repeat(40), diffSha256: 'b'.repeat(64),
    }), /wrong lane reference/u)
    assert.equal(await readFile(file, 'utf8'), original)
  }
})

/** The commands one lane contributed, in compose's order. */
function laneCommands(lanes) {
  return REQUIRED_LANES.flatMap((gateId) => {
    const laneResult = lanes.get(gateId)
    const commands = laneResult?.results?.commands
    return Array.isArray(commands) && commands.length > 0 ? commands : [laneResult.command]
  })
}

test('the record graph derives the three lanes no channel script writes', async () => {
  const cwd = await makeRun('complete')
  const result = deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) })
  assert.deepEqual(result.lanes, [...REQUIRED_LANES])
  assert.ok(result.identity.artifactSha256)

  const lanes = readLaneResults({ cwd, runId: RUN_ID })
  const unit = lanes.get('unit')
  assert.equal(unit.gateId, 'unit')
  assert.deepEqual(Object.keys(unit.results.tests).sort(), [
    'tests/acceptance/properties/review.test.mjs',
    'tests/tools/route.test.mjs',
  ])
  assert.equal(unit.results.tests['tests/tools/route.test.mjs']['layer 1 reuses the focus topic'], true)
  assert.equal(unit.results.commands.length, 2)
  assert.deepEqual(unit.results.commands[0], {
    command: 'node --test tests/acceptance/properties/review.test.mjs',
    exitCode: 0,
    startedAt: TIMES.startedAt,
    finishedAt: TIMES.finishedAt,
  })
  assert.match(unit.results.derivedFrom.command, /npm run test:unit/u)
  assert.equal(unit.command.command, 'npm run test:unit')
  assert.deepEqual(unit.identity, result.identity)

  const build = lanes.get('build')
  assert.deepEqual(build.results.commands.map((row) => row.command), ['npm run build', 'npm run release:build -- --run run-2026-12-03-fixture'])
  assert.equal(build.command.command, 'npm run release:build -- --run run-2026-12-03-fixture')

  const budget = lanes.get('budget')
  assert.deepEqual(budget.results.budgets, { metrics: { 'budget-check': { passed: true, samples: 3 } } })
  assert.equal(budget.command.command, `node scripts/lanes/budget.mjs --json ${budgetReportPath(RUN_ID)}`)
})

test('compose accepts the derived run: lane shapes, identities, and release-lane coverage', async () => {
  const cwd = await makeRun('composable')
  deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) })
  const lanes = readLaneResults({ cwd, runId: RUN_ID })
  const required = requiredRecordLanes(cwd)
  assert.deepEqual(required, [...REQUIRED_LANES])
  assert.deepEqual(laneRunProblems({ lanes, runId: RUN_ID, required }), [])
  assert.deepEqual(laneCoverage(laneCommands(lanes)).problems, [])
  assert.equal(requiredLanes({ invariants: [] }).join(','), REQUIRED_LANES.join(','))
})

test('the derived run is refused when a lane source is deleted', async () => {
  const cwd = await makeRun('missing-source', { omitLane: 'test-e2e' })
  assert.throws(
    () => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) }),
    /missing required lane\(s\).*test-e2e/u,
  )
  assert.throws(() => assertRequiredLanes({ cwd, runId: RUN_ID, required: REQUIRED_LANES }), /test-e2e/u)
})

test('the unit lane needs the coverage lane it derives from', async () => {
  const cwd = await makeRun('missing-coverage', { omitLane: 'test-unit' })
  assert.throws(
    () => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) }),
    /invalid test-unit source identity/u,
  )
})

test('checked transcript captures publish actual claim results only for a passing catalog entry', async () => {
  const cwd = await makeRun('checked-transcripts', { omitLane: 'check-transcripts' })
  const build = readBuildReceipt(cwd, RUN_ID, 'build')
  const options = { cwd, runId: RUN_ID, mode: 'record' }
  const capture = { presets: {} }
  const transcripts = join(cwd, 'tests/acceptance/transcripts')
  await mkdir(transcripts, { recursive: true })
  for (const file of ['snapshots.json', 'cowork-master.txt', 'cowork-topic.txt', 'cowork-reviewer.txt']) {
    await writeFile(join(transcripts, file), 'fixture')
  }
  const catalog = join(cwd, 'tests/acceptance/invariants.json')
  await recordCheckedClaims(build, capture, options)
  assert.equal(readLaneResults({ cwd, runId: RUN_ID }).has('check-transcripts'), false)
  await writeFile(catalog, JSON.stringify({ invariants: [{ checks: [{ lane: 'transcript', state: 'passing' }] }] }))
  await recordCheckedClaims(build, capture, { ...options, mode: 'pr' })
  assert.equal(readLaneResults({ cwd, runId: RUN_ID }).has('check-transcripts'), false)
  await recordCheckedClaims(build, capture, options)
  const lane = readLaneResults({ cwd, runId: RUN_ID }).get('check-transcripts')
  assert.equal(lane.identity.generation, build.record.generation)
  assert.ok(lane.results.claims.length > 0)
  assert.ok(lane.results.claims.every(claim => claim.passed === false))
})

test('derived unit evidence rejects a malformed, failed or build-bound source', async () => {
  const cwd = await makeRun('invalid-unit')
  const path = join(cwd, '.dsh-cowork/lanes', RUN_ID, 'test-unit.json')
  const unit = JSON.parse(await readFile(path, 'utf8'))
  for (const mutate of [
    row => { row.runId = 'other' },
    row => { row.command.exitCode = 1 },
    row => { row.results = null },
    row => { row.identity.generation = 'other' },
    row => { row.identity.artifactMode = 'measurement' },
    row => { row.identity.artifactFileCount = 1 },
    row => { delete row.identity.artifactDigestVersion },
  ]) {
    const row = structuredClone(unit)
    mutate(row)
    await writeFile(path, JSON.stringify(row))
    assert.throws(() => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) }))
  }
})

test('the budget lane needs the budget gate report', async () => {
  const cwd = await makeRun('missing-budget', { omitBudgetReport: true })
  assert.throws(
    () => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) }),
    /cannot read the budget report/u,
  )
})

test('a lane is never derived from a missing or failing command record', async () => {
  const cwd = await makeRun('bad-commands')
  assert.throws(
    () => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands({ omit: ['build'] })) }),
    /gate "build" has no command record/u,
  )
  assert.throws(
    () => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands({ buildExit: 1 })) }),
    /gate "build" exited 1; lanes are only derived from passing gates/u,
  )
  assert.throws(() => parseGateCommands('not json'), /not valid JSON/u)
  assert.throws(() => parseGateCommands(undefined), /DSH_GATE_COMMANDS is missing/u)
  assert.throws(() => parseGateCommands('[null]'), /every DSH_GATE_COMMANDS entry needs a gate id/u)
  assert.throws(() => parseGateCommands('[{"id":"x"}]'), /incomplete command record/u)
})

test('scheduled browser fails on missing tools even when the caller disables strictness', async () => {
  const cwd = await mkdtemp(join(fixtures, 'browser-tools-'))
  for (const path of ['scripts', 'tools', 'tests', 'src', 'package.json', 'package-lock.json']) {
    cpSync(join(root, path), join(cwd, path), { recursive: true })
  }
  fixtureInputs(cwd)
  const browser = GATES.find(item => item.id === 'test-browser')
  const build = {
    ...GATES.find(item => item.id === 'build'),
    command: process.execPath,
    args: ['--input-type=module', '-e', `import { fixtureBuild } from './tests/guards/build-fixture.mjs'
      await fixtureBuild(process.cwd(), process.env.DSH_GATE_RUN)`],
  }
  const graph = { gates: [build, browser], modes: { record: ['build', browser.id] }, resources: { host: 1 }, releaseLanes: ['build', 'browser'] }
  const env = withoutLaneEnvironment(process.env, {
    DSH_HEAVY_LOCK: join(cwd, 'heavy.lock'),
    DSH_BROWSER_STRICT: '0',
    DSH_BIN: join(cwd, 'missing-dsh'),
    PLAYWRIGHT_BROWSERS_PATH: join(cwd, 'empty-browsers'),
  })
  for (const [runId, dsh, reason] of [['host', env.DSH_BIN, /not available/u], ['chromium', process.execPath, /Chromium is not installed/u]]) {
    const result = await runGates({ cwd, mode: 'record', graph, base: 'HEAD', reuse: false, runId, env: { ...env, DSH_BIN: dsh }, log: () => {} })
    const [producer, panel] = result.ledger.gates
    assert.equal(producer.state, 'passed', producer.skipReason)
    assert.equal(result.exitCode, 1)
    assert.equal(panel.state, 'failed')
    const output = await readFile(join(cwd, '.dsh-cowork/gates', runId, 'test-browser.log'), 'utf8')
    assert.match(output, reason)
    assert.match(output, /FAIL browser-panel/u)
    assert.doesNotMatch(output, /SKIP browser-panel/u)
    assert.equal(existsSync(join(cwd, '.dsh-cowork/lanes', runId, 'test-browser.json')), false)
  }
  const standalone = await exec(process.execPath, ['scripts/lanes/browser-panel.mjs'], { cwd, env, timeout: 30_000 })
  assert.match(standalone.stdout, /SKIP browser-panel: .*not available/u)
  await assert.rejects(exec(process.execPath, ['scripts/lanes/browser-panel.mjs'], {
    cwd, env: { ...env, DSH_BROWSER_STRICT: '1' }, timeout: 30_000,
  }), error => error.code === 1 && /FAIL browser-panel: .*not available/u.test(error.stderr))
})

test('record does not start a gate whose synchronous preparation crosses the deadline', async t => {
  const cwd = await mkdtemp(join(fixtures, 'deadline-'))
  const gate = GATES.find(item => item.id === 'test-reproductions')
  const deadline = performance.now() + gate.timeoutMs
  const ctx = {
    cwd, mode: 'record', runId: 'expired', env: {}, ledgerDir: join(cwd, '.dsh-cowork/gates'),
    reuseDeadlines: new Map([[gate.id, deadline]]), readyAt: new Map(), records: new Map([[gate.id, { attempts: 0 }]]),
    lock: { held: false }, buildAbort: new AbortController(), running: new Map(), pending: [gate],
  }
  const expire = () => t.mock.method(performance, 'now', () => deadline)
  try {
    assert.throws(() => startGate(ctx, gate, expire), /deadline/u)
    assert.equal(ctx.running.size, 0)
  } finally {
    t.mock.restoreAll()
  }
})

test('the serial record deadline stops the last item before its individual timer', async () => {
  for (const [id, count] of [['test-negative-controls', 57], ['test-reproductions', 11]]) {
    const cwd = await mkdtemp(join(fixtures, 'serial-'))
    fixtureInputs(cwd)
    const gate = {
      ...GATES.find(item => item.id === id), command: process.execPath, needs: [], requiresBuild: false,
      resource: null, releaseLane: null, timeoutMs: 1_000,
      args: ['-e', `const { appendFileSync } = require('node:fs')
        for (let index = 1; index <= ${count}; index++) appendFileSync('items', index + '\\n')
        setTimeout(() => appendFileSync('success', 'late'), 10_000)`],
    }
    const graph = { gates: [gate], modes: { record: [id] }, resources: {}, releaseLanes: [] }
    const result = await runGates({ graph, mode: 'record', cwd, base: 'HEAD', reuse: false, log: () => {} })
    const items = (await readFile(join(cwd, 'items'), 'utf8')).trim().split('\n').map(Number)
    assert.deepEqual(items, Array.from({ length: count }, (_, index) => index + 1))
    assert.equal(result.exitCode, 1)
    assert.equal(result.ledger.gates[0].state, 'failed')
    assert.equal(result.ledger.gates[0].attempts, 1)
    assert.match(result.ledger.gates[0].skipReason, /timeout after 1000ms/u)
    assert.equal(existsSync(join(cwd, 'success')), false)
    assert.equal(existsSync(join(cwd, '.dsh-cowork/lanes')), false)
  }
})

async function summaryRun(cwd, options) {
  const script = `import { reportBudgetWarnings } from '${new URL('../../scripts/lib/job-summary.mjs', import.meta.url)}'
    reportBudgetWarnings('static', [])
    reportBudgetWarnings('unit', [])`
  const gate = { ...GATES.find(item => item.id === 'check-repo-rules'), command: process.execPath, args: ['--input-type=module', '-e', script] }
  return runGates({
    cwd, mode: 'record', runId: 'release', reuse: false, base: 'HEAD',
    graph: { gates: [gate], modes: { record: [gate.id] }, resources: {}, releaseLanes: [] },
    env: { ...process.env, ...options.env }, log: () => {},
    processTreeOptions: { enumerate: async () => [], enumerateSync: () => [] },
    ...options,
  })
}

test('a reused lane retains the worktree digest when record has an earlier base', async () => {
  const cwd = await mkdtemp(join(fixtures, 'reuse-diff-'))
  fixtureInputs(cwd)
  const opts = { cwd, timeout: 10_000 }
  const git = async (...args) => (await exec('git', args, opts)).stdout.trim()
  const base = await git('rev-parse', 'HEAD')
  await mkdir(join(cwd, 'tests'))
  await writeFile(join(cwd, 'src/fixture.ts'), 'export const value = 1\n')
  await writeFile(join(cwd, 'tests/fixture.test.mjs'), "import '../src/fixture.ts'\n")
  await writeFile(join(cwd, '.gitignore'), '.dsh-cowork/\nlib/\nnode_modules/\n')
  await git('add', '-A')
  await git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'inputs')
  const script = `import { runUnitCoverage } from '${new URL('../../scripts/lanes/test-coverage.mjs', import.meta.url)}'
    const { bundle } = await runUnitCoverage({ cwd: process.cwd(), jobs: 1 })
    import { writeLaneResult } from '${new URL('../../scripts/lib/lane-result.mjs', import.meta.url)}'
    writeLaneResult({ cwd: process.cwd(), runId: process.env.DSH_GATE_RUN, gateId: 'test-unit',
      command: ${JSON.stringify(command('node --test tests/fixture.test.mjs'))}, results: { coverageRef: bundle.ref } })`
  const gate = {
    ...GATES.find(item => item.id === 'test-unit'), command: process.execPath,
    args: ['--input-type=module', '-e', script], needs: [], after: [], inputs: ['package.json'],
  }
  const run = runId => runGates({
    cwd, mode: 'record', runId, base, graph: { gates: [gate], modes: { record: [gate.id] }, resources: {}, releaseLanes: ['unit'] },
    versions: { nodeVersion: process.version, dshVersion: 'fixture' }, log: () => {},
    processTreeOptions: { enumerate: async () => [], enumerateSync: () => [] },
  })
  const first = await run('first')
  assert.equal(first.exitCode, 0, JSON.stringify(first.ledger.gates))
  const second = await run('second')
  assert.equal(second.ledger.gates[0].state, 'reused')
  const lane = readLaneResults({ cwd, runId: 'second' }).get('test-unit')
  assert.equal(lane.reusedFrom.runId, 'first')
  assert.notEqual(second.ledger.identity.diffSha256, gitDiffSha256(cwd))
  assert.equal(lane.identity.diffSha256, gitDiffSha256(cwd))
})

test('record rejects budget fragment and raw report aliases before a child starts', async () => {
  for (const name of ['static-budget-warnings.json', 'unit-budget-warnings.json', 'budget.raw.json', 'invariant-delta.json']) {
    for (const present of [true, false]) {
      const cwd = await mkdtemp(join(fixtures, 'budget-'))
      fixtureInputs(cwd)
      const target = join(cwd, 'tests/acceptance/evidence/release.json')
      const summary = join(cwd, 'fragments')
      const raw = name.endsWith('warnings.json') ? summary : join(cwd, '.dsh-cowork/gates/release')
      await mkdir(dirname(target), { recursive: true })
      await mkdir(raw, { recursive: true })
      if (present) await writeFile(target, 'old')
      symlinkSync(target, join(raw, name))
      await assert.rejects(summaryRun(cwd, { env: { DSH_SUMMARY_DIR: summary }, ledgerDir: join(cwd, 'alternate') }), /output/)
      assert.equal(existsSync(target), present)
      if (present) assert.equal(await readFile(target, 'utf8'), 'old')
    }
  }
})

test('the budget child writes both fragments and rejects a link introduced after preflight', async () => {
  for (const linked of [false, true]) {
    const cwd = await mkdtemp(join(fixtures, 'budget-child-'))
    fixtureInputs(cwd)
    const target = join(cwd, 'tests/acceptance/evidence/release.json')
    const summary = join(cwd, 'fragments')
    await mkdir(summary)
    const result = await summaryRun(cwd, {
      env: { DSH_SUMMARY_DIR: summary },
      onReady: () => {
        if (linked) symlinkSync(target, join(summary, 'unit-budget-warnings.json'))
      },
    })
    assert.equal(result.exitCode, linked ? 1 : 0, result.ledger.abortReason)
    assert.equal(result.ledger.gates[0].state, linked ? 'failed' : 'passed')
    assert.equal(existsSync(target), false)
    for (const job of linked ? ['static'] : ['static', 'unit']) {
      const bytes = await readFile(join(summary, job + '-budget-warnings.json'), 'utf8')
      assert.deepEqual(JSON.parse(bytes), { job, budgetWarnings: [] })
    }
  }
})

test('record rejects output aliases before a summary or command list can replace evidence', async () => {
  const cwd = await mkdtemp(join(fixtures, 'outputs-'))
  fixtureInputs(cwd)
  const parent = join(cwd, 'tests/acceptance/evidence')
  await mkdir(parent, { recursive: true })
  const target = join(parent, 'release.json')
  const summary = path => ({ env: { GITHUB_STEP_SUMMARY: path } })
  await assert.rejects(summaryRun(cwd, summary(target)), /output|evidence/)
  assert.equal(existsSync(target), false)
  await writeFile(target, 'old')
  symlinkSync(parent, join(cwd, 'alias'))
  symlinkSync(target, join(cwd, 'test-unit.json'))
  linkSync(target, join(cwd, 'linked'))
  for (const options of [
    summary(join(cwd, 'alias/release.json')),
    summary(join(cwd, 'linked')),
    { env: { DSH_SUMMARY_DIR: cwd } },
    { commandsFile: target },
    { ledgerDir: parent },
  ]) {
    await assert.rejects(summaryRun(cwd, options), /output|evidence/)
    assert.equal(await readFile(target, 'utf8'), 'old')
  }
})

test('a record summary failure fails the ledger without attempting the same write again', async () => {
  const cwd = await mkdtemp(join(fixtures, 'summary-'))
  fixtureInputs(cwd)
  const summary = join(cwd, 'summary.md')
  const result = await summaryRun(cwd, {
    env: { GITHUB_STEP_SUMMARY: summary },
    onReady: () => { symlinkSync('missing', summary) },
  })
  assert.equal(result.exitCode, 1)
  assert.equal(result.ledger.summary.verdict, 'failed')
  assert.match(result.ledger.abortReason, /summary|output/)
  assert.equal(existsSync(join(cwd, 'missing')), false)
})

test('every required lane keeps a writer in the record graph', () => {
  assert.deepEqual([...REQUIRED_LANES], ['build', 'unit', 'test-e2e', 'test-browser', 'test-e2e-live', 'budget', 'test-negative-controls', 'test-reproductions'])
  assert.deepEqual([...DERIVED_LANES], ['build', 'unit', 'budget'])
  const recordGates = new Set(MODES.record)
  const channelLanes = Object.keys(LANE_GATES).filter((laneId) => laneId !== 'check-transcripts' || REQUIRED_LANES.includes(laneId))
  // Deleting one lane writer (or one derivation branch) leaves a required lane
  // with no source, which this partition rejects.
  assert.deepEqual(
    [...REQUIRED_LANES].filter((laneId) => !channelLanes.includes(laneId)).sort(),
    [...DERIVED_LANES].sort(),
  )
  for (const [laneId, gateId] of Object.entries(LANE_GATES)) {
    assert.ok(GATES.some((gate) => gate.id === gateId), `lane ${laneId} names missing gate ${gateId}`)
    assert.ok(recordGates.has(gateId), `lane ${laneId} needs gate ${gateId} in record mode`)
  }
  const compose = GATES.find((gate) => gate.id === 'evidence-compose')
  assert.equal(compose.prepare, 'record-lanes', 'compose must prepare the derived lanes first')
  assert.deepEqual(compose.needs, ['build', 'test-unit', 'test-host-smoke', 'test-host-smoke-floor', 'test-e2e', 'test-e2e-floor', 'check-transcripts', 'test-browser', 'test-e2e-live', 'test-budget', 'test-negative-controls', 'test-reproductions', 'coverage-layered', 'release-build'])
  assert.ok(recordGates.has('release-build'), 'release-build must still run before compose')
})

test('the CLI writes the lanes for a run and refuses an incomplete one', async () => {
  const cwd = await makeRun('cli')
  const ok = await exec(process.execPath, [recordLanesScript, '--run', RUN_ID], {
    cwd,
    env: { ...process.env, DSH_GATE_COMMANDS: gateCommands() },
  })
  assert.match(ok.stdout, new RegExp(`PASS record-lanes: ${String(REQUIRED_LANES.length)} required lanes for ${RUN_ID}`, 'u'))
  for (const gateId of DERIVED_LANES) assert.ok(existsSync(join(cwd, '.dsh-cowork/lanes', RUN_ID, `${gateId}.json`)))

  const incomplete = await makeRun('cli-incomplete', { omitLane: 'test-browser' })
  await assert.rejects(
    exec(process.execPath, [recordLanesScript, '--run', RUN_ID], { cwd: incomplete, env: { ...process.env, DSH_GATE_COMMANDS: gateCommands() } }),
    (error) => {
      assert.equal(error.code, 1)
      assert.match(error.stderr, /FAIL record-lanes: .*browser/u)
      return true
    },
  )
  const usage = await exec(process.execPath, [recordLanesScript, '--help'], { cwd })
  assert.match(usage.stdout, /usage: node tools\/gates\/record-lanes.mjs/u)

  const fixture = JSON.parse(await readFile(join(cwd, '.dsh-cowork/lanes', RUN_ID, 'build.json'), 'utf8'))
  assert.equal(fixture.gateId, 'build')
  assert.equal(fixture.runId, RUN_ID)
})

const HEALTH = 'check-code-health'

function claimFixture(cwd) {
  const gate = { id: HEALTH }
  const entry = { gate }
  const ctx = {
    cwd, mode: 'quick', runId: 'claim-fixture', records: new Map(), env: {}, coverageIndex: { version: 1 },
    running: new Map([[HEALTH, entry]]), buildAbort: new AbortController(),
  }
  return { gate, entry, ctx }
}

function claimEnv(endpoint) {
  return { DSH_GATE_RUN: 'claim-fixture', DSH_GATE_MODE: 'quick', DSH_GATE_ID: HEALTH, ...endpoint.environment }
}

test('coverage claims require a running gate and are consumed once', async t => {
  const { gate, entry, ctx } = claimFixture(fixtures)
  const endpoint = await prepareCoverageEndpoint(ctx, gate, Infinity)
  t.after(() => endpoint.close())
  const env = claimEnv(endpoint)
  await assert.rejects(claimCoverage(ctx.cwd, HEALTH, { ...env }), /authorization unavailable/u)
  endpoint.activate(entry)
  await assert.rejects(claimCoverage(ctx.cwd, 'coverage-gaps', { ...env }), /wrong coverage authorization/u)
  const results = await Promise.allSettled([1, 2].map(() => claimCoverage(ctx.cwd, HEALTH, { ...env })))
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  assert.deepEqual(results.find(item => item.status === 'fulfilled').value.sources, { 'test-unit': null })
  assert.equal(endpoint.completed, true)
  await assert.rejects(claimCoverage(ctx.cwd, HEALTH, { ...env }), /authorization unavailable/u)
})

test('a cancelled or expired coverage claim cannot start a fresh attempt', async t => {
  const { gate, entry, ctx } = claimFixture(fixtures)
  await assert.rejects(prepareCoverageEndpoint(ctx, gate, performance.now() - 1), /deadline/u)
  const endpoint = await prepareCoverageEndpoint(ctx, gate, Infinity)
  t.after(() => endpoint.close())
  endpoint.activate(entry)
  ctx.buildAbort.abort()
  await assert.rejects(claimCoverage(ctx.cwd, HEALTH, claimEnv(endpoint)), /authorization unavailable/u)
  assert.equal(endpoint.completed, false)
})

test('a forced runner exit leaves no usable coverage authorization', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rr5-claim-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'runner.mjs')
  await writeFile(file, `
    import { prepareCoverageEndpoint } from '${new URL('../../tools/gates/coverage-bundle.mjs', import.meta.url)}'
    const HEALTH = 'check-code-health'
    ${claimFixture.toString()}
    ${claimEnv.toString()}
    const { gate, entry, ctx } = claimFixture(process.cwd())
    const endpoint = await prepareCoverageEndpoint(ctx, gate, Infinity)
    if (process.env.PHASE === 'started') endpoint.activate(entry)
    process.send(claimEnv(endpoint))
    process.on('message', () => {})
  `)
  for (const phase of ['prepared', 'started']) {
    const runner = fork(file, [], { cwd: dir, env: { PATH: process.env.PATH, TMPDIR: dir, PHASE: phase }, silent: true })
    const stopped = once(runner, 'exit')
    const [env] = await once(runner, 'message')
    runner.kill('SIGKILL')
    assert.equal((await stopped)[1], 'SIGKILL')
    await assert.rejects(claimCoverage(dir, HEALTH, env), /authorization unavailable/u)
  }
})
