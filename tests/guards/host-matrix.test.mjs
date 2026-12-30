import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import {
  HOST_ROLES,
  binaryForHostRole,
  compareHostVersions,
  floorRequirement,
  hostIdentityFor,
  hostMatrixPreflight,
  hostRoleFrom,
} from '../../scripts/lib/dsh-host-session.mjs'
import { parseHostVersion } from '../../scripts/lib/versions.mjs'
import { fixtureInputs } from './build-fixture.mjs'
import { hostProblems, writeLaneResult } from '../../scripts/lib/lane-result.mjs'
import { hostFloorReuse, writeHostFloorLane } from '../../tools/gates/host-floor.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { hostMatrixWarnings } from '../../tools/invariant-evidence.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

/**
 * The host matrix contract (PLAN-V0.4 §7 E10).
 *
 * The binary probes use tiny fixtures, not a real DSH install: the contract is
 * "the floor binary must report a version satisfying engines.dsh, the latest
 * must not be older, and the lane records the role with a path hash". The last
 * two tests run the real `host-smoke.mjs` entry point as the negative control:
 * a wrong floor must exit non-zero and print the expected range, and outside
 * strict mode the same condition is a named skip.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const floorRange = floorRequirement(packageJson).range

/** Write one executable that answers `--version` with `version`. */
function fakeHost(directory, name, version, { exitCode = 0 } = {}) {
  const path = join(directory, name)
  writeFileSync(path, `#!/bin/sh\necho "${version}"\nexit ${String(exitCode)}\n`)
  chmodSync(path, 0o755)
  return path
}

/** A temporary directory of fake host binaries. */
function hostFixture() {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-host-matrix-'))
  return {
    directory,
    floor: fakeHost(directory, 'floor.sh', '0.2.1-rc.2'),
    latest: fakeHost(directory, 'latest.sh', '0.2.2-rc.5'),
    oldFloor: fakeHost(directory, 'old-floor.sh', '0.2.1-rc.1'),
    oldLatest: fakeHost(directory, 'old-latest.sh', '0.2.0'),
    nonsense: fakeHost(directory, 'nonsense.sh', 'not-a-version'),
    cleanup: () => rmSync(directory, { recursive: true, force: true }),
  }
}

/** Run the host-smoke entry point with only the host variables this test sets. */
function runHostSmoke(env) {
  return spawnSync(process.execPath, ['scripts/lanes/host-smoke.mjs'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: withoutLaneEnvironment(process.env, env),
  })
}

test('host versions compare with prerelease ordering', () => {
  assert.deepEqual(parseHostVersion('0.2.1-rc.2'), { major: 0, minor: 2, patch: 1, prerelease: ['rc', '2'], text: '0.2.1-rc.2' })
  assert.equal(parseHostVersion('nope'), null)
  assert.ok(compareHostVersions('0.2.1-rc.1', '0.2.1-rc.2') < 0)
  assert.ok(compareHostVersions('0.2.1-rc.2', '0.2.1') < 0, 'a release outranks its prereleases')
  assert.ok(compareHostVersions('0.2.1', '0.2.2-alpha.1') < 0)
  assert.ok(compareHostVersions('0.2.2-rc.10', '0.2.2-rc.9') > 0, 'numeric identifiers compare numerically')
  assert.equal(compareHostVersions('v0.2.1-rc.2', '0.2.1-rc.2'), 0)
})

test('the floor requirement reads only an unambiguous >= range', () => {
  assert.deepEqual(floorRequirement({ engines: { dsh: '>=0.2.1-rc.2' } }), {
    range: '>=0.2.1-rc.2',
    minimum: '0.2.1-rc.2',
    parsed: parseHostVersion('0.2.1-rc.2'),
  })
  assert.throws(() => floorRequirement({ engines: {} }), /engines\.dsh is missing/u)
  assert.throws(() => floorRequirement({ engines: { dsh: '^0.2.1' } }), /not a ">=<version>" range/u)
})

test('role and binary resolution never silently aliases the floor host', () => {
  assert.equal(hostRoleFrom({}), 'latest')
  assert.equal(hostRoleFrom({ DSH_HOST_ROLE: 'floor' }), 'floor')
  assert.throws(() => hostRoleFrom({ DSH_HOST_ROLE: 'newest' }), /DSH_HOST_ROLE must be one of floor\|latest/u)
  assert.equal(binaryForHostRole('latest', {}), 'dsh')
  assert.equal(binaryForHostRole('latest', { DSH_BIN: '/opt/dsh' }), '/opt/dsh')
  assert.equal(binaryForHostRole('latest', { DSH_BIN: '/opt/dsh', DSH_BIN_LATEST: '/opt/new' }), '/opt/new')
  assert.throws(() => binaryForHostRole('floor', {}), /DSH_BIN_FLOOR is required for the floor host/u)
  assert.throws(() => binaryForHostRole('nope', {}), /unknown host role/u)
})

test('the matrix preflight accepts a floor within the range and hashes the binary path', () => {
  const fixture = hostFixture()
  try {
    const env = { DSH_BIN_FLOOR: fixture.floor, DSH_BIN_LATEST: fixture.latest }
    const matrix = hostMatrixPreflight({ environment: env, packageJson })
    assert.equal(matrix.floor.version, '0.2.1-rc.2')
    assert.equal(matrix.latest.version, '0.2.2-rc.5')
    assert.equal(matrix.requirement.range, floorRange)
    assert.equal(matrix.floor.binarySha256, createHash('sha256').update(resolve(fixture.floor)).digest('hex'))
  } finally {
    fixture.cleanup()
  }
})

test('the minimum host and the 0.4 release candidate form a distinct matrix', () => {
  const fixture = hostFixture()
  try {
    const latest = fakeHost(fixture.directory, 'candidate.sh', '0.4.0-rc.1')
    const environment = { DSH_BIN_FLOOR: fixture.floor, DSH_BIN_LATEST: latest }
    const matrix = hostMatrixPreflight({ environment, packageJson })
    assert.equal(matrix.floor.version, '0.2.1-rc.2')
    assert.equal(matrix.latest.version, '0.4.0-rc.1')
    assert.notEqual(matrix.floor.binarySha256, matrix.latest.binarySha256)
  } finally {
    fixture.cleanup()
  }
})

test('a floor below engines.dsh fails and names the expected range', () => {
  const fixture = hostFixture()
  try {
    assert.throws(
      () => hostMatrixPreflight({ environment: { DSH_BIN_FLOOR: fixture.oldFloor, DSH_BIN_LATEST: fixture.latest }, packageJson }),
      new RegExp(`reports 0\\.2\\.1-rc\\.1; expected >=0\\.2\\.1-rc\\.2 \\(package\\.json engines\\.dsh\\)`, 'u'),
    )
    assert.throws(
      () => hostMatrixPreflight({ environment: { DSH_BIN_FLOOR: fixture.floor, DSH_BIN_LATEST: fixture.oldLatest }, packageJson }),
      /older than the floor host 0\.2\.1-rc\.2/u,
    )
    assert.throws(
      () => hostMatrixPreflight({ environment: { DSH_BIN_FLOOR: fixture.nonsense, DSH_BIN_LATEST: fixture.latest }, packageJson }),
      /unparseable version "not-a-version"/u,
    )
    assert.throws(
      () => hostIdentityFor({ role: 'floor', environment: { DSH_BIN_FLOOR: join(fixture.directory, 'missing') }, packageJson }),
      /--version failed.*expected >=0\.2\.1-rc\.2/u,
    )
  } finally {
    fixture.cleanup()
  }
})

test('host lane blocks carry the role and reject a bad shape', () => {
  assert.deepEqual(hostProblems({ role: 'floor', version: '0.2.1-rc.2', binarySha256: 'a'.repeat(64) }), [])
  assert.deepEqual(hostProblems({ role: 'latest', version: '0.2.2', binarySha256: 'b'.repeat(64) }), [])
  assert.deepEqual(hostProblems({ role: 'newest', version: '0.2.2', binarySha256: 'b'.repeat(64) }), ['host.role must be floor|latest'])
  assert.deepEqual(hostProblems({ role: 'floor', version: '', binarySha256: 'b'.repeat(64) }), ['host.version must be the reported DSH version'])
  assert.deepEqual(hostProblems({ role: 'floor', version: '0.2.1', binarySha256: 'nope' }), ['host.binarySha256 must be a SHA-256 of the binary path'])
  assert.deepEqual(hostProblems(null), ['host must be an object with role, version, and binarySha256'])
})

test('a lane result records the host block when the channel ran on a host', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-lane-host-'))
  try {
    const host = { role: 'floor', version: '0.2.1-rc.2', binarySha256: 'a'.repeat(64) }
    const written = writeLaneResult({
      cwd: directory,
      gateId: 'test-host-smoke-floor',
      runId: 'run-host-matrix',
      identity: { headSha: 'a'.repeat(40), artifactSha256: 'b'.repeat(64), diffSha256: 'c'.repeat(64) },
      command: { command: 'node scripts/lanes/host-smoke.mjs', exitCode: 0, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:00.000Z' },
      results: { checks: [] },
      host,
    })
    assert.deepEqual(written.result.host, host)
    const parsed = JSON.parse(readFileSync(written.path, 'utf8'))
    assert.deepEqual(parsed.host, host)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the host-smoke negative control exits non-zero when DSH_BIN_FLOOR is below the floor', () => {
  const fixture = hostFixture()
  try {
    const result = runHostSmoke({
      DSH_HOST_ROLE: 'floor',
      DSH_HOST_SMOKE_STRICT: '1',
      DSH_BIN_LATEST: fixture.latest,
      DSH_BIN_FLOOR: fixture.oldFloor,
    })
    assert.notEqual(result.status, 0, `expected a non-zero exit, got ${String(result.status)}: ${result.stdout}`)
    assert.match(result.stderr, new RegExp(`expected >=0\\.2\\.1-rc\\.2 \\(package\\.json engines\\.dsh\\)`, 'u'))
  } finally {
    fixture.cleanup()
  }
})

test('outside strict mode the same missing matrix is a named skip, never a silent pass', () => {
  const fixture = hostFixture()
  try {
    const result = runHostSmoke({ DSH_HOST_ROLE: 'floor', DSH_BIN_LATEST: fixture.latest })
    assert.equal(result.status, 0)
    assert.match(result.stdout, /SKIP test-host-smoke: host matrix: DSH_BIN_FLOOR is required/u)
  } finally {
    fixture.cleanup()
  }
})

test('one binary recorded for both roles warns; two binaries do not', () => {
  const row = (role, binary) => ({ role, version: '0.2.1-rc.2', binarySha256: binary, gates: [] })
  const same = hostMatrixWarnings([row('floor', 'a'.repeat(64)), row('latest', 'a'.repeat(64))])
  assert.equal(same.length, 1, 'the same binary must not pass silently')
  assert.match(same[0], /floor and latest are the same binary/u)
  assert.match(same[0], /not dual-version evidence/u)
  assert.match(same[0], /KI-95/u)
  assert.deepEqual(hostMatrixWarnings([row('floor', 'a'.repeat(64)), row('latest', 'b'.repeat(64))]), [])
  assert.deepEqual(hostMatrixWarnings([row('floor', 'a'.repeat(64))]), [], 'one role alone is a missing-record problem, not this warning')
})

test('the host roles the graph references are the roles this module defines', () => {
  assert.deepEqual([...HOST_ROLES], ['floor', 'latest'])
})

/** Write a latest-gate lane the floor decision can inspect. */
function writeLatestLane(cwd, runId, latestGateId, version, binarySha256 = 'b'.repeat(64)) {
  const time = '2026-01-01T00:00:00.000Z'
  return writeLaneResult({
    cwd,
    gateId: latestGateId,
    runId,
    identity: { headSha: 'a'.repeat(40), diffSha256: 'c'.repeat(64), artifactSha256: 'd'.repeat(64) },
    command: { command: `node ${latestGateId}.mjs`, exitCode: 0, startedAt: time, finishedAt: time },
    results: { marker: latestGateId },
    host: { role: 'latest', version, binarySha256 },
  }).result
}

/** Host identity with the parsed version the preflight seam returns. */
function identityOf(role, binary, version, binarySha256) {
  return { role, binary, version, parsed: parseHostVersion(version), binarySha256 }
}

test('a same-version floor gate reuses the passing latest lane only when the latest gate passed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-floor-reuse-'))
  const runId = 'run-floor-reuse'
  const headSha = 'a'.repeat(40)
  try {
    const lane = writeLatestLane(dir, runId, 'test-host-smoke', '0.2.1-rc.2')
    const preflight = () => ({
      floor: identityOf('floor', '/opt/floor/dsh', '0.2.1-rc.2', 'e'.repeat(64)),
      latest: identityOf('latest', '/opt/latest/dsh', '0.2.1-rc.2', 'b'.repeat(64)),
      requirement: { range: '>=0.2.1-rc.2' },
    })
    const decision = hostFloorReuse({
      gate: { id: 'test-host-smoke-floor', hostRole: 'floor' },
      latestGateId: 'test-host-smoke',
      latestRecord: { state: 'passed', reusedFrom: null },
      context: { cwd: dir, runId, headSha },
      preflight,
    })
    assert.equal(decision.reason, 'floor == latest (dsh 0.2.1-rc.2); covered by test-host-smoke')
    assert.deepEqual(decision.reusedFrom, { runId, headSha, gateId: 'test-host-smoke' })
    assert.equal(decision.lane.gateId, 'test-host-smoke')

    const written = writeHostFloorLane({ cwd: dir, runId, gateId: 'test-host-smoke-floor', latestLane: lane, reusedFrom: decision.reusedFrom })
    assert.equal(written.gateId, 'test-host-smoke-floor')
    assert.equal(written.host.role, 'floor')
    assert.equal(written.host.version, '0.2.1-rc.2')
    assert.equal(written.host.binarySha256, 'b'.repeat(64))
    assert.deepEqual(written.reusedFrom, decision.reusedFrom)

    assert.equal(hostFloorReuse({
      gate: { id: 'test-host-smoke-floor', hostRole: 'floor' },
      latestGateId: 'test-host-smoke',
      latestRecord: { state: 'failed', reusedFrom: null },
      context: { cwd: dir, runId, headSha },
      preflight,
    }), null, 'a failed latest gate must not cover the floor gate')
    assert.equal(hostFloorReuse({
      gate: { id: 'test-host-smoke-floor', hostRole: 'floor' },
      latestGateId: 'test-host-smoke',
      latestRecord: { state: 'passed', reusedFrom: null },
      context: { cwd: dir, runId: 'another-run', headSha },
      preflight,
    }), null, 'a missing latest lane in this run must not cover the floor gate')
    assert.throws(
      () => writeHostFloorLane({ cwd: dir, runId, gateId: 'test-host-smoke-floor', latestLane: { command: {}, results: {}, identity: {} }, reusedFrom: decision.reusedFrom }),
      /carries no host block/u,
      'a latest lane without a host block must be refused',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('different host versions run the floor gate, and a same-realpath binary still reuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-floor-diff-'))
  const runId = 'run-floor-diff'
  const headSha = 'a'.repeat(40)
  try {
    const real = join(dir, 'real-dsh')
    const alias = join(dir, 'alias-dsh')
    writeFileSync(real, '#!/bin/sh\n')
    symlinkSync(real, alias)
    writeLatestLane(dir, runId, 'test-host-smoke', '0.2.2-rc.5')
    const record = { state: 'passed', reusedFrom: null }
    const different = hostFloorReuse({
      gate: { id: 'test-host-smoke-floor', hostRole: 'floor' },
      latestGateId: 'test-host-smoke',
      latestRecord: record,
      context: { cwd: dir, runId, headSha },
      preflight: () => ({
        floor: identityOf('floor', join(dir, 'floor-only'), '0.2.1-rc.2', 'e'.repeat(64)),
        latest: identityOf('latest', real, '0.2.2-rc.5', 'b'.repeat(64)),
        requirement: { range: '>=0.2.1-rc.2' },
      }),
    })
    assert.equal(different, null, 'different versions must run the floor gate')

    const sameVersion = hostFloorReuse({
      gate: { id: 'test-host-smoke-floor', hostRole: 'floor' },
      latestGateId: 'test-host-smoke',
      latestRecord: record,
      context: { cwd: dir, runId, headSha },
      preflight: () => ({
        floor: identityOf('floor', join(dir, 'floor-only'), '0.2.2-rc.5', 'e'.repeat(64)),
        latest: identityOf('latest', real, '0.2.2-rc.5', 'b'.repeat(64)),
        requirement: { range: '>=0.2.1-rc.2' },
      }),
    })
    assert.ok(sameVersion !== null, 'equal versions on different binaries must cover the floor gate')

    const sameRealpath = hostFloorReuse({
      gate: { id: 'test-host-smoke-floor', hostRole: 'floor' },
      latestGateId: 'test-host-smoke',
      latestRecord: record,
      context: { cwd: dir, runId, headSha },
      preflight: () => ({
        floor: identityOf('floor', alias, '0.2.1-rc.2', 'e'.repeat(64)),
        latest: identityOf('latest', real, '0.2.2-rc.5', 'b'.repeat(64)),
        requirement: { range: '>=0.2.1-rc.2' },
      }),
    })
    assert.match(sameRealpath.reason, /floor binary == latest binary.*covered by test-host-smoke/u, 'the same realpath must cover the floor gate')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** One synthetic gate declaration accepted by the graph validator. */
function runnerGate(id, spec = {}) {
  return {
    id,
    label: id,
    command: process.execPath,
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
    timeoutMs: 60_000,
    summary: 'gate',
    prepare: null,
    hostRole: null,
    ...spec,
  }
}

/** A temporary git repository with two fake host binaries. */
function floorRunFixture(name, { floorVersion = '0.2.1-rc.2', latestVersion = '0.2.1-rc.2' } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), `cowork-floor-run-${name}-`))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'fixture', engines: { dsh: '>=0.2.1-rc.2' } }))
  writeFileSync(join(cwd, '.gitignore'), '.dsh-cowork/\n')
  mkdirSync(join(cwd, '.dsh-cowork'), { recursive: true })
  const floor = fakeHost(cwd, 'floor-dsh', floorVersion)
  const latest = fakeHost(cwd, 'latest-dsh', latestVersion)
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd, encoding: 'utf8' })
  spawnSync('git', ['add', '.'], { cwd, encoding: 'utf8' })
  spawnSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd, encoding: 'utf8' })
  const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).stdout.trim()
  return {
    cwd,
    floor,
    latest,
    headSha,
    cleanup: () => rmSync(cwd, { recursive: true, force: true }),
  }
}

/** Run one floor scenario through the real runner. */
async function runFloorScenario(fixture, {
  runId,
  mode = 'record',
  latestExit = 0,
  includeLatest = true,
  latestLaneVersion = '0.2.1-rc.2',
  commandsFile = null,
  floorTimeoutMs = null,
  trailingFailure = false,
} = {}) {
  fixtureInputs(fixture.cwd)
  const time = '2026-01-01T00:00:00.000Z'
  const marker = join(fixture.cwd, '.dsh-cowork', 'floor-ran.txt')
  if (includeLatest) {
    writeLaneResult({
      cwd: fixture.cwd,
      gateId: 'test-host-smoke',
      runId,
      identity: { headSha: fixture.headSha, diffSha256: 'c'.repeat(64), artifactSha256: null },
      command: { command: 'node scripts/lanes/host-smoke.mjs', exitCode: 0, startedAt: time, finishedAt: time },
      results: { marker: 'latest' },
      host: { role: 'latest', version: latestLaneVersion, binarySha256: hostIdentityFor({role: 'latest', environment: {DSH_BIN_LATEST: fixture.latest}, packageJson}).binarySha256 },
    })
  }
  const floorScript = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'ran\\n')`
  const latestScript = latestExit === 0 ? `
    import { readBuildReceipt } from '${new URL('../../scripts/lib/build-record.mjs', import.meta.url)}'
    import { laneIdentity, readLaneResults, writeLaneResult } from '${new URL('../../scripts/lib/lane-result.mjs', import.meta.url)}'
    const cwd = process.cwd()
    const runId = process.env.DSH_GATE_RUN
    const build = readBuildReceipt(cwd, runId, 'build')
    const lane = readLaneResults({cwd, runId}).get('test-host-smoke')
    writeLaneResult({ ...lane, cwd, identity: laneIdentity(cwd, build.record) })
  ` : `process.exit(${String(latestExit)})`
  const latestGate = runnerGate('test-host-smoke', {
    hostRole: 'latest',
    resource: 'host',
    env: { DSH_HOST_ROLE: 'latest' },
    needs: ['build'],
    testGate: true,
    args: ['--input-type=module', '-e', latestScript],
  })
  const floorGate = runnerGate('test-host-smoke-floor', {
    hostRole: 'floor',
    resource: 'host',
    env: { DSH_HOST_ROLE: 'floor' },
    needs: ['build'],
    after: ['test-host-smoke'],
    testGate: true,
    args: ['-e', floorScript],
    ...(floorTimeoutMs === null ? {} : { timeoutMs: floorTimeoutMs }),
  })
  const boomGate = runnerGate('boom', { after: ['test-host-smoke-floor'], args: ['-e', 'process.exit(1)'] })
  const build = runnerGate('build', {
    args: ['--input-type=module', '-e', `import { fixtureBuild } from '${new URL('./build-fixture.mjs', import.meta.url)}'; await fixtureBuild(process.cwd(), process.env.DSH_GATE_RUN)`],
  })
  const gates = [build, latestGate, floorGate, ...(trailingFailure ? [boomGate] : [])]
  const selected = includeLatest ? gates.map((entry) => entry.id) : ['build', 'test-host-smoke-floor', ...(trailingFailure ? ['boom'] : [])]
  const graph = {
    gates,
    modes: { [mode]: selected },
    resources: { host: 1, live: 1 },
    releaseLanes: ['unit'],
  }
  const env = withoutLaneEnvironment(process.env, {
    DSH_HEAVY_LOCK: join(fixture.cwd, '.dsh-cowork', 'heavy.lock'),
    DSH_BIN_FLOOR: fixture.floor,
    DSH_BIN_LATEST: fixture.latest,
  })
  delete env.GITHUB_STEP_SUMMARY
  delete env.GITHUB_ACTIONS
  const result = await runGates({
    graph,
    mode,
    cwd: fixture.cwd,
    base: 'HEAD',
    failFast: mode !== 'quick',
    runId,
    env,
    ...(commandsFile === null ? {} : { commandsFile }),
  })
  return { result, marker }
}

test('the runner skips and reuses a floor gate with matching host versions and records the reason', async () => {
  const fixture = floorRunFixture('same')
  try {
    const commandsPath = join(fixture.cwd, 'commands.jsonl')
    const { result, marker } = await runFloorScenario(fixture, { runId: 'run-floor-same', commandsFile: commandsPath })
    assert.equal(result.exitCode, 0)
    const floor = result.ledger.gates.find((entry) => entry.id === 'test-host-smoke-floor')
    assert.equal(floor.state, 'reused')
    assert.notEqual(floor.state, 'passed', 'a skipped floor gate must never read as passed')
    assert.equal(floor.exitCode, 0)
    assert.equal(floor.skipReason, 'floor == latest (dsh 0.2.1-rc.2); covered by test-host-smoke')
    assert.deepEqual(floor.reusedFrom, { runId: 'run-floor-same', headSha: fixture.headSha, gateId: 'test-host-smoke' })
    assert.equal(existsSync(marker), false, 'the skipped floor gate must not execute')
    assert.deepEqual(result.ledger.summary.passed, ['build', 'test-host-smoke'])
    assert.deepEqual(result.ledger.summary.reused, ['test-host-smoke-floor'])
    const lane = JSON.parse(readFileSync(join(fixture.cwd, '.dsh-cowork/lanes/run-floor-same/test-host-smoke-floor.json'), 'utf8'))
    assert.equal(lane.host.role, 'floor')
    assert.equal(lane.host.version, '0.2.1-rc.2')
    assert.deepEqual(lane.reusedFrom, floor.reusedFrom)
    const rows = readFileSync(commandsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const row = rows.find((entry) => entry.name === 'test-host-smoke-floor')
    assert.equal(row.state, 'reused')
    assert.equal(row.reason, floor.skipReason)
    assert.deepEqual(row.reusedFrom, floor.reusedFrom)
  } finally {
    fixture.cleanup()
  }
})

test('different host versions execute the floor gate instead of reusing it', async () => {
  const fixture = floorRunFixture('different', { floorVersion: '0.2.1-rc.2', latestVersion: '0.2.2-rc.5' })
  try {
    const { result, marker } = await runFloorScenario(fixture, {
      runId: 'run-floor-different',
      mode: 'quick',
      latestLaneVersion: '0.2.2-rc.5',
    })
    assert.equal(result.exitCode, 0)
    const floor = result.ledger.gates.find((entry) => entry.id === 'test-host-smoke-floor')
    assert.equal(floor.state, 'passed')
    assert.notEqual(floor.state, 'reused', 'different versions must not reuse the floor gate')
    assert.equal(floor.reusedFrom, null)
    assert.equal(floor.skipReason, null)
    assert.match(readFileSync(marker, 'utf8'), /^ran$/mu)
  } finally {
    fixture.cleanup()
  }
})

test('a failed or absent latest gate lets the floor gate run normally and never reuses it', async () => {
  const failedFixture = floorRunFixture('latest-failed')
  try {
    const { result, marker } = await runFloorScenario(failedFixture, {
      runId: 'run-floor-failed',
      mode: 'quick',
      latestExit: 2,
    })
    assert.equal(result.exitCode, 1)
    const latest = result.ledger.gates.find((entry) => entry.id === 'test-host-smoke')
    const floor = result.ledger.gates.find((entry) => entry.id === 'test-host-smoke-floor')
    assert.equal(latest.state, 'failed')
    assert.equal(floor.state, 'passed', 'a failed latest gate must leave the floor gate unchanged')
    assert.equal(floor.reusedFrom, null)
    assert.match(readFileSync(marker, 'utf8'), /^ran$/mu)
  } finally {
    failedFixture.cleanup()
  }
  const absentFixture = floorRunFixture('latest-absent')
  try {
    const { result, marker } = await runFloorScenario(absentFixture, {
      runId: 'run-floor-absent',
      mode: 'quick',
      includeLatest: false,
    })
    assert.equal(result.exitCode, 0)
    const floor = result.ledger.gates.find((entry) => entry.id === 'test-host-smoke-floor')
    assert.equal(floor.state, 'passed')
    assert.equal(floor.reusedFrom, null)
    assert.match(readFileSync(marker, 'utf8'), /^ran$/mu)
  } finally {
    absentFixture.cleanup()
  }
})

test('a reused floor gate arms no timeout timer and stays reused under fail-fast', async () => {
  const fixture = floorRunFixture('reuse-failfast')
  try {
    const { result, marker } = await runFloorScenario(fixture, {
      runId: 'run-floor-reuse-failfast',
      floorTimeoutMs: 1,
      trailingFailure: true,
    })
    assert.equal(result.exitCode, 1)
    const floor = result.ledger.gates.find((entry) => entry.id === 'test-host-smoke-floor')
    assert.equal(floor.state, 'reused')
    assert.equal(floor.skipReason, 'floor == latest (dsh 0.2.1-rc.2); covered by test-host-smoke')
    assert.equal(floor.durationMs, 0)
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'boom').state, 'failed')
    assert.equal(existsSync(marker), false, 'the reused floor gate must not execute or time out')
  } finally {
    fixture.cleanup()
  }
})
