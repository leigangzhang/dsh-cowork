import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { GATES, MODES } from '../../tools/gates/graph.mjs'
import {
  DERIVED_LANES,
  LANE_GATES,
  assertRequiredLanes,
  budgetReportPath,
  deriveRecordLanes,
  parseGateCommands,
  requiredRecordLanes,
} from '../../tools/gates/record-lanes.mjs'
import { REQUIRED_LANES, laneRunProblems, requiredLanes } from '../../scripts/evidence/evidence-compose.mjs'
import { readLaneResults, writeLaneResult } from '../../scripts/evidence/lane-result.mjs'
import { laneCoverage } from '../../tools/release-gate.mjs'

/**
 * The record-mode lane derivation that makes `npm run gates -- record` composable.
 *
 * The fixture is a run directory with the lanes the real channel scripts write
 * plus the scheduler's `DSH_GATE_COMMANDS` payload; the tests prove the derived
 * build/unit/budget lanes satisfy `evidence-compose` and the release-lane
 * matchers, and that deleting any lane source makes the run uncomposable.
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
    { id: 'release-build', command: 'DSH_COWORK_SOURCEMAP=0 npm run build', exitCode: 0, ...TIMES },
    { id: 'unit-coverage', command: 'npm run test:coverage', exitCode: 0, ...TIMES },
    { id: 'budget', command: `npm run test:budget -- --json ${budgetReportPath(RUN_ID)}`, exitCode: 0, ...TIMES },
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
  await writeFile(join(cwd, 'package.json'), '{"name":"fixture"}\n')
  await writeFile(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}\n')
  await writeFile(join(cwd, 'tests/acceptance/invariants.json'), JSON.stringify({ formatVersion: 2, invariants: [] }))
  const lanes = [
    lane('unit-coverage', 'node scripts/evidence/test-coverage.mjs', {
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
    lane('e2e', 'node scripts/evidence/e2e.mjs --out <tmp>/e2e.json', { scenarios: [] }),
    lane('browser', 'node scripts/evidence/browser-panel.mjs --json <tmp>/browser.json', { scenarios: [] }),
    lane('live', 'node scripts/evidence/e2e.mjs --mode live --out <tmp>/live.json', { live: [] }),
    lane('negative', 'node scripts/evidence/negative-controls.mjs --json <tmp>/negative.json', { controls: [] }),
    lane('reproduction', 'node tests/acceptance/reproductions/index.mjs --json <tmp>/reproduce.json', { reproductions: [] }),
    lane('transcripts', 'node scripts/evidence/transcripts.mjs --json <tmp>/transcripts.json', { transcripts: [] }),
  ]
  for (const entry of lanes) {
    if (options.omitLane === entry.gateId) continue
    writeLaneResult({ cwd, gateId: entry.gateId, runId: RUN_ID, identity: IDENTITY, command: entry.command, results: entry.results })
  }
  if (options.omitBudgetReport !== true) {
    await writeFile(join(cwd, budgetReportPath(RUN_ID)), JSON.stringify({ metrics: { 'budget-check': { passed: true, samples: 3 } } }))
  }
  return cwd
}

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
  assert.deepEqual(result.identity, IDENTITY)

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
  assert.match(unit.results.derivedFrom.command, /npm run test:coverage/u)
  assert.equal(unit.command.command, 'npm run test:coverage')
  assert.deepEqual(unit.identity, IDENTITY)

  const build = lanes.get('build')
  assert.deepEqual(build.results.commands.map((row) => row.command), ['npm run build', 'DSH_COWORK_SOURCEMAP=0 npm run build'])
  assert.equal(build.command.command, 'DSH_COWORK_SOURCEMAP=0 npm run build')

  const budget = lanes.get('budget')
  assert.deepEqual(budget.results.budgets, { metrics: { 'budget-check': { passed: true, samples: 3 } } })
  assert.equal(budget.command.command, `node scripts/evidence/budget.mjs --json ${budgetReportPath(RUN_ID)}`)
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
  const cwd = await makeRun('missing-source', { omitLane: 'e2e' })
  assert.throws(
    () => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) }),
    /missing required lane\(s\).*e2e/u,
  )
  assert.throws(() => assertRequiredLanes({ cwd, runId: RUN_ID, required: REQUIRED_LANES }), /e2e/u)
})

test('the unit lane needs the coverage lane it derives from', async () => {
  const cwd = await makeRun('missing-coverage', { omitLane: 'unit-coverage' })
  assert.throws(
    () => deriveRecordLanes({ cwd, runId: RUN_ID, commands: parseGateCommands(gateCommands()) }),
    /unit-coverage lane is missing.*no measured identity/u,
  )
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

test('every required lane keeps a writer in the record graph', () => {
  assert.deepEqual([...REQUIRED_LANES], ['build', 'unit', 'e2e', 'browser', 'live', 'budget', 'negative', 'reproduction'])
  assert.deepEqual([...DERIVED_LANES], ['build', 'unit', 'budget'])
  const recordGates = new Set(MODES.record)
  const channelLanes = Object.keys(LANE_GATES).filter((laneId) => laneId !== 'transcripts' || REQUIRED_LANES.includes(laneId))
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
  const compose = GATES.find((gate) => gate.id === 'compose')
  assert.equal(compose.prepare, 'record-lanes', 'compose must prepare the derived lanes first')
  assert.deepEqual(compose.needs, ['release-build'])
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

  const incomplete = await makeRun('cli-incomplete', { omitLane: 'browser' })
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
