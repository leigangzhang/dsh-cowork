import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildArtifact } from '../../scripts/build/build-artifact.mjs'
import { createBuildRun, readBuildReceipt, withBuildLock, recheckBuild, verifyBuildRecord } from '../../scripts/lib/build-record.mjs'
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

test('private compilation releases the publication lock and same-generation consumers wait', async (t) => {
  const options = fixture(t)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const joined = Promise.withResolvers()
  let compiled = 0
  const owner = buildArtifact({ ...options, async compile(input) {
    compiled += 1
    entered.resolve()
    await resume.promise
    fixtureCompile(input)
  } })
  await entered.promise
  try {
    await withBuildLock(options.cwd, () => {
      assert.throws(() => verifyBuildRecord(options.cwd, 'measurement'), /unfinished build/)
    }, { deadline: performance.now() + 1_000 })
    const reader = buildArtifact({ ...options, reuse: true, checkpoint(phase) {
      if (phase === 'waiting') joined.resolve()
    } })
    await joined.promise
    resume.resolve()
    const [first, second] = await Promise.all([owner, reader])
    assert.equal(first.record.generation, second.record.generation)
    assert.equal(compiled, 1)
  } finally {
    resume.resolve()
    await owner
  }
})

test('a cancelled long-lived producer allows the next call in the same instance to recover', async (t) => {
  const options = fixture(t)
  const controller = new AbortController()
  await assert.rejects(buildArtifact({ ...options, signal: controller.signal, compile(input) {
    fixtureCompile(input)
    controller.abort()
  } }), /cancelled/)
  const next = await buildArtifact({ ...options, reuse: true })
  assert.equal(verifyBuildRecord(options.cwd, 'measurement').record.generation, next.record.generation)
})

test('same-generation waiters bind their own receipts and cannot take over an active producer', async (t) => {
  const options = fixture(t)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const joined = Promise.withResolvers()
  createBuildRun(options.cwd, 'first')
  createBuildRun(options.cwd, 'second')
  let compiles = 0
  const owner = buildArtifact({ ...options, gateRun: 'first', async compile(input) {
    compiles += 1
    entered.resolve()
    await resume.promise
    fixtureCompile(input)
  } })
  await entered.promise
  try {
    await assert.rejects(buildArtifact({ ...options, mode: 'release' }), /conflicting active build/)
    const waiter = buildArtifact({ ...options, gateRun: 'second', checkpoint(phase) {
      if (phase === 'waiting') joined.resolve()
    } })
    await joined.promise
    resume.resolve()
    const [first, second] = await Promise.all([owner, waiter])
    assert.equal(compiles, 1)
    assert.equal(first.record.generation, second.record.generation)
    for (const runId of ['first', 'second']) {
      assert.equal(readBuildReceipt(options.cwd, runId, 'build').record.generation, first.record.generation)
    }
  } finally {
    resume.resolve()
    await owner
  }
})

test('an expired owner cannot publish, and a later call recovers its marker', async (t) => {
  const options = fixture(t)
  createBuildRun(options.cwd, 'expired')
  const deadline = performance.now() + 1_000
  await assert.rejects(buildArtifact({ ...options, deadline, gateRun: 'expired', compile(input) {
    fixtureCompile(input)
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, remaining)
  } }), /deadline/)
  assert.equal(existsSync(join(options.cwd, '.dsh-cowork/builds/expired/build.json')), false)
  assert.throws(() => verifyBuildRecord(options.cwd, 'measurement'), /unfinished build/)
  const next = await buildArtifact({ ...options, reuse: true })
  assert.equal(verifyBuildRecord(options.cwd, 'measurement').record.generation, next.record.generation)
})

test('an invalidated slot rejects a foreign owner marker instead of guessing recovery', async (t) => {
  const options = fixture(t)
  const build = await buildArtifact(options)
  writeFileSync(build.marker, 'building\n')
  await assert.rejects(buildArtifact({ ...options, reuse: true }), /JSON|invalid build/)
  assert.equal(readFileSync(build.marker, 'utf8'), 'building\n')
})

test('a cancelled waiter leaves the producer and its generation intact', async (t) => {
  const options = fixture(t)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const joined = Promise.withResolvers()
  const controller = new AbortController()
  const owner = buildArtifact({ ...options, async compile(input) {
    entered.resolve()
    await resume.promise
    fixtureCompile(input)
  } })
  await entered.promise
  try {
    const waiter = buildArtifact({ ...options, signal: controller.signal, checkpoint(phase) {
      if (phase === 'waiting') joined.resolve()
    } })
    await joined.promise
    controller.abort()
    await assert.rejects(waiter, /cancelled/)
  } finally {
    resume.resolve()
    const result = await owner
    recheckBuild(options.cwd, result)
  }
})

test('a stale owner cannot publish a replacement after its token changes', async (t) => {
  const options = fixture(t)
  const marker = join(options.cwd, '.dsh-cowork/build/.building')
  await assert.rejects(buildArtifact({ ...options, checkpoint(phase) {
    if (phase !== 'hashed') return
    const owner = JSON.parse(readFileSync(marker, 'utf8'))
    owner.ownerToken = '00000000-0000-4000-8000-000000000000:00000000-0000-4000-8000-000000000000'
    writeFileSync(marker, JSON.stringify(owner) + '\n')
  } }), /ownership changed/)
  assert.equal(existsSync(join(options.cwd, 'lib')), false)
  await assert.rejects(buildArtifact({ ...options, mode: 'release' }), /conflicting active build/)
})

test('a failed receipt leaves a previously verified build intact', async (t) => {
  const options = fixture(t)
  await assert.rejects(buildArtifact({ ...options, gateRun: 'missing-run' }), /ENOENT/)
  const record = verifyBuildRecord(options.cwd, 'measurement')
  const next = await buildArtifact({ ...options, reuse: true })
  assert.equal(next.record.generation, record.record.generation)
})

test('an interrupted marker over an existing record allows only an owned recovery', async (t) => {
  const options = fixture(t)
  const first = await buildArtifact(options)
  const original = readFileSync(first.recordPath)
  await assert.rejects(buildArtifact({ ...options, checkpoint(phase) {
    if (phase === 'marked') throw new Error('interrupted before invalidation')
  } }), /interrupted before invalidation/)
  assert.deepEqual(readFileSync(first.recordPath), original)
  assert.throws(() => verifyBuildRecord(options.cwd, 'measurement'), /unfinished build/)
  const next = await buildArtifact({ ...options, reuse: true })
  assert.notEqual(first.record.generation, next.record.generation)
})

test('an altered previous record remains protected after a marker interruption', async (t) => {
  const options = fixture(t)
  const first = await buildArtifact(options)
  await assert.rejects(buildArtifact({ ...options, checkpoint(phase) {
    if (phase === 'marked') throw new Error('interrupted before invalidation')
  } }), /interrupted before invalidation/)
  const changed = { ...first.record, fileCount: first.record.fileCount + 1 }
  writeFileSync(first.recordPath, JSON.stringify(changed) + '\n')
  await assert.rejects(buildArtifact({ ...options, reuse: true }), /recovery|previous/)
  assert.deepEqual(JSON.parse(readFileSync(first.recordPath, 'utf8')), changed)
})

test('an old generation remains protected when its replacement has a conflicting outcome', async (t) => {
  const options = fixture(t)
  const first = await buildArtifact(options)
  await assert.rejects(buildArtifact({ ...options, checkpoint(phase) {
    if (phase === 'marked') throw new Error('interrupted')
  } }), /interrupted/)
  const marker = JSON.parse(readFileSync(first.marker, 'utf8'))
  const outcomePath = join(options.cwd, '.dsh-cowork/builds/objects', marker.generation, 'outcome.json')
  const outcome = JSON.parse(readFileSync(outcomePath, 'utf8'))
  writeFileSync(outcomePath, JSON.stringify({ ...outcome, generation: first.record.generation }) + '\n')
  await assert.rejects(buildArtifact(options), /conflicting build outcome/)
  assert.equal(JSON.parse(readFileSync(first.recordPath, 'utf8')).generation, first.record.generation)
  assert.equal(existsSync(first.marker), true)
})

test('a mode switch cannot leave an old measurement record visible after interruption', async (t) => {
  const options = fixture(t)
  const first = await buildArtifact(options)
  await assert.rejects(buildArtifact({ ...options, mode: 'release', checkpoint(phase) {
    if (phase === 'marked') throw new Error('interrupted')
  } }), /interrupted/)
  assert.throws(() => verifyBuildRecord(options.cwd, 'measurement'), /unfinished build/)
  const next = await buildArtifact({ ...options, reuse: true })
  assert.notEqual(first.record.generation, next.record.generation)
})
