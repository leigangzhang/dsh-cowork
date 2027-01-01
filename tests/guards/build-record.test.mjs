import test from 'node:test'
import assert from 'node:assert/strict'
import { linkSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildArtifact } from '../../scripts/build/build-artifact.mjs'
import { readBuildReceipt, verifyBuildRecord } from '../../scripts/lib/build-record.mjs'
import { laneIdentity } from '../../scripts/lib/lane-result.mjs'
import { execFileSync } from 'node:child_process'
import { fixtureBuild, fixtureCompile, fixtureInputs, fixtureRecord } from './build-fixture.mjs'

test('unit identity ignores an unrelated or incomplete lib', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cowork-unit-build-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd })
  execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd })
  mkdirSync(join(cwd, 'lib'))
  writeFileSync(join(cwd, 'lib/index.js'), 'partial')
  assert.equal(laneIdentity(cwd).artifactSha256, null)
})


test('a build rejects independent root and object tampering', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cowork-build-tamper-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const build = await fixtureBuild(cwd)
  const rootFile = join(cwd, 'lib/client.js')
  const original = readFileSync(rootFile)
  writeFileSync(rootFile, Buffer.alloc(original.length))
  assert.throws(() => verifyBuildRecord(cwd, 'measurement'), /mismatch/)
  writeFileSync(rootFile, original)
  writeFileSync(join(build.packageRoot, 'lib/client.js'), Buffer.alloc(original.length))
  assert.throws(() => verifyBuildRecord(cwd, 'measurement'), /mismatch/)
})

test('receipts, file sets and links must match the original build', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cowork-build-schema-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'package.json'), '{"name":"fixture","version":"1.0.0"}')
  const { measurement } = await fixtureRecord(cwd, 'schema')
  const receiptPath = join(cwd, '.dsh-cowork/builds/schema/build.json')
  const original = readFileSync(receiptPath)
  const receipt = JSON.parse(original)
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, extra: true }) + '\n')
  assert.throws(() => readBuildReceipt(cwd, 'schema', 'build'), /invalid build receipt fields/)
  writeFileSync(receiptPath, original)
  assert.throws(() => readBuildReceipt(cwd, '../schema', 'build'), /invalid build run id/)
  const extra = join(cwd, 'lib/extra.js')
  writeFileSync(extra, 'unexpected')
  assert.throws(() => verifyBuildRecord(cwd, 'measurement'), /mismatch/)
  rmSync(extra)
  linkSync(join(cwd, 'lib/client.js'), extra)
  assert.throws(() => verifyBuildRecord(cwd, 'measurement'), /unsupported build file/)
  rmSync(extra)
  symlinkSync(join(measurement.packageRoot, 'lib/client.js'), extra)
  assert.throws(() => verifyBuildRecord(cwd, 'measurement'), /unsupported build file/)
})

test('a failed post-commit validation removes the record', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cowork-build-validation-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  fixtureInputs(cwd)
  await assert.rejects(buildArtifact({
    cwd, mode: 'measurement', compile: fixtureCompile,
    checkpoint(phase) {
      if (phase === 'committed') writeFileSync(join(cwd, 'lib/client.js'), 'changed')
    },
  }), /mismatch/)
  assert.equal(existsSync(join(cwd, '.dsh-cowork/build/measurement.json')), false)
})
