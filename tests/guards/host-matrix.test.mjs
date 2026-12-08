import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
} from '../../scripts/evidence/dsh-host-session.mjs'
import { parseHostVersion } from '../../tests/e2e/support/versions.mjs'
import { hostProblems, writeLaneResult } from '../../scripts/evidence/lane-result.mjs'
import { hostMatrixWarnings } from '../../tools/invariant-evidence.mjs'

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

/** Run the host-smoke entry point with an explicit host environment. */
function runHostSmoke(env) {
  return spawnSync(process.execPath, ['scripts/evidence/host-smoke.mjs'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, DSH_BIN_LATEST: '', DSH_BIN_FLOOR: '', DSH_BIN: '', DSH_HOST_ROLE: '', ...env },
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
      gateId: 'host-smoke-floor',
      runId: 'run-host-matrix',
      identity: { headSha: 'a'.repeat(40), artifactSha256: 'b'.repeat(64), diffSha256: 'c'.repeat(64) },
      command: { command: 'node scripts/evidence/host-smoke.mjs', exitCode: 0, startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:00.000Z' },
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
    assert.match(result.stdout, /SKIP host-smoke: host matrix: DSH_BIN_FLOOR is required/u)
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
