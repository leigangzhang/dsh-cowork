import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  RELEASE_GATE_FORMAT_VERSION,
  RELEASE_LANE_SPECS,
  laneCoverage,
  releaseGateReport,
  releaseGateSelfTestCases,
  releaseGateSelfTestFailures,
} from '../../tools/release-gate.mjs'
import { HEAVY_COMMANDS } from '../../scripts/lib/heavy-contract.mjs'
import { RELEASE_LANES as GRAPH_RELEASE_LANES } from '../../tools/gates/graph.mjs'
import { MODES } from '../../tools/gates/modes.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')
const catalog = JSON.parse(read('tests/acceptance/invariants.json'))
const report = JSON.parse(read('tests/acceptance/evidence/release.json'))

test('the release gate self-test covers every rule and is green', () => {
  assert.equal(RELEASE_GATE_FORMAT_VERSION, 1)
  assert.ok(releaseGateSelfTestCases().length >= 7)
  assert.deepEqual(releaseGateSelfTestFailures(), [])
})

test('the current release evidence is blocked by its critical and high invariants', () => {
  const decision = releaseGateReport({ catalog, report })
  assert.ok(decision.blockers.length > 0, 'the unfixed product must block a release')
  assert.ok(decision.blockers.some((blocker) => /INV-FLOW-1: critical invariant is (?:violated|unverified)/u.test(blocker)), JSON.stringify(decision.blockers))
  assert.ok(decision.blockers.some((blocker) => /INV-ROUTE-1: high invariant is (?:violated|unverified)/u.test(blocker)), JSON.stringify(decision.blockers))
  assert.ok(decision.rows.every((row) => ['holds', 'violated', 'unverified'].includes(row.status)))
})

test('the release gate matches lane commands by their scripts/lanes paths', () => {
  const migrated = report.commands.map((row) => ({
    ...row,
    command: row.command.replaceAll('scripts/evidence/', 'scripts/lanes/'),
  }))
  const coverage = laneCoverage(migrated)
  assert.deepEqual(coverage.problems, [])
  assert.equal(coverage.lanes.length, 8)
  assert.ok(coverage.lanes.every((lane) => lane.passed))
  // The committed evidence predates the lane move; exact path matching rejects
  // the old scripts/evidence commands until the evidence is re-recorded.
  const stale = laneCoverage(report.commands)
  for (const lane of ['keyless-e2e', 'browser', 'live', 'budget', 'negative']) {
    assert.ok(stale.problems.some((problem) => problem.includes(`blocking lane ${lane} has no recorded command`)), `${lane} must reject the old scripts/evidence path`)
  }
  const basenameOnly = laneCoverage([{ command: 'node e2e.mjs --out /tmp/e2e.json', exitCode: 0 }])
  assert.ok(basenameOnly.problems.some((problem) => problem.includes('blocking lane keyless-e2e has no recorded command')), 'a bare basename must not satisfy the lane matcher')
})

test('only the executable entry can cover a lane, even with a matching path suffix', () => {
  for (const command of [
    'node other/e2e.mjs',
    'node other/scripts/lanes/e2e.mjs',
    'node scripts/lanes/e2e.mjs.bak',
    'node other/e2e.mjs --out scripts/lanes/e2e.mjs',
    'node scripts/lanes/e2e.mjs --mode live --mode keyless',
    'node scripts/lanes/e2e.mjs --out /tmp/file --mode live',
  ]) {
    const { lanes } = laneCoverage([{ command, exitCode: 0 }])
    assert.ok(lanes.every(lane => !lane.passed), command)
  }
  const { lanes } = laneCoverage([
    { command: 'node scripts/lanes/e2e.mjs', exitCode: 0 },
    { command: 'node scripts/lanes/e2e.mjs', exitCode: 1 },
    { command: 'DSH_BROWSER_STRICT=1 node scripts/lanes/browser-panel.mjs', exitCode: 0 },
    { command: 'node --test --test-reporter=tap tests/a.test.mjs', exitCode: 0 },
  ])
  assert.deepEqual(lanes.filter(lane => lane.passed).map(lane => lane.id), ['unit', 'browser'])
})

test('E2E mode options use the executable token, including equals syntax', () => {
  const passed = args => laneCoverage([{ command: 'node scripts/lanes/e2e.mjs ' + args, exitCode: 0 }])
    .lanes.filter(lane => lane.passed).map(lane => lane.id)
  assert.deepEqual(passed('--mode=live --out /tmp/live.json'), ['live'])
  assert.deepEqual(passed('--mode=keyless'), ['keyless-e2e'])
  assert.deepEqual(passed('--mode keyless'), ['keyless-e2e'])
  for (const args of ['--mode=bash', '--mode=unknown', '--mode=', '--mode', '--mode live --mode=keyless',
    '--mode=live --mode=live', '--mode keyless --mode=bash', '--out x --mode=live']) {
    assert.deepEqual(passed(args), [], args)
  }
})

test('the release workflow runs the release aggregate after precheck and before publishing', () => {
  const workflow = read('.github/workflows/release.yml')
  const precheck = workflow.indexOf('scripts/ci/release-precheck.mjs')
  const gates = workflow.indexOf('npm run gates -- release')
  const publish = workflow.indexOf('npm publish')
  assert.ok(precheck >= 0, 'missing release precheck')
  assert.ok(gates > precheck, 'gates release must follow the precheck')
  assert.ok(publish > gates, 'gates release must run before npm publish')
  assert.deepEqual([...MODES.release], ['build', 'evidence-verify', 'release-verify', 'release-pack-check'])
})

test('the PR gate runs the static and heavy aggregates from the graph', () => {
  const ci = read('.github/workflows/ci.yml')
  assert.match(ci, /run: npm run gates -- static --base "\$\(git rev-parse HEAD\^1\)"/u)
  assert.ok(MODES.static.includes('check-invariant-delta'), 'the static aggregate keeps the catalog delta')
  assert.match(ci, /run: npm run gates -- heavy --base "\$BASE_SHA" --commands-file "\$HEAVY_COMMANDS_FILE"/u)
  assert.deepEqual(HEAVY_COMMANDS.map((command) => command.name), [...MODES.heavy])
  const scripts = JSON.parse(read('package.json')).scripts
  assert.equal(scripts['release:verify'], 'node scripts/evidence/release-gate.mjs')
  assert.equal(scripts['check:invariant-delta'], 'node tools/invariant-delta.mjs')
})

test('the blocking release lanes are exactly the graph release lanes', () => {
  assert.deepEqual(RELEASE_LANE_SPECS.map((lane) => lane.id), [...GRAPH_RELEASE_LANES])
  assert.deepEqual([...GRAPH_RELEASE_LANES], [
    'build',
    'unit',
    'keyless-e2e',
    'browser',
    'live',
    'budget',
    'negative',
    'reproduction',
  ])
  for (const lane of RELEASE_LANE_SPECS) assert.equal(typeof lane.match, 'function', `${lane.id} needs a matcher`)
})

test('a single-binary host matrix is a warning, never an unqualified dual-version pass', () => {
  const single = structuredClone(report)
  single.hosts[0].binarySha256 = single.hosts[1].binarySha256
  const decision = releaseGateReport({ catalog, report: single })
  assert.equal(decision.warnings.length, 1)
  assert.match(decision.warnings[0], /floor and latest are the same binary/u)
  assert.match(decision.warnings[0], /not dual-version evidence/u)
  assert.equal(decision.blockers.some((blocker) => blocker.includes('host matrix:')), false, 'the warning must not become a blocker')

  const two = structuredClone(report)
  two.hosts[0].binarySha256 = 'a'.repeat(64)
  two.hosts[1].binarySha256 = 'b'.repeat(64)
  assert.deepEqual(releaseGateReport({ catalog, report: two }).warnings, [], 'two binaries must stay quiet')
})

test('the release gate accepts a floor row annotated as reused from latest and rejects a malformed one', () => {
  const annotated = structuredClone(report)
  annotated.hosts = annotated.hosts.map((row) => row.role === 'floor'
    ? {
      ...row,
      reusedFrom: [
        { runId: 'run-2026-12-03', headSha: 'a'.repeat(40), gateId: 'test-host-smoke' },
        { runId: 'run-2026-12-03', headSha: 'a'.repeat(40), gateId: 'test-e2e' },
      ],
    }
    : row)
  const decision = releaseGateReport({ catalog, report: annotated })
  assert.equal(decision.blockers.some((blocker) => blocker.includes('host matrix:')), false, 'a valid reuse annotation must not block')
  assert.match(decision.warnings[0], /same binary/u)
  const malformed = structuredClone(annotated)
  malformed.hosts[0].reusedFrom = [{ runId: 'run-2026-12-03' }]
  assert.ok(
    releaseGateReport({ catalog, report: malformed }).blockers.some((blocker) => blocker.includes('hosts[0].reusedFrom[0]: reusedFrom.headSha')),
    'a malformed annotation must turn the release gate red',
  )
})

test('a medium invariant without an owner or exit path becomes a blocker', () => {
  const broken = structuredClone(catalog)
  // A holds invariant is not a blocker to start with, so pick one the gate
  // must already treat as open before the owner/exit-path rule is removed.
  const medium = broken.invariants.find(
    (invariant) => invariant.severity === 'medium' && invariant.status !== 'holds',
  )
  assert.ok(medium !== undefined)
  delete medium.nextAction
  medium.sources = medium.sources.filter((source) => !/^KI-\d+$/u.test(source))
  const decision = releaseGateReport({ catalog: broken, report })
  assert.ok(decision.blockers.some((blocker) => blocker.includes(`${medium.id}: medium invariant is`)), JSON.stringify(decision.blockers))
})
