import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { measureInputs, verifyInputs, readCoverage, coverageSources, claimRun, gateSources, UNIT, BROWSER, LAYER } from '../../tools/gates/coverage-bundle.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { GATES } from '../../tools/gates/graph.mjs'
import { tryReuseGate } from '../../tools/gates/ledger.mjs'
import { publishLaneResult, laneResultPath } from '../../scripts/lib/lane-result.mjs'
import { withBuildLock } from '../../scripts/lib/build-record.mjs'
import { prepareLiveEndpoint } from '../../scripts/lib/live-runner.mjs'
import { startGate } from '../../tools/gates/process.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

/**
 * E6 channel-result reuse: the scheduler-level behavior of
 * `tools/gates/scheduler.mjs`.
 *
 * Split out of `gates-runner.test.mjs` to keep every guards file inside the
 * 1,200-line test budget. Each test runs a synthetic channel against a
 * throwaway git repository and proves the reuse key, the ledger state, and the
 * refusal rules without touching the host.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const exec = promisify(execFile)
const node = process.execPath
let lockPath

before(async () => {
  lockPath = join(await mkdtemp(join(tmpdir(), 'gates-reuse-lock-')), 'heavy.lock')
})

after(async () => {
  await rm(dirname(lockPath), { recursive: true, force: true })
})

/** An environment that never inherits a held machine lock from the test runner. */
function cleanEnv(extra = {}) {
  const env = withoutLaneEnvironment(process.env, { DSH_HEAVY_LOCK: lockPath, ...extra })
  if (!Object.hasOwn(extra, 'GITHUB_STEP_SUMMARY')) delete env.GITHUB_STEP_SUMMARY
  return env
}

/** One gate declaration with the graph's defaults. */
function gate(id, spec = {}) {
  return {
    id,
    label: id,
    command: node,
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
    summary: id === 'test-unit' ? 'unit' : id === 'check-invariant-delta' ? 'invariant-delta' : 'gate',
    prepare: null,
    ...spec,
  }
}

/** A graph that passes validation. */
function graphOf(gates, modes, resources = { host: 1, live: 1 }) {
  return { gates, modes, resources, releaseLanes: ['unit'] }
}

/** The status of every gate, keyed by id. */
function states(ledger) {
  return Object.fromEntries(ledger.gates.map((entry) => [entry.id, entry.state]))
}

// ---------------------------------------------------------------------------
// E6: channel-result reuse
// ---------------------------------------------------------------------------

/** Toolchain versions the reuse fixtures pin, so no test depends on the host. */
const REUSE_VERSIONS = Object.freeze({ nodeVersion: 'v-fixture', dshVersion: 'dsh-fixture', modelVersion: null })

/** The fixture channel script: log one line, optionally write a lane and lib/. */
function channelSource(laneResultUrl) {
  return `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { laneIdentity, writeLaneResult } from '${laneResultUrl}'
import { fixtureBuild } from '${pathToFileURL(resolve(root, 'tests/guards/build-fixture.mjs')).href}'
import { artifactIdentity, readBuildReceipt } from '${pathToFileURL(resolve(root, 'scripts/lib/build-record.mjs')).href}'
appendFileSync(process.env.FIXTURE_LOG, \`\${process.env.FIXTURE_NAME}\\n\`)
const lane = process.env.FIXTURE_LANE ?? ''
const { startCoverage, finishCoverage, exportCoverage } = await import('${pathToFileURL(resolve(root, 'tools/gates/coverage-bundle.mjs')).href}')
const { gitState, sha256 } = await import('${pathToFileURL(resolve(root, 'scripts/lib/identity.mjs')).href}')
const { istanbulCoverageFromRecords } = await import('${pathToFileURL(resolve(root, 'scripts/lib/coverage-istanbul.mjs')).href}')
const { parseLcov } = await import('${pathToFileURL(resolve(root, 'scripts/lib/coverage-lcov.mjs')).href}')
const attempt = ['test-unit', 'test-browser'].includes(lane) ? await startCoverage(process.cwd(), lane) : null
const lcov = 'TN:\\nSF:src/a.ts\\nDA:1,1\\nend_of_record\\n'
if (lane === 'test-unit') {
  const data = JSON.stringify(istanbulCoverageFromRecords(parseLcov(lcov), { root: process.cwd() }))
  mkdirSync(attempt.dir + '/istanbul')
  writeFileSync(attempt.dir + '/istanbul/coverage-final.json', data)
  writeFileSync(attempt.dir + '/unit.lcov', lcov)
  writeFileSync(attempt.dir + '/unit.json', JSON.stringify({
    formatVersion: 1, lane: 'unit', gateRun: attempt.ref.runId, exitCode: 0,
    artifact: gitState(process.cwd()), istanbul: { sha256: sha256(data), files: 1, functions: 0 },
  }))
}
if (lane === 'test-browser') {
  const { createHash } = await import('node:crypto')
  const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex')
  const { record } = readBuildReceipt(process.cwd(), process.env.DSH_GATE_RUN, 'build')
  writeFileSync(attempt.dir + '/browser.lcov', lcov)
  writeFileSync(attempt.dir + '/client.json', JSON.stringify({ formatVersion: 1, files: [{ file: 'src/a.ts' }], artifact: {
    ...gitState(process.cwd()), build: { ...artifactIdentity(record), generation: record.generation },
    clientSha256: hash('lib/client.js'), mapSha256: hash('lib/client.js.map'),
  } }))
}
const bundle = attempt ? finishCoverage(attempt) : null
if (bundle) exportCoverage(process.cwd(), bundle)
if (lane !== '') {
  writeLaneResult({
    cwd: process.cwd(),
    gateId: lane,
    identity: laneIdentity(process.cwd(), lane === 'test-browser' ? readBuildReceipt(process.cwd(), process.env.DSH_GATE_RUN, 'build').record : null),
    runId: process.env.DSH_GATE_RUN,
    command: { command: 'node scripts/run.mjs', exitCode: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
    results: { marker: process.env.FIXTURE_NAME, coverageRef: bundle?.ref },
  })
}
if (process.env.FIXTURE_WRITE_LIB === '1') {
  await fixtureBuild(process.cwd(), process.env.DSH_GATE_RUN)
}
process.exit(Number(process.env.FIXTURE_EXIT ?? '0'))
`
}

/**
 * A fixture repository the reuse tests can advance one commit at a time.
 *
 * The channel log lives outside the repository so it never dirties the tree.
 *
 * @returns {Promise<{cwd: string, log: string, env: object, cleanup: () => Promise<void>}>} Fixture facts.
 */
async function reuseRepo() {
  const cwd = await mkdtemp(join(tmpdir(), 'gates-reuse-'))
  const logDirectory = await mkdtemp(join(tmpdir(), 'gates-reuse-log-'))
  const log = join(logDirectory, 'runs.log')
  await writeFile(log, '')
  await mkdir(join(cwd, 'inputs'), { recursive: true })
  await mkdir(join(cwd, 'other'), { recursive: true })
  await mkdir(join(cwd, 'tests'), { recursive: true })
  await mkdir(join(cwd, 'lib'), { recursive: true })
  await mkdir(join(cwd, 'scripts'), { recursive: true })
  await writeFile(join(cwd, 'inputs/data.txt'), 'one\n')
  await writeFile(join(cwd, 'other/data.txt'), 'other\n')
  await writeFile(join(cwd, 'tests/a.test.mjs'), '// fixture test\n')
  await writeFile(join(cwd, 'lib/index.js'), 'export const built = 1\n')
  await writeFile(join(cwd, '.gitignore'), '.dsh-cowork/\nlib/\ncoverage/\n')
  const laneResultUrl = pathToFileURL(resolve(root, 'scripts/lib/lane-result.mjs')).href
  await writeFile(join(cwd, 'scripts/run.mjs'), channelSource(laneResultUrl))
  await gitIn(cwd, ['init', '-q', '-b', 'main'])
  await gitIn(cwd, ['add', '-A'])
  await gitIn(cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'])
  return {
    cwd,
    log,
    env: { FIXTURE_LOG: log },
    cleanup: async () => {
      await rm(cwd, { recursive: true, force: true })
      await rm(logDirectory, { recursive: true, force: true })
    },
  }
}

/** Git in one fixture repository. */
async function gitIn(cwd, args) {
  return exec('git', args, { cwd })
}

/** One run against a reuse fixture; versions and reuse are explicit so the tests never read the host. */
async function runReuse(graph, mode, repo, overrides = {}) {
  return runGates({
    graph,
    mode,
    cwd: repo.cwd,
    base: 'HEAD',
    stdio: 'ignore',
    env: cleanEnv(repo.env),
    reuse: true,
    versions: REUSE_VERSIONS,
    ...overrides,
  })
}

/** One fixture gate bound to the fixture channel script. */
function channelGate(repo, id, spec = {}) {
  return gate(id, {
    args: [join(repo.cwd, 'scripts/run.mjs')],
    env: { ...repo.env, FIXTURE_NAME: id },
    ...spec,
  })
}

/** The names appended to the fixture channel log. */
async function channelRuns(repo) {
  const text = await readFile(repo.log, 'utf8')
  return text.split('\n').filter(Boolean)
}

/** The per-name run counts of the fixture channel log. */
async function channelCounts(repo) {
  const counts = {}
  for (const name of await channelRuns(repo)) counts[name] = (counts[name] ?? 0) + 1
  return counts
}

test('record reuses a passing channel at the same HEAD without rerunning it', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
      channelGate(repo, 'test-unit', {
        needs: ['check-typescript'],
        inputs: ['inputs/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'test-unit', FIXTURE_LANE: 'test-unit' },
        testGate: true,
        releaseLane: 'unit',
      }),
    ], { record: ['check-typescript', 'test-unit'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    assert.deepEqual(states(first.ledger), { 'check-typescript': 'passed', 'test-unit': 'passed' })
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 1, 'test-unit': 1 })

    const second = await runReuse(graph, 'record', repo)
    assert.equal(second.exitCode, 0)
    assert.deepEqual(states(second.ledger), { 'check-typescript': 'reused', 'test-unit': 'reused' })
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 1, 'test-unit': 1 }, 'a reused channel ran again')
    assert.deepEqual(second.ledger.summary.reused, ['check-typescript', 'test-unit'])
    assert.deepEqual(second.ledger.summary.passed, [])
    for (const entry of second.ledger.gates) {
      assert.equal(entry.durationMs, 0)
      assert.deepEqual(entry.reusedFrom, { runId: first.ledger.runId, headSha: first.ledger.identity.headSha, gateId: entry.id })
      assert.ok(entry.reuseKey !== null, `${entry.id} recorded no reuse key`)
    }
    const lane = JSON.parse(await readFile(join(repo.cwd, '.dsh-cowork', 'lanes', second.ledger.runId, 'test-unit.json'), 'utf8'))
    assert.equal(lane.runId, second.ledger.runId)
    assert.equal(lane.identity.headSha, second.ledger.identity.headSha)
    assert.deepEqual(lane.reusedFrom, { runId: first.ledger.runId, headSha: first.ledger.identity.headSha, gateId: 'test-unit' })
    assert.match(lane.reuse.key, /^[0-9a-f]{64}$/u)
    assert.equal(lane.reuse.files, 1)
    assert.equal(lane.results.marker, 'test-unit')
  } finally {
    await repo.cleanup()
  }
})

test('a missing unit sidecar forces execution before the ledger can claim reuse', async () => {
  const repo = await reuseRepo()
  try {
    const unit = channelGate(repo, 'test-unit', {
      inputs: ['inputs/**'], reuse: 'inputs', releaseLane: 'unit',
      env: { ...repo.env, FIXTURE_NAME: 'test-unit', FIXTURE_LANE: 'test-unit' },
    })
    const graph = graphOf([unit], { record: ['test-unit'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    const { runId, attemptId } = first.ledger.gates[0].coverageRef
    await rm(join(repo.cwd, '.dsh-cowork/gates', runId, 'coverage/test-unit', attemptId, 'unit.json'))
    const missing = await runReuse(graph, 'record', repo)
    assert.equal(missing.ledger.gates[0].state, 'passed')
    assert.equal(missing.ledger.gates[0].reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { 'test-unit': 2 })
  } finally {
    await repo.cleanup()
  }
})

test('same-length untracked input changes invalidate a measurement', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const file = join(repo.cwd, 'tests', 'probe.test.mjs')
  await writeFile(file, 'callA()')
  const before = measureInputs(repo.cwd)
  assert.deepEqual(verifyInputs(repo.cwd, before), before.identity)
  await writeFile(file, 'callB()')
  const after = measureInputs(repo.cwd)
  assert.equal(before.identity.headSha, after.identity.headSha)
  assert.equal(before.identity.diffSha256, after.identity.diffSha256)
  assert.deepEqual(before.identity.porcelain, after.identity.porcelain)
  assert.notEqual(before.identity.inputs, after.identity.inputs)
  assert.throws(() => verifyInputs(repo.cwd, before), /inputs changed/)
  await writeFile(file, 'callA()')
  assert.throws(() => verifyInputs(repo.cwd, before), /inputs changed/)
})

test('a transient test file and ignored source edits invalidate a measurement', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const { cwd } = repo
  const temp = join(cwd, 'tests/transient.test.mjs')
  const before = measureInputs(cwd)
  await writeFile(temp, 'probe()')
  await rm(temp)
  assert.throws(() => verifyInputs(cwd, before), /inputs changed/)
  await mkdir(join(cwd, 'src'))
  await writeFile(join(cwd, '.gitignore'), 'src/a.ts\n')
  const file = join(cwd, 'src/a.ts')
  await writeFile(file, 'const a = 1')
  const source = measureInputs(cwd)
  await writeFile(file, 'const a = 2')
  assert.notEqual(measureInputs(cwd).identity.inputs, source.identity.inputs)
})

test('a unit index binds the successful ledger even with an alternate ledger directory', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const unit = channelGate(repo, UNIT, {
    env: { ...repo.env, FIXTURE_NAME: UNIT, FIXTURE_LANE: UNIT },
  })
  const graph = graphOf([unit], { unit: [UNIT] })
  const result = await runReuse(graph, 'unit', repo, { ledgerDir: join(repo.cwd, '.dsh-cowork', 'alternate') })
  assert.equal(result.exitCode, 0)
  const ref = result.ledger.gates[0].coverageRef
  assert.deepEqual(coverageSources(repo.cwd, {})[UNIT], ref)
  assert.throws(() => claimRun(repo.cwd, result.ledger.runId), /already exists/)
  const input = { cwd: repo.cwd, mode: 'run', records: new Map(), env: {}, coverageIndex: { version: 1 } }
  assert.deepEqual(gateSources(input, 'check-code-health'), { [UNIT]: null })
  input.records.set(UNIT, { state: 'failed' })
  input.records.set(BROWSER, { state: 'passed', coverageRef: null })
  assert.deepEqual(gateSources(input, LAYER), { [UNIT]: null, [BROWSER]: null })
})

test('an index becomes unusable if the committed ledger changes after publication', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const unit = channelGate(repo, UNIT, { env: { ...repo.env, FIXTURE_NAME: UNIT, FIXTURE_LANE: UNIT } })
  const graph = graphOf([unit], { unit: [UNIT] })
  const { ledger, ledgerPath } = await runReuse(graph, 'unit', repo)
  assert.deepEqual(coverageSources(repo.cwd, {})[UNIT], ledger.gates[0].coverageRef)
  const index = join(repo.cwd, '.dsh-cowork/gates/coverage-index/current.json')
  const original = await readFile(index)
  await writeFile(ledgerPath, JSON.stringify({ ...ledger, abortReason: 'failure after index publication' }))
  assert.throws(() => coverageSources(repo.cwd, {}), /ledger changed/)
  await writeFile(index, JSON.stringify({ ...JSON.parse(original), [UNIT]: { ref: { runId: '../other' } } }))
  assert.throws(() => coverageSources(repo.cwd, {}), /wrong coverage index entry/)
  await writeFile(index, original)
  const recovered = await runReuse(graph, 'unit', repo)
  assert.equal(recovered.exitCode, 0)
  assert.deepEqual(coverageSources(repo.cwd, {})[UNIT], recovered.ledger.gates[0].coverageRef)
})

test('health consumes this run only after unit settles, including failure and skip', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const health = gate('check-code-health', {
    after: [UNIT],
    args: ['--input-type=module', '-e', `
      import { claimCoverage } from '${pathToFileURL(resolve(root, 'tools/gates/coverage-bundle.mjs')).href}'
      import { writeFileSync } from 'node:fs'
      const grant = await claimCoverage(process.cwd(), 'check-code-health')
      writeFileSync('coverage/seen', JSON.stringify(grant.sources))
    `],
  })
  const unit = channelGate(repo, UNIT, {
    env: { ...repo.env, FIXTURE_NAME: UNIT, FIXTURE_LANE: UNIT },
  })
  const graph = graphOf([unit, health], { pr: [unit.id, health.id], unit: [unit.id], quick: [health.id] })
  const seen = async () => JSON.parse(await readFile(join(repo.cwd, 'coverage/seen'), 'utf8'))[UNIT]
  const standalone = await runReuse(graph, 'unit', repo)
  assert.equal(standalone.exitCode, 0)
  await runReuse(graph, 'quick', repo)
  assert.deepEqual(await seen(), standalone.ledger.gates[0].coverageRef)
  const both = await runReuse(graph, 'pr', repo)
  assert.equal(both.exitCode, 0)
  assert.deepEqual(await seen(), both.ledger.gates[0].coverageRef)
  assert.ok(Date.parse(both.ledger.gates[0].finishedAt) <= Date.parse(both.ledger.gates[1].startedAt))
  const skipped = await runReuse(graph, 'pr', repo, { skip: [UNIT] })
  assert.equal(skipped.ledger.gates[1].state, 'passed')
  assert.equal(await seen(), null)
  const failed = await runReuse(graph, 'pr', repo, { failFast: false, env: cleanEnv({ ...repo.env, FIXTURE_EXIT: '1' }) })
  assert.equal(failed.ledger.gates[0].state, 'failed')
  assert.equal(failed.ledger.gates[1].state, 'passed')
  assert.equal(await seen(), null)
  assert.deepEqual(await channelCounts(repo), { [UNIT]: 3 })
})

test('gaps keeps a failed or skipped unit unavailable and preserves the scheduler verdict', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const unit = channelGate(repo, UNIT, {
    env: { ...repo.env, FIXTURE_NAME: UNIT, FIXTURE_LANE: UNIT },
  })
  const gaps = gate('coverage-gaps', {
    allowFailure: true, after: [UNIT],
    args: ['--input-type=module', '-e', `
      import { claimCoverage } from '${pathToFileURL(resolve(root, 'tools/gates/coverage-bundle.mjs')).href}'
      import { appendFileSync } from 'node:fs'
      const grant = await claimCoverage(process.cwd(), 'coverage-gaps')
      appendFileSync('coverage/grants', JSON.stringify(grant) + '\\n')
      process.exitCode = 1
    `],
  })
  const graph = graphOf([unit, gaps], { pr: [UNIT, gaps.id], unit: [UNIT], quick: [gaps.id] })
  const first = await runReuse(graph, 'unit', repo)
  assert.equal(first.exitCode, 0)
  const grants = join(repo.cwd, 'coverage/grants')
  const env = cleanEnv({ ...repo.env, FIXTURE_EXIT: '1' })
  const failed = await runReuse(graph, 'pr', repo, { failFast: false, env })
  assert.equal(failed.ledger.summary.verdict, 'failed')
  assert.deepEqual(states(failed.ledger), { [UNIT]: 'failed', [gaps.id]: 'failed' })
  const stopped = await runReuse(graph, 'pr', repo, { failFast: true, env })
  assert.equal(stopped.ledger.gates[1].state, 'skipped')
  const skipped = await runReuse(graph, 'pr', repo, {
    affected: { paths: [], reach: new Set() }, skip: [UNIT],
  })
  assert.equal(skipped.ledger.summary.verdict, 'incomplete')
  assert.equal(skipped.ledger.gates[1].state, 'failed')
  const observed = await runReuse(graph, 'quick', repo)
  assert.equal(observed.exitCode, 0)
  assert.equal(observed.ledger.gates[0].state, 'failed')
  const claims = (await readFile(grants, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(claims.map(claim => claim.participates), [true, true, false])
  assert.deepEqual(claims.map(claim => claim.sources[UNIT]), [null, null, null])
  for (const result of [failed, stopped, skipped, observed]) assert.equal(result.ledger.abortReason, undefined)
})

test('a zero exit without a coverage claim is a failed gate', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const health = gate('check-code-health')
  const result = await runReuse(graphOf([health], { quick: [health.id] }), 'quick', repo)
  assert.equal(result.exitCode, 1)
  assert.equal(result.ledger.gates[0].state, 'failed')
})

test('a source lost after lane publication reruns the unit gate before reuse is settled', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const unit = channelGate(repo, UNIT, {
    inputs: ['inputs/**'], reuse: 'inputs', releaseLane: 'unit',
    env: { ...repo.env, FIXTURE_NAME: UNIT, FIXTURE_LANE: UNIT },
  })
  const graph = graphOf([unit], { record: [UNIT] })
  const first = await runReuse(graph, 'record', repo)
  const source = readCoverage(repo.cwd, first.ledger.gates[0].coverageRef)
  // Publication resolves the root before linking the lane. On macOS /tmp aliases /private/tmp.
  const target = laneResultPath(fs.realpathSync(repo.cwd), 'next', UNIT)
  const log = []
  const commandsFile = join(dirname(repo.log), 'commands')
  const { renameSync, linkSync } = fs
  let triggered = false
  function interruptAfterPublish(operation) {
    return (from, to) => {
      operation(from, to)
      if (to === target && !triggered) {
        triggered = true
        fs.unlinkSync(join(source.dir, 'unit.lcov'))
      }
    }
  }
  fs.renameSync = interruptAfterPublish(renameSync)
  fs.linkSync = interruptAfterPublish(linkSync)
  syncBuiltinESMExports()
  let result
  try {
    result = await runReuse(graph, 'record', repo, { runId: 'next', commandsFile, log: line => log.push(line) })
  } finally {
    Object.assign(fs, { renameSync, linkSync })
    syncBuiltinESMExports()
  }
  assert.equal(triggered, true)
  assert.equal(result.exitCode, 0, result.ledger.abortReason)
  assert.equal(result.ledger.gates[0].state, 'passed')
  assert.equal(result.ledger.gates[0].reusedFrom, null)
  assert.equal(log.some(line => line.startsWith('REUSE ')), false)
  assert.doesNotMatch(await readFile(commandsFile, 'utf8'), /reusedFrom/u)
  assert.deepEqual(await channelCounts(repo), { [UNIT]: 2 })
})

test('standalone readers ignore uncommitted coverage and reject a proofless index', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const unit = channelGate(repo, UNIT, { env: { ...repo.env, FIXTURE_NAME: UNIT, FIXTURE_LANE: UNIT } })
  const result = await runReuse(graphOf([unit], { record: [UNIT] }), 'record', repo)
  const ref = result.ledger.gates[0].coverageRef
  assert.equal(coverageSources(repo.cwd, { DSH_COVERAGE_SOURCES: JSON.stringify({ [UNIT]: ref }) })[UNIT], null)
  const index = join(repo.cwd, '.dsh-cowork/gates/coverage-index/current.json')
  await mkdir(dirname(index), { recursive: true })
  await writeFile(index, JSON.stringify({ version: 1, [UNIT]: { ref, laneSha256: null, ledgerSha256: null } }))
  assert.throws(() => coverageSources(repo.cwd, {}), /proof|commit|digest/u)
})

test('a reused unit follows the nominated source and ignores a different shared export', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const unit = channelGate(repo, 'test-unit', {
    inputs: ['inputs/**'], reuse: 'inputs', releaseLane: 'unit',
    env: { ...repo.env, FIXTURE_NAME: 'test-unit', FIXTURE_LANE: 'test-unit' },
  })
  const graph = graphOf([unit], { record: ['test-unit'] })
  const first = await runReuse(graph, 'record', repo)
  const source = readCoverage(repo.cwd, first.ledger.gates[0].coverageRef)
  const shared = join(repo.cwd, 'coverage', 'unit.json')
  await writeFile(shared, '{}')
  const second = await runReuse(graph, 'record', repo)
  const restored = readCoverage(repo.cwd, second.ledger.gates[0].coverageRef)
  assert.equal(second.ledger.gates[0].state, 'reused')
  assert.deepEqual(restored.files, source.files)
  assert.equal(await readFile(shared, 'utf8'), '{}')
  assert.deepEqual(await channelCounts(repo), { 'test-unit': 1 })
  for (const name of ['unit.lcov', 'istanbul/coverage-final.json', 'unit.json']) {
    const invalid = join(source.dir, name)
    await writeFile(invalid, Buffer.alloc(source.files[name].length, 65))
    assert.throws(() => readCoverage(repo.cwd, source.ref), /coverage file mismatch/)
    await writeFile(invalid, source.files[name])
  }
  await writeFile(join(source.dir, 'unit.lcov'), 'corrupt')
  const third = await runReuse(graph, 'record', repo)
  assert.equal(third.ledger.gates[0].state, 'passed')
  assert.equal(third.ledger.gates[0].reusedFrom, null)
  assert.deepEqual(await channelCounts(repo), { 'test-unit': 2 })
})

test('reuse follows an ancestor HEAD when the inputs did not change', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['check-typescript'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--allow-empty', '-m', 'advance'])
    const second = await runReuse(graph, 'record', repo)
    assert.notEqual(second.ledger.identity.headSha, first.ledger.identity.headSha)
    assert.equal(states(second.ledger)['check-typescript'], 'reused')
    assert.deepEqual(second.ledger.gates[0].reusedFrom, {
      runId: first.ledger.runId,
      headSha: first.ledger.identity.headSha,
      gateId: 'check-typescript',
    })
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 1 })
  } finally {
    await repo.cleanup()
  }
})

test('a changed input reruns only the affected channel', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
      channelGate(repo, 'check-invariant-delta', { inputs: ['other/**'], reuse: 'inputs', testGate: true }),
    ], { record: ['check-typescript', 'check-invariant-delta'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await writeFile(join(repo.cwd, 'inputs/data.txt'), 'two\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change input'])
    const second = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(second.ledger), { 'check-typescript': 'passed', 'check-invariant-delta': 'reused' })
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 2, 'check-invariant-delta': 1 })
    assert.equal(second.ledger.gates.find((entry) => entry.id === 'check-typescript').reusedFrom, null)
  } finally {
    await repo.cleanup()
  }
})


test('an evidence-only commit keeps a channel reusable', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['tests/**'], reuse: 'inputs' }),
    ], { record: ['check-typescript'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    // `gates record` writes the release evidence last; committing it is the
    // normal step before a re-record, and it must not change the reuse key or
    // count as an input change.
    await mkdir(join(repo.cwd, 'tests/acceptance/evidence'), { recursive: true })
    await writeFile(join(repo.cwd, 'tests/acceptance/evidence/release.json'), '{"recorded":true}\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'record evidence'])
    const second = await runReuse(graph, 'record', repo)
    assert.equal(states(second.ledger)['check-typescript'], 'reused', 'the evidence commit must not expire the channel')
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 1 })

    await writeFile(join(repo.cwd, 'tests/a.test.mjs'), '// changed fixture test\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change a real input'])
    const third = await runReuse(graph, 'record', repo)
    assert.equal(states(third.ledger)['check-typescript'], 'passed', 'a real input change still reruns the channel')
  } finally {
    await repo.cleanup()
  }
})

test('pr records reuse keys only from a clean tree, and record reuses them', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { pr: ['check-typescript'], record: ['check-typescript'] })
    const prRun = () => runGates({ graph, mode: 'pr', cwd: repo.cwd, stdio: 'ignore', env: cleanEnv(repo.env), versions: REUSE_VERSIONS })
    await writeFile(join(repo.cwd, 'dirty.txt'), 'not committed\n')
    const dirty = await prRun()
    assert.equal(dirty.exitCode, 0)
    assert.equal(dirty.ledger.gates[0].reuseKey, null, 'a dirty tree records nothing a later run could claim')
    await rm(join(repo.cwd, 'dirty.txt'), { force: true })
    const clean = await prRun()
    assert.equal(clean.exitCode, 0)
    assert.match(clean.ledger.gates[0].reuseKey, /^[0-9a-f]{64}$/u, 'a clean pr run must record the key')
    assert.equal(clean.ledger.gates[0].reusedFrom, null, 'pr does not reuse, it only records')
    const record = await runReuse(graph, 'record', repo)
    assert.equal(states(record.ledger)['check-typescript'], 'reused')
    assert.equal(record.ledger.gates[0].reusedFrom.runId, clean.ledger.runId)
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 2 })
  } finally {
    await repo.cleanup()
  }
})

test('a failed or skipped result is never reused', async () => {
  const repo = await reuseRepo()
  try {
    const failing = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs', env: { ...repo.env, FIXTURE_NAME: 'check-typescript', FIXTURE_EXIT: '1' } }),
    ], { record: ['check-typescript'] })
    assert.equal((await runReuse(failing, 'record', repo)).exitCode, 1)
    const failedAgain = await runReuse(failing, 'record', repo)
    assert.equal(failedAgain.exitCode, 1)
    assert.equal(states(failedAgain.ledger)['check-typescript'], 'failed')
    assert.equal(failedAgain.ledger.gates[0].reusedFrom, null)

    const skipped = graphOf([
      channelGate(repo, 'boom', { env: { ...repo.env, FIXTURE_NAME: 'boom', FIXTURE_EXIT: '1' } }),
      channelGate(repo, 'downstream', { needs: ['boom'], inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['boom', 'downstream'] })
    const skippedRun = await runReuse(skipped, 'record', repo, { failFast: false })
    assert.equal(states(skippedRun.ledger).downstream, 'skipped')
    assert.equal(skippedRun.ledger.gates.find((entry) => entry.id === 'downstream').reusedFrom, null)
    const skippedAgain = await runReuse(skipped, 'record', repo, { failFast: false })
    assert.equal(states(skippedAgain.ledger).downstream, 'skipped')
    assert.equal(skippedAgain.ledger.gates.find((entry) => entry.id === 'downstream').reusedFrom, null)
  } finally {
    await repo.cleanup()
  }
})


test('negative reruns after any test-file change, not only one inside its inputs', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'test-negative-controls', {
        inputs: ['inputs/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'test-negative-controls', FIXTURE_LANE: 'test-negative-controls' },
        testGate: true,
      }),
      channelGate(repo, 'test-reproductions', {
        inputs: ['other/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'test-reproductions', FIXTURE_LANE: 'test-reproductions' },
        testGate: true,
      }),
    ], { record: ['test-negative-controls', 'test-reproductions'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await writeFile(join(repo.cwd, 'tests/a.test.mjs'), '// changed fixture test\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change another test file'])
    const second = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(second.ledger), { 'test-negative-controls': 'passed', 'test-reproductions': 'reused' }, 'the negative lane must not reuse after a test file changed')
    assert.deepEqual(await channelCounts(repo), { 'test-negative-controls': 2, 'test-reproductions': 1 })
  } finally {
    await repo.cleanup()
  }
})

test('a dirty worktree disables reuse', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['check-typescript'] })
    assert.equal((await runReuse(graph, 'record', repo)).exitCode, 0)
    await writeFile(join(repo.cwd, 'dirty.txt'), 'not committed\n')
    const second = await runReuse(graph, 'record', repo)
    assert.equal(states(second.ledger)['check-typescript'], 'passed')
    assert.equal(second.ledger.gates[0].reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 2 })
  } finally {
    await repo.cleanup()
  }
})

test('a prior HEAD that is not an ancestor is never reused', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['check-typescript'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--amend', '-m', 'rewritten base'])
    const second = await runReuse(graph, 'record', repo)
    assert.equal(states(second.ledger)['check-typescript'], 'passed')
    assert.equal(second.ledger.gates[0].reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 2 })
  } finally {
    await repo.cleanup()
  }
})

test('a handshaken live gate has a finite production deadline and fails on timeout', { timeout: 20_000 }, async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const live = GATES.find(item => item.id === 'test-e2e-live')
  assert.ok(Number.isSafeInteger(live.timeoutMs) && live.timeoutMs > 0)
  const protocol = pathToFileURL(resolve(root, 'scripts/lib/live-runner.mjs')).href
  await writeFile(join(repo.cwd, 'package.json'), JSON.stringify({ scripts: { 'test:e2e:live': 'node lane.mjs' } }))
  await writeFile(join(repo.cwd, 'lane.mjs'), `
    import { connectLiveRunner } from '${protocol}'
    import { writeFileSync } from 'node:fs'
    const control = new AbortController()
    await connectLiveRunner(control.signal, () => control.abort())
    writeFileSync(process.env.FIXTURE_LOG, String(process.pid))
    setInterval(() => {}, 1000)
  `)
  const timeoutMs = 2_000
  const graph = graphOf([{ ...live, needs: [], requiresBuild: false, releaseLane: null, timeoutMs }], { record: [live.id] })
  const result = await runReuse(graph, 'record', repo, { reuse: false, timeoutKillGraceMs: 250 })
  const pid = Number(await readFile(repo.log, 'utf8'))
  assert.ok(pid > 1, 'live handshake must complete before the timeout')
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  assert.equal(result.exitCode, 1)
  const [row] = result.ledger.gates
  assert.equal(row.state, 'failed')
  assert.equal(row.attempts, 1)
  assert.match(row.skipReason, /timeout after 2000ms/u)
  assert.equal(existsSync(lockPath), false)
})

test('the production live entry refuses a zero exit without a handshake', async (t) => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  await writeFile(join(repo.cwd, 'package.json'), JSON.stringify({ scripts: { 'test:e2e:live': 'node -e ""' } }))
  const live = gate('test-e2e-live', { command: 'npm', args: ['run', 'test:e2e:live'] })
  const result = await runReuse(graphOf([live], { record: [live.id] }), 'record', repo)
  assert.equal(states(result.ledger)[live.id], 'failed')
})

test('the production live entry requires confirmation and reuses only a completed run', async (t) => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const protocol = pathToFileURL(resolve(root, 'scripts/lib/live-runner.mjs')).href
  await writeFile(join(repo.cwd, 'package.json'), JSON.stringify({ scripts: { 'test:e2e:live': 'node lane.mjs' } }))
  await writeFile(join(repo.cwd, 'lane.mjs'), `
    import { connectLiveRunner } from '${protocol}'
    import { appendFileSync } from 'node:fs'
    import { writeLaneResult } from '${pathToFileURL(resolve(root, 'scripts/lib/lane-result.mjs')).href}'
    const control = new AbortController()
    const peer = await connectLiveRunner(control.signal, () => control.abort())
    appendFileSync(process.env.FIXTURE_LOG, 'started\\n')
    writeLaneResult({
      gateId: 'test-e2e-live',
      command: { command: 'node lane.mjs', exitCode: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
      results: { marker: 'simulation' },
    })
    if (process.env.SKIP_CONFIRM === '1') process.exit(0)
    await peer.finish()
  `)
  await gitIn(repo.cwd, ['add', 'package.json', 'lane.mjs'])
  await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'fixture'])
  const live = gate('test-e2e-live', {
    command: 'npm', args: ['run', 'test:e2e:live'], inputs: ['lane.mjs'], reuse: 'inputs',
    resource: 'live', testGate: true,
  })
  const graph = graphOf([live], { record: [live.id] })
  const versions = { ...REUSE_VERSIONS, modelVersion: 'fixture/v1' }
  const first = await runReuse(graph, 'record', repo, { env: cleanEnv({ ...repo.env, SKIP_CONFIRM: '1' }), versions })
  assert.equal(states(first.ledger)[live.id], 'failed')
  const second = await runReuse(graph, 'record', repo, { versions })
  assert.equal(states(second.ledger)[live.id], 'passed')
  const third = await runReuse(graph, 'record', repo, { versions })
  assert.equal(states(third.ledger)[live.id], 'reused')
  assert.deepEqual(await channelRuns(repo), ['started', 'started'])
})

test('live reuses only while the model version is unchanged', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'test-e2e-live', {
        inputs: ['inputs/**'],
        reuse: 'inputs',
        resource: 'live',
        env: { ...repo.env, FIXTURE_NAME: 'test-e2e-live', FIXTURE_LANE: 'test-e2e-live' },
        testGate: true,
      }),
    ], { record: ['test-e2e-live'] })
    const first = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: 'deepseek-official/m1@high' } })
    assert.equal(first.exitCode, 0)
    const changedModel = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: 'deepseek-official/m2@high' } })
    assert.equal(states(changedModel.ledger)['test-e2e-live'], 'passed')
    assert.equal(changedModel.ledger.gates[0].reusedFrom, null)
    const missingModel = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: null } })
    assert.equal(states(missingModel.ledger)['test-e2e-live'], 'passed')
    assert.equal(missingModel.ledger.gates[0].reusedFrom, null)
    const sameModel = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: 'deepseek-official/m1@high' } })
    assert.equal(states(sameModel.ledger)['test-e2e-live'], 'reused')
    assert.deepEqual(await channelCounts(repo), { 'test-e2e-live': 3 })
  } finally {
    await repo.cleanup()
  }
})

test('the build artifact hash is recorded and gates dependents reuse it', async () => {
  const repo = await reuseRepo()
  try {
    const { fixtureInputs } = await import('./build-fixture.mjs')
    fixtureInputs(repo.cwd)
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'build inputs'])
    const graph = graphOf([
      channelGate(repo, 'build', {
        inputs: ['inputs/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'build', FIXTURE_WRITE_LIB: '1' },
      }),
      channelGate(repo, 'test-browser', {
        needs: ['build'],
        inputs: ['inputs/**'],
        reuse: 'inputs',
        requiresBuild: true,
        resource: 'host',
        env: { ...repo.env, FIXTURE_NAME: 'test-browser', FIXTURE_LANE: 'test-browser' },
        testGate: true,
      }),
    ], { record: ['build', 'test-browser'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0, first.ledger.gates.map(row => row.skipReason).join(' '))
    const buildRecord = first.ledger.gates.find((entry) => entry.id === 'build')
    assert.match(buildRecord.artifactSha256, /^[0-9a-f]{64}$/u)
    const artifact = buildRecord.artifactSha256
    assert.equal(first.ledger.gates.find((entry) => entry.id === 'test-browser').artifactSha256, artifact)
    assert.equal(buildRecord.reuseKey !== null, true)

    // Same artifact on disk: the build and its dependent may both reuse.
    const second = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(second.ledger), { build: 'reused', 'test-browser': 'reused' })
    assert.deepEqual(await channelCounts(repo), { build: 1, 'test-browser': 1 })

    // A missing artifact is never treated as unchanged: the build must rerun.
    await rm(join(repo.cwd, 'lib'), { recursive: true, force: true })
    const third = await runReuse(graph, 'record', repo)
    assert.equal(states(third.ledger).build, 'passed')
    assert.equal(third.ledger.gates.find((entry) => entry.id === 'build').reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { build: 2, 'test-browser': 1 })

    const sidecar = JSON.parse(await readFile(join(repo.cwd, 'coverage/client.json'), 'utf8'))
    const lane = JSON.parse(await readFile(join(repo.cwd, '.dsh-cowork/lanes', third.ledger.runId, 'test-browser.json')))
    assert.equal(lane.identity.originalGeneration, sidecar.artifact.build.generation)
    assert.notEqual(lane.identity.originalGeneration, lane.identity.generation)
    sidecar.artifact.mapSha256 = '0'.repeat(64)
    await writeFile(join(repo.cwd, 'coverage/client.json'), JSON.stringify(sidecar))
    const shared = await runReuse(graph, 'record', repo)
    assert.equal(states(shared.ledger)['test-browser'], 'reused')
    const { runId, attemptId } = first.ledger.gates.find(row => row.id === 'test-browser').coverageRef
    await writeFile(join(repo.cwd, '.dsh-cowork/gates', runId, 'coverage/test-browser', attemptId, 'client.json'), JSON.stringify(sidecar))
    const damaged = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(damaged.ledger), { build: 'reused', 'test-browser': 'passed' })

    // A changed build input changes the artifact, so the dependent reruns.
    await writeFile(join(repo.cwd, 'inputs/data.txt'), 'three\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change build input'])
    const fourth = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(fourth.ledger), { build: 'passed', 'test-browser': 'passed' })
    assert.notEqual(fourth.ledger.gates.find((entry) => entry.id === 'build').artifactSha256, artifact)
  } finally {
    await repo.cleanup()
  }
})

test('an old ledger entry under a previous gate id reruns instead of erroring', async () => {
  const repo = await reuseRepo()
  try {
    const legacy = graphOf([
      channelGate(repo, 'legacy-gate', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['legacy-gate'] })
    const first = await runReuse(legacy, 'record', repo)
    assert.equal(first.exitCode, 0)
    assert.equal(states(first.ledger)['legacy-gate'], 'passed')

    const renamed = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['check-typescript'] })
    const second = await runReuse(renamed, 'record', repo)
    assert.equal(second.exitCode, 0)
    assert.equal(states(second.ledger)['check-typescript'], 'passed')
    assert.equal(second.ledger.gates[0].reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { 'legacy-gate': 1, 'check-typescript': 1 })
  } finally {
    await repo.cleanup()
  }
})

test('reuse can be disabled for a baseline run and records no key', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'check-typescript', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['check-typescript'] })
    assert.equal((await runReuse(graph, 'record', repo, { reuse: false })).exitCode, 0)
    const second = await runReuse(graph, 'record', repo, { reuse: false })
    assert.equal(states(second.ledger)['check-typescript'], 'passed')
    assert.equal(second.ledger.gates[0].reusedFrom, null)
    assert.equal(second.ledger.gates[0].reuseKey, null)
    assert.deepEqual(await channelCounts(repo), { 'check-typescript': 2 })
  } finally {
    await repo.cleanup()
  }
})

test('startGate samples queue time before the reuse key is hashed', () => {
  const scheduler = readFileSync(resolve(root, 'tools/gates/run-loop.mjs'), 'utf8')
  const process = readFileSync(resolve(root, 'tools/gates/process.mjs'), 'utf8')
  const startReady = scheduler.slice(scheduler.indexOf('function startReadyGate'), scheduler.indexOf('function startReadyGates'))
  const startGate = process.slice(process.indexOf('export function startGate'), process.indexOf('/** Whether a timeout'))
  const startedAt = startGate.indexOf('const startedAtMs = Date.now()')
  const queueAt = startGate.indexOf('record.queueMs =')
  const beforeSpawn = startGate.indexOf('beforeSpawn()')
  const spawn = startGate.indexOf('const child = spawn(')
  assert.ok(startedAt >= 0 && startedAt < queueAt, 'startedAtMs must be sampled before queueMs')
  assert.ok(queueAt < beforeSpawn && beforeSpawn < spawn, 'queueMs must be sampled before beforeSpawn and spawn')
  assert.ok(startReady.indexOf('reuseKeyFor(') > startReady.indexOf('startGate('), 'reuseKeyFor must run in the before-spawn callback')
})

test('an expired reuse attempt cannot start a fresh child on a later scheduling pass', async (t) => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const build = channelGate(repo, 'build', { timeoutMs: 60_000, reuse: 'inputs' })
  const deadline = performance.now() - 1
  const ctx = {
    cwd: repo.cwd, env: cleanEnv(repo.env), mode: 'record', base: 'HEAD', runId: 'expired',
    reuseEnabled: true, reuseContext: { artifactDependent: new Set(['build']) },
    reuseDeadlines: new Map([['build', deadline]]), readyAt: new Map(), records: new Map([['build', { attempts: 0 }]]),
    lock: { held: false }, buildAbort: new AbortController(), ledgerDir: join(repo.cwd, '.dsh-cowork/gates'),
  }
  assert.equal(await tryReuseGate(ctx, build), false)
  assert.equal(ctx.reuseDeadlines.get('build'), deadline)
  assert.throws(() => startGate(ctx, build), /deadline/)
  assert.deepEqual(await channelRuns(repo), [])
})

test('a live startup deadline elapsed during synchronous preparation prevents spawn', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const live = gate('test-e2e-live', { command: 'npm', args: ['run', 'test:e2e:live'] })
  const ctx = {
    cwd: repo.cwd, env: cleanEnv(repo.env), mode: 'record', base: 'HEAD', runId: 'expired',
    reuseDeadlines: new Map(), readyAt: new Map(), records: new Map([[live.id, { attempts: 0 }]]),
    lock: { held: false }, buildAbort: new AbortController(), ledgerDir: join(repo.cwd, '.dsh-cowork/gates'),
    running: new Map(), pending: [live], terminations: new Set(),
  }
  const endpoint = await prepareLiveEndpoint(ctx.buildAbort.signal)
  const path = endpoint.environment.DSH_LIVE_RUNNER_SOCKET
  const expire = () => t.mock.method(performance, 'now', () => Number.MAX_SAFE_INTEGER)
  try {
    assert.throws(() => startGate(ctx, live, expire, endpoint), /deadline/)
    assert.equal(ctx.running.size, 0)
  } finally {
    t.mock.restoreAll()
    await endpoint.close()
    const entry = ctx.running.get(live.id)
    if (entry) {
      entry.child.kill('SIGKILL')
    }
  }
  assert.equal(existsSync(path), false)
})

test('live publication cancels both during lock contention and just before rename', async t => {
  const repo = await reuseRepo()
  t.after(() => repo.cleanup())
  const input = {
    cwd: repo.cwd, runId: 'publication', gateId: 'test-e2e-live', results: { marker: 'fixture' },
    command: { command: 'node lane.mjs', exitCode: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
  }
  const path = laneResultPath(repo.cwd, input.runId, input.gateId)
  const controller = new AbortController()
  await withBuildLock(repo.cwd, async () => {
    const publishing = publishLaneResult(input, {}, controller.signal)
    controller.abort()
    await assert.rejects(publishing, /cancelled|aborted/)
  })
  assert.equal(existsSync(path), false)
  const { writeLaneResult } = await import('../../scripts/lib/lane-result.mjs')
  const guard = {
    throwIfAborted() {
      if (readdirSync(dirname(path)).some(file => file.includes('.tmp-'))) throw new Error('cancel before rename')
    },
  }
  assert.throws(() => writeLaneResult({ ...input, signal: guard }), /cancel before rename/)
  assert.deepEqual(readdirSync(dirname(path)), [])
})
