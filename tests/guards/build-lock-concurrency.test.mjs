import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildArtifact } from '../../scripts/build/build-artifact.mjs'
import { withBuildLock, recheckBuild, verifyBuildRecord } from '../../scripts/lib/build-record.mjs'
import { publishLaneResult } from '../../scripts/lib/lane-result.mjs'
import { fixtureCompile, fixtureInputs } from './build-fixture.mjs'

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'cowork-build-lock-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  fixtureInputs(cwd)
  return { cwd, mode: 'measurement', compile: fixtureCompile }
}

test('concurrent cold consumers share one committed generation', async (t) => {
  const options = fixture(t)
  let count = 0
  const compile = (input) => {
    count += 1
    fixtureCompile(input)
  }
  const builds = await Promise.all([1, 2].map(() => buildArtifact({ ...options, compile, reuse: true })))
  assert.equal(count, 1)
  assert.equal(builds[0].record.generation, builds[1].record.generation)
})

test('an interrupted build does not expose a successful record', async (t) => {
  const options = fixture(t)
  const first = await buildArtifact(options)
  await assert.rejects(buildArtifact({ ...options, checkpoint(phase) {
    if (phase === 'before-commit') throw new Error('injected write failure')
  } }), /injected write failure/)
  assert.equal(existsSync(first.recordPath), false)
  assert.throws(() => verifyBuildRecord(options.cwd, 'measurement'), /unfinished build/)
  const next = await buildArtifact({ ...options, reuse: true })
  assert.notEqual(first.record.generation, next.record.generation)
})

test('a superseded generation cannot publish even when the output bytes agree', async (t) => {
  const options = fixture(t)
  const first = await buildArtifact(options)
  const second = await buildArtifact(options)
  assert.equal(first.record.artifactSha256, second.record.artifactSha256)
  await assert.rejects(publishLaneResult({
    cwd: options.cwd, runId: 'old', gateId: 'test-browser', results: {},
    command: { command: 'fixture', exitCode: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
  }, first), /generation changed/)
  assert.equal(existsSync(join(options.cwd, '.dsh-cowork/lanes/old/test-browser.json')), false)
})

test('a waiting writer cannot replace the build during final publication', async (t) => {
  const options = fixture(t)
  const build = await buildArtifact(options)
  let writer
  const path = join(options.cwd, '.dsh-cowork/result')
  await withBuildLock(options.cwd, async () => {
    recheckBuild(options.cwd, build)
    writer = buildArtifact(options)
    writeFileSync(path, build.record.generation)
    assert.equal(verifyBuildRecord(options.cwd, 'measurement').record.generation, build.record.generation)
  })
  const next = await writer
  assert.equal(readFileSync(path, 'utf8'), build.record.generation)
  assert.notEqual(next.record.generation, build.record.generation)
})

test('cancellation and expired deadlines reject lock acquisition', async (t) => {
  const { cwd } = fixture(t)
  const controller = new AbortController()
  await withBuildLock(cwd, async () => {
    const pending = withBuildLock(cwd, () => assert.fail('unexpected commit'), { signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, /cancelled/)
  })
  await assert.rejects(withBuildLock(cwd, () => assert.fail('unexpected commit'), { deadline: 0 }), /deadline/)
})
