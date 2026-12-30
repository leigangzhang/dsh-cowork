import { fixtureInputs } from './build-fixture.mjs'
import { laneIdentity } from '../../scripts/lib/lane-result.mjs'
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { validateGraph } from '../../tools/gates/graph-validation.mjs'
import { GATES } from '../../tools/gates/graph.mjs'
import { defaultMaxGates, runGates } from '../../tools/gates/scheduler.mjs'
import { assertSchedulingProgress } from '../../tools/gates/run-loop.mjs'
import { affectedFromChange, affectedFromPaths, selectGates } from '../../tools/gates/selection.mjs'
import { createRunId, readLedgers } from '../../tools/gates/ledger.mjs'
import { formatJobSummary } from '../../tools/gates/summary.mjs'
import { graphSelfTestCases, graphSelfTestFailures, syntheticGateGraph } from '../../tools/gates/self-test.mjs'
import { writeLaneResult } from '../../scripts/lib/lane-result.mjs'
import { withoutLaneEnvironment } from '../../scripts/lib/lane-environment.mjs'

/**
 * Scheduler behavior of `tools/gates/scheduler.mjs`.
 *
 * Every gate here is a small Node fixture: the tests prove ordering,
 * dependency propagation, the resource and `--max` caps, `exclusive` isolation,
 * fail-fast process-group termination (including a grandchild), retries, the
 * machine lock, ledger contents, and `--affected` selection without running any
 * real repository check.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const exec = promisify(execFile)
const node = process.execPath
let repo
let fixtures
let lockPath

before(async () => {
  repo = await mkdtemp(join(tmpdir(), 'gates-runner-repo-'))
  fixtures = await mkdtemp(join(tmpdir(), 'gates-runner-fixtures-'))
  lockPath = join(await mkdtemp(join(tmpdir(), 'gates-runner-lock-')), 'heavy.lock')
  await writeFile(join(repo, 'README.md'), '# fixture repository\n')
  await git(['init', '-q', '-b', 'main'])
  await git(['add', 'README.md'])
  await git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'])
})

after(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(fixtures, { recursive: true, force: true })
  await rm(dirname(lockPath), { recursive: true, force: true })
})

async function git(args) {
  return exec('git', args, { cwd: repo })
}

/** An environment that never inherits a held machine lock from the test runner. */
function cleanEnv(extra = {}) {
  const env = withoutLaneEnvironment(process.env, { DSH_HEAVY_LOCK: lockPath, ...extra })
  if (!Object.hasOwn(extra, 'GITHUB_STEP_SUMMARY')) delete env.GITHUB_STEP_SUMMARY
  if (!Object.hasOwn(extra, 'GITHUB_ACTIONS')) delete env.GITHUB_ACTIONS
  return env
}

/** Write one fixture script and return its path. */
async function fixture(name, source) {
  const path = join(fixtures, name)
  await writeFile(path, source)
  return path
}

const TIMED = `
import { appendFileSync } from 'node:fs'
const [id, ms] = process.argv.slice(2)
appendFileSync(process.env.FIXTURE_LOG, \`start \${id} \${Date.now()}\\n\`)
setTimeout(() => {
  appendFileSync(process.env.FIXTURE_LOG, \`end \${id} \${Date.now()}\\n\`)
  process.exit(0)
}, Number(ms))
`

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

/** Run one synthetic mode against the fixture repository. */
async function run(graph, mode, overrides = {}) {
  return runGates({
    graph,
    mode,
    cwd: repo,
    base: 'HEAD',
    stdio: 'ignore',
    env: cleanEnv(),
    processTreeOptions: { pollMs: 50, enumerate: async () => [], enumerateSync: () => [] },
    ...overrides,
  })
}

/** The status of every gate, keyed by id. */
function states(ledger) {
  return Object.fromEntries(ledger.gates.map((entry) => [entry.id, entry.state]))
}

/** Read the fixture timing log. */
async function timingLog(path) {
  try {
    const text = await readFile(path, 'utf8')
    return text.trim().split('\n').filter(Boolean).map((line) => {
      const [kind, id, at] = line.split(' ')
      return { kind, id, at: Number(at) }
    })
  } catch {
    return []
  }
}

/** Start and end timestamps per gate id. */
function intervals(events) {
  const spans = new Map()
  for (const event of events) {
    const span = spans.get(event.id) ?? {}
    if (event.kind === 'start') span.start = event.at
    else span.end = event.at
    spans.set(event.id, span)
  }
  return spans
}

function overlaps(left, right) {
  return left.start < right.end && right.start < left.end
}

test('runs gates in declaration order and writes the documented ledger', async () => {
  const timed = await fixture('timed-ledger.mjs', TIMED)
  const log = join(await mkdtemp(join(tmpdir(), 'gates-ledger-')), 'timing.log')
  const graph = graphOf([
    gate('first', { args: [timed, 'first', '10'], env: { FIXTURE_LOG: log } }),
    gate('second', { args: [timed, 'second', '120'], env: { FIXTURE_LOG: log } }),
    gate('third', { args: [timed, 'third', '120'], needs: ['second'], env: { FIXTURE_LOG: log } }),
  ], { quick: ['first', 'second', 'third'] })
  const result = await run(graph, 'quick')
  assert.equal(result.exitCode, 0)
  assert.equal(result.ledger.summary.verdict, 'passed')
  assert.deepEqual(result.ledger.gates.map((entry) => entry.id), ['first', 'second', 'third'])
  for (const entry of result.ledger.gates) {
    assert.equal(entry.state, 'passed')
    assert.equal(entry.exitCode, 0)
    assert.equal(typeof entry.startedAt, 'string')
    assert.equal(typeof entry.finishedAt, 'string')
    assert.equal(typeof entry.durationMs, 'number')
    assert.equal(typeof entry.queueMs, 'number')
    assert.equal(entry.skipReason, null)
    assert.equal(entry.reusedFrom, null)
  }
  const onDisk = JSON.parse(await readFile(result.ledgerPath, 'utf8'))
  assert.equal(onDisk.formatVersion, 1)
  assert.equal(onDisk.mode, 'quick')
  assert.equal(onDisk.failFast, false)
  assert.deepEqual(onDisk.argv, [])
  assert.deepEqual(Object.keys(onDisk.identity).sort(), ['baseSha', 'diffSha256', 'headSha', 'porcelain'])
  assert.equal(onDisk.identity.headSha.length, 40)
  assert.equal(onDisk.identity.diffSha256.length, 64)
  assert.deepEqual(onDisk.summary.notSelected, [])
  assert.deepEqual(onDisk.duplicates, [])
  assert.ok(onDisk.summary.totalMs >= 0)
  assert.deepEqual(onDisk.summary.criticalPath, ['second', 'third'])
  assert.ok(result.ledgerPath.includes(join('.dsh-cowork', 'gates')))
})

test('the ledger identity matches npm run dev:gate-artifact for the same base', async () => {
  const ledgerDir = await mkdtemp(join(tmpdir(), 'gates-identity-'))
  const graph = graphOf([gate('identity')], { quick: ['identity'] })
  const result = await run(graph, 'quick', { ledgerDir })
  const artifact = await exec(node, [resolve(root, 'scripts/review/gate-artifact.mjs'), '--base', 'HEAD'], { cwd: repo })
  const parsed = JSON.parse(artifact.stdout)
  assert.equal(result.ledger.identity.headSha, parsed.resolved.headSha)
  assert.equal(result.ledger.identity.baseSha, parsed.resolved.baseSha)
  assert.equal(result.ledger.identity.diffSha256, parsed.diff.sha256)
  assert.deepEqual(result.ledger.identity.porcelain, parsed.porcelain)
})

test('a failed upstream skips its needs descendants and fails the verdict', async () => {
  const graph = graphOf([
    gate('upstream', { args: ['-e', 'process.exit(3)'] }),
    gate('downstream', { needs: ['upstream'] }),
    gate('sibling'),
  ], { quick: ['upstream', 'downstream', 'sibling'] })
  const result = await run(graph, 'quick', { failFast: false })
  assert.equal(result.exitCode, 1)
  assert.equal(result.ledger.summary.verdict, 'failed')
  assert.equal(states(result.ledger).upstream, 'failed')
  assert.equal(states(result.ledger).downstream, 'skipped')
  assert.match(result.ledger.gates.find((entry) => entry.id === 'downstream').skipReason, /needs upstream failed/u)
  assert.equal(states(result.ledger).sibling, 'passed')
  assert.equal(result.ledger.gates.find((entry) => entry.id === 'upstream').exitCode, 3)
})

test('after only orders: a failure upstream does not skip the downstream gate', async () => {
  const log = join(await mkdtemp(join(tmpdir(), 'gates-after-')), 'timing.log')
  const graph = graphOf([
    gate('fails', { args: ['-e', 'process.exit(1)'] }),
    gate('ordered', { command: node, args: [await fixture('timed-after.mjs', TIMED), 'ordered', '10'], after: ['fails'], env: { FIXTURE_LOG: log } }),
  ], { quick: ['fails', 'ordered'] })
  const result = await run(graph, 'quick', { failFast: false, env: cleanEnv({ FIXTURE_LOG: log }) })
  assert.equal(states(result.ledger).ordered, 'passed')
  const spans = intervals(await timingLog(log))
  assert.ok(spans.get('ordered').start > 0)
})

test('allowFailure reports a failed gate without failing the run', async () => {
  const graph = graphOf([
    gate('observational', { args: ['-e', 'process.exit(2)'], allowFailure: true }),
  ], { quick: ['observational'] })
  const result = await run(graph, 'quick')
  assert.equal(result.exitCode, 0)
  assert.equal(result.ledger.summary.verdict, 'passed')
  assert.equal(states(result.ledger).observational, 'failed')
  assert.deepEqual(result.ledger.summary.failed, ['observational'])
})

test('--max caps the concurrently running gates', async () => {
  const log = join(await mkdtemp(join(tmpdir(), 'gates-max-')), 'timing.log')
  const timed = await fixture('timed-max.mjs', TIMED)
  const graph = graphOf([
    gate('m1', { args: [timed, 'm1', '120'], env: { FIXTURE_LOG: log } }),
    gate('m2', { args: [timed, 'm2', '120'], env: { FIXTURE_LOG: log } }),
    gate('m3', { args: [timed, 'm3', '120'], env: { FIXTURE_LOG: log } }),
  ], { quick: ['m1', 'm2', 'm3'] })
  await run(graph, 'quick', { max: 1, env: cleanEnv({ FIXTURE_LOG: log }) })
  const spans = intervals(await timingLog(log))
  assert.ok(!overlaps(spans.get('m1'), spans.get('m2')))
  assert.ok(!overlaps(spans.get('m2'), spans.get('m3')))
  assert.ok(!overlaps(spans.get('m1'), spans.get('m3')))
})

test('a shared resource cap keeps host gates apart without lowering --max', async () => {
  const log = join(await mkdtemp(join(tmpdir(), 'gates-resource-')), 'timing.log')
  const timed = await fixture('timed-resource.mjs', TIMED)
  const graph = graphOf([
    gate('h1', { args: [timed, 'h1', '120'], resource: 'host', env: { FIXTURE_LOG: log } }),
    gate('h2', { args: [timed, 'h2', '120'], resource: 'host', env: { FIXTURE_LOG: log } }),
  ], { quick: ['h1', 'h2'] })
  await run(graph, 'quick', { max: 4, env: cleanEnv({ FIXTURE_LOG: log }) })
  const spans = intervals(await timingLog(log))
  assert.ok(!overlaps(spans.get('h1'), spans.get('h2')))
})

test('an exclusive gate waits for running gates and blocks new starts', async () => {
  const log = join(await mkdtemp(join(tmpdir(), 'gates-exclusive-')), 'timing.log')
  const timed = await fixture('timed-exclusive.mjs', TIMED)
  const graph = graphOf([
    gate('solo', { args: [timed, 'solo', '120'], exclusive: true, env: { FIXTURE_LOG: log } }),
    gate('before', { args: [timed, 'before', '120'], env: { FIXTURE_LOG: log } }),
    gate('after-solo', { args: [timed, 'after-solo', '60'], env: { FIXTURE_LOG: log } }),
  ], { quick: ['solo', 'before', 'after-solo'] })
  await run(graph, 'quick', { max: 4, env: cleanEnv({ FIXTURE_LOG: log }) })
  const spans = intervals(await timingLog(log))
  assert.ok(!overlaps(spans.get('solo'), spans.get('before')))
  assert.ok(!overlaps(spans.get('solo'), spans.get('after-solo')))
})

test('the real test-visual declaration runs exclusive of a parallel gate', async () => {
  const log = join(await mkdtemp(join(tmpdir(), 'gates-visual-')), 'events.log')
  const script = await fixture('visual-exclusive.mjs', `
import { appendFileSync, readFileSync } from 'node:fs'
const [id, peer] = process.argv.slice(2)
appendFileSync(process.env.FIXTURE_LOG, \`start \${id} \${Date.now()}\\n\`)
const deadline = Date.now() + 500
while (Date.now() < deadline && !readFileSync(process.env.FIXTURE_LOG, 'utf8').includes(\`start \${peer} \`)) {
  await new Promise((resolve) => setTimeout(resolve, 5))
}
appendFileSync(process.env.FIXTURE_LOG, \`end \${id} \${Date.now()}\\n\`)
`)
  const visual = GATES.find((candidate) => candidate.id === 'test-visual')
  const baselineDir = join(repo, 'tests/visual/__screenshots__')
  await mkdir(baselineDir, { recursive: true })
  await writeFile(join(baselineDir, 'dummy.png'), '')
  try {
    fixtureInputs(repo)
    const graph = graphOf([
      fixtureBuildGate('build'),
      gate('test-visual', { ...visual, command: node, args: [script, 'test-visual', 'peer'], env: { FIXTURE_LOG: log } }),
      gate('peer', { needs: ['build'], args: [script, 'peer', 'test-visual'], env: { FIXTURE_LOG: log } }),
    ], { quick: ['build', 'test-visual', 'peer'] })
    const result = await run(graph, 'quick', { max: 2, env: cleanEnv({ FIXTURE_LOG: log }) })
    assert.equal(result.exitCode, 0)
    const events = (await timingLog(log)).map(({ kind, id }) => `${kind} ${id}`)
    const starts = { visual: events.indexOf('start test-visual'), peer: events.indexOf('start peer') }
    const ends = { visual: events.indexOf('end test-visual'), peer: events.indexOf('end peer') }
    assert.ok(ends.visual < starts.peer || ends.peer < starts.visual, `exclusive gate overlapped peer: ${events.join(', ')}`)
  } finally {
    await rm(baselineDir, { recursive: true, force: true })
  }
})

test('fail-fast terminates the running gate group, including a grandchild', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-failfast-'))
  const pidFile = join(dir, 'grandchild.pid')
  const slow = `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
writeFileSync(process.env.FIXTURE_PID_FILE, String(child.pid))
setTimeout(() => process.exit(0), 60000)
`
  const graph = graphOf([
    gate('slow', { args: [await fixture('slow-grandchild.mjs', slow)], env: { FIXTURE_PID_FILE: pidFile } }),
    gate('boom', { args: ['-e', 'setTimeout(() => process.exit(1), 300)'] }),
    gate('never', { needs: ['boom'] }),
  ], { quick: ['slow', 'boom', 'never'] })
  const result = await run(graph, 'quick', { max: 3, failFast: true, timeoutKillGraceMs: 100, env: cleanEnv({ FIXTURE_PID_FILE: pidFile }) })
  assert.equal(result.exitCode, 1)
  assert.equal(result.ledger.summary.verdict, 'failed')
  assert.equal(states(result.ledger).boom, 'failed')
  assert.equal(states(result.ledger).slow, 'skipped')
  assert.equal(result.ledger.gates.find((entry) => entry.id === 'slow').skipReason, 'fail-fast')
  assert.equal(states(result.ledger).never, 'skipped')
  assert.equal(result.ledger.gates.find((entry) => entry.id === 'never').skipReason, 'fail-fast')
  const pid = Number(await readFile(pidFile, 'utf8'))
  assert.ok(await waitUntilGone(pid), `grandchild ${String(pid)} survived fail-fast`)
  await rm(dir, { recursive: true, force: true })
})

test('fail-fast escalates to SIGKILL when the process group ignores SIGTERM', async () => {
  const stubborn = `
process.on('SIGTERM', () => {})
setTimeout(() => process.exit(0), 60000)
`
  const graph = graphOf([
    gate('stubborn', { args: [await fixture('stubborn.mjs', stubborn)] }),
    gate('boom', { args: ['-e', 'setTimeout(() => process.exit(1), 80)'] }),
  ], { quick: ['stubborn', 'boom'] })
  const result = await run(graph, 'quick', { max: 2, failFast: true, timeoutKillGraceMs: 120 })
  assert.equal(states(result.ledger).stubborn, 'skipped')
  assert.equal(result.ledger.gates.find((entry) => entry.id === 'stubborn').skipReason, 'fail-fast')
})

test('retries rerun a failing gate that is not a test gate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-retry-'))
  const counter = join(dir, 'attempts.json')
  const flaky = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const path = process.env.FIXTURE_COUNTER
const attempts = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : 0
writeFileSync(path, JSON.stringify(attempts + 1))
process.exit(attempts === 0 ? 1 : 0)
`
  const graph = graphOf([
    gate('flaky', {
      args: [await fixture('flaky.mjs', flaky)],
      retries: 1,
      retryReason: 'one transient remote download failure is retried once',
      env: { FIXTURE_COUNTER: counter },
    }),
  ], { quick: ['flaky'] })
  const result = await run(graph, 'quick', { env: cleanEnv({ FIXTURE_COUNTER: counter }) })
  assert.equal(result.exitCode, 0)
  assert.equal(states(result.ledger).flaky, 'passed')
  assert.equal(result.ledger.gates[0].attempts, 2)
  await rm(dir, { recursive: true, force: true })
})

test('--commands-file writes one name/exit row per completed gate and none for skips', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-commands-'))
  const commandsPath = join(dir, 'heavy-commands.jsonl')
  try {
    const graph = graphOf([
      gate('first'),
      gate('second'),
      gate('observational', { allowFailure: true, args: ['-e', 'process.exit(7)'] }),
      gate('blocked', { args: ['-e', 'process.exit(4)'] }),
      gate('skipped', { needs: ['blocked'] }),
    ], { quick: ['first', 'second', 'observational', 'blocked', 'skipped'] })
    const result = await run(graph, 'quick', { commandsFile: commandsPath, failFast: false })
    assert.equal(result.exitCode, 1)
    const rows = (await readFile(commandsPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(rows, [
      { name: 'first', exitCode: 0, signal: null },
      { name: 'second', exitCode: 0, signal: null },
      { name: 'observational', exitCode: 7, signal: null },
      { name: 'blocked', exitCode: 4, signal: null },
    ])
    assert.equal(rows.some((row) => row.name === 'skipped'), false, 'a skipped gate has no exit code to record')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('--commands-file keeps one row for a retried gate', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-commands-retry-'))
  const counter = join(dir, 'attempts.json')
  const commandsPath = join(dir, 'heavy-commands.jsonl')
  const flaky = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
const path = process.env.FIXTURE_COUNTER
const attempts = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : 0
writeFileSync(path, JSON.stringify(attempts + 1))
process.exit(attempts === 0 ? 1 : 0)
`
  try {
    const graph = graphOf([
      gate('flaky', {
        args: [await fixture('flaky-commands.mjs', flaky)],
        retries: 1,
        retryReason: 'one transient remote download failure is retried once',
        env: { FIXTURE_COUNTER: counter },
      }),
    ], { quick: ['flaky'] })
    const result = await run(graph, 'quick', { commandsFile: commandsPath, env: cleanEnv({ FIXTURE_COUNTER: counter }) })
    assert.equal(result.exitCode, 0)
    assert.equal((await readFile(commandsPath, 'utf8')).trim(), '{"name":"flaky","exitCode":0,"signal":null}')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a command that cannot start is recorded as failed with its reason', async () => {
  const graph = graphOf([
    gate('missing', { command: resolve(fixtures, 'no-such-binary'), args: [] }),
  ], { quick: ['missing'] })
  const result = await run(graph, 'quick')
  assert.equal(result.exitCode, 1)
  assert.equal(states(result.ledger).missing, 'failed')
  assert.match(result.ledger.gates[0].skipReason, /ENOENT/u)
})

test('--skip records a user skip, propagates it, and never reports passed', async () => {
  const graph = graphOf([
    gate('kept'),
    gate('dropped'),
    gate('depends-on-dropped', { needs: ['dropped'] }),
  ], { quick: ['kept', 'dropped', 'depends-on-dropped'] })
  const result = await run(graph, 'quick', { skip: ['dropped'] })
  assert.equal(result.exitCode, 1)
  assert.equal(result.ledger.summary.verdict, 'failed')
  assert.equal(states(result.ledger).dropped, 'skipped')
  assert.equal(result.ledger.gates.find((entry) => entry.id === 'dropped').skipReason, 'user skip')
  assert.match(result.ledger.gates.find((entry) => entry.id === 'depends-on-dropped').skipReason, /needs dropped skipped/u)
  assert.deepEqual(result.ledger.summary.skipped, ['dropped', 'depends-on-dropped'])
})

test('--skip without a dependent gate leaves the verdict incomplete, not passed', async () => {
  const graph = graphOf([gate('kept'), gate('dropped')], { quick: ['kept', 'dropped'] })
  const result = await run(graph, 'quick', { skip: ['dropped'] })
  assert.equal(result.exitCode, 1)
  assert.equal(result.ledger.summary.verdict, 'incomplete')
  assert.deepEqual(result.ledger.summary.passed, ['kept'])
})

test('--affected marks unselected gates not-selected and keeps static gates', async () => {
  const graph = graphOf([
    gate('static'),
    gate('ui-gate', { reach: ['ui'] }),
    gate('live-gate', { reach: ['model'] }),
  ], { quick: ['static', 'ui-gate', 'live-gate'] })
  const result = await run(graph, 'quick', { affected: { reach: new Set(['ui']), paths: ['src/client/x.tsx'] } })
  assert.equal(result.exitCode, 0)
  assert.equal(states(result.ledger)['ui-gate'], 'passed')
  assert.equal(states(result.ledger).static, 'passed')
  assert.equal(states(result.ledger)['live-gate'], 'not-selected')
  assert.deepEqual(result.ledger.summary.notSelected, ['live-gate'])
})

test('two concurrent runs serialize on the heavy lock and record the queue time', async () => {
  const log = join(await mkdtemp(join(tmpdir(), 'gates-lock-')), 'timing.log')
  const timed = await fixture('timed-lock.mjs', TIMED)
  const graphA = graphOf([gate('locked-a', { args: [timed, 'locked-a', '200'], resource: 'host', env: { FIXTURE_LOG: log } })], { quick: ['locked-a'] })
  const graphB = graphOf([gate('locked-b', { args: [timed, 'locked-b', '200'], resource: 'host', env: { FIXTURE_LOG: log } })], { quick: ['locked-b'] })
  const env = cleanEnv({ FIXTURE_LOG: log })
  const [first, second] = await Promise.all([
    run(graphA, 'quick', { env }),
    run(graphB, 'quick', { env }),
  ])
  assert.equal(first.exitCode, 0)
  assert.equal(second.exitCode, 0)
  assert.ok(existsSync(lockPath) === false, 'the lock file outlived both runs')
  const spans = intervals(await timingLog(log))
  assert.ok(!overlaps(spans.get('locked-a'), spans.get('locked-b')), 'the two runs executed in parallel despite the machine lock')
  const queued = [first.ledger.summary.queueMs, second.ledger.summary.queueMs]
  assert.ok(Math.max(...queued) >= 100, `no run recorded waiting for the machine lock: ${queued.join(',')}`)
})

test('an inherited DSH_HEAVY_LOCK_HELD=1 runs directly instead of self-locking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-held-'))
  const heldLock = join(dir, 'held.lock')
  const graph = graphOf([gate('held', { resource: 'host' })], { quick: ['held'] })
  const result = await run(graph, 'quick', { env: cleanEnv({ DSH_HEAVY_LOCK_HELD: '1', DSH_HEAVY_LOCK: heldLock }) })
  assert.equal(result.exitCode, 0)
  assert.equal(result.ledger.summary.queueMs, 0)
  assert.equal(existsSync(heldLock), false, 'the run created a second lock while one was inherited')
  await rm(dir, { recursive: true, force: true })
})

test('an unavailable machine lock fails only the gates that need it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-blocked-'))
  const heldLock = join(dir, 'held.lock')
  await mkdir(dir, { recursive: true })
  await writeFile(heldLock, `${JSON.stringify({ pid: process.pid, token: 'fixture', command: [] })}\n`)
  const graph = graphOf([
    gate('needs-lock', { resource: 'host' }),
    gate('no-lock'),
  ], { quick: ['needs-lock', 'no-lock'] })
  const result = await run(graph, 'quick', {
    lockWaitSeconds: 0,
    env: cleanEnv({ DSH_HEAVY_LOCK: heldLock }),
  })
  assert.equal(result.exitCode, 1)
  assert.equal(states(result.ledger)['needs-lock'], 'failed')
  assert.match(result.ledger.gates.find((entry) => entry.id === 'needs-lock').skipReason, /machine lock unavailable: .*timed out after 0s/u)
  assert.equal(states(result.ledger)['no-lock'], 'passed')
  await rm(dir, { recursive: true, force: true })
})

test('a gate queued behind a resource limit records its queue time', async () => {
  const log = join(await mkdtemp(join(tmpdir(), 'gates-queue-')), 'timing.log')
  const timed = await fixture('timed-queue.mjs', TIMED)
  const graph = graphOf([
    gate('slow', { args: [timed, 'slow', '200'], env: { FIXTURE_LOG: log } }),
    gate('queued', { args: [timed, 'queued', '10'], env: { FIXTURE_LOG: log } }),
  ], { quick: ['slow', 'queued'] })
  const result = await run(graph, 'quick', { max: 1, env: cleanEnv({ FIXTURE_LOG: log }) })
  assert.ok(result.ledger.gates.find((entry) => entry.id === 'queued').queueMs >= 100)
})

test('a repeated pass of the same identity is reported as a duplicate', async () => {
  const ledgerDir = await mkdtemp(join(tmpdir(), 'gates-dup-'))
  const graph = graphOf([gate('repeat')], { quick: ['repeat'] })
  const first = await run(graph, 'quick', { ledgerDir })
  const second = await run(graph, 'quick', { ledgerDir })
  assert.deepEqual(second.ledger.duplicates, [{ id: 'repeat', runId: first.ledger.runId }])
  assert.deepEqual(first.ledger.duplicates, [])
})

test('readLedgers ignores a half-written file and an absent directory', async () => {
  const ledgerDir = await mkdtemp(join(tmpdir(), 'gates-bad-'))
  await writeFile(join(ledgerDir, 'broken.json'), '{not json')
  assert.deepEqual(readLedgers(ledgerDir), [])
  assert.deepEqual(readLedgers(join(ledgerDir, 'absent')), [])
  assert.throws(() => readLedgers(join(ledgerDir, 'broken.json')), /ENOTDIR/u)
  const graph = graphOf([gate('survives')], { quick: ['survives'] })
  const result = await run(graph, 'quick', { ledgerDir })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.ledger.duplicates, [])
})

test('a malformed prior ledger is ignored instead of breaking finalization', async () => {
  const ledgerDir = await mkdtemp(join(tmpdir(), 'gates-malformed-prior-'))
  await writeFile(join(ledgerDir, 'malformed.json'), JSON.stringify({
    formatVersion: 1,
    runId: 'prior-malformed',
    mode: 'quick',
    identity: { headSha: 'a'.repeat(40), baseSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64), porcelain: [] },
    gates: { not: 'an array' },
    summary: {},
  }))
  const graph = graphOf([gate('survives')], { quick: ['survives'] })
  const result = await run(graph, 'quick', { ledgerDir })
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.ledger.duplicates, [])
  assert.deepEqual(readLedgers(ledgerDir).map((ledger) => ledger.runId), [result.ledger.runId])
  await rm(ledgerDir, { recursive: true, force: true })
})

test('a ledger persistence failure reports the reason and every gate state to stderr', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-persist-fail-'))
  const ledgerDir = join(dir, 'not-a-directory')
  await writeFile(ledgerDir, 'file\n')
  const errors = []
  try {
    const graph = graphOf([
      gate('one'),
      gate('two', { args: ['-e', 'process.exit(2)'], allowFailure: true }),
    ], { quick: ['one', 'two'] })
    const result = await run(graph, 'quick', { ledgerDir, failFast: false, errorLog: (line) => errors.push(line) })
    assert.equal(result.exitCode, 2)
    const stderr = errors.join('\n')
    assert.match(stderr, /ENOTDIR|EEXIST|not a directory/u)
    assert.match(stderr, /one.*passed|passed.*one/u)
    assert.match(stderr, /two.*failed|failed.*two/u)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('validateGraph rejects the four synthetic graph counterexamples', () => {
  assert.deepEqual(graphSelfTestFailures(), [])
  assert.doesNotThrow(() => validateGraph(syntheticGateGraph()))
  for (const testCase of graphSelfTestCases()) {
    if (typeof testCase.check === 'function') continue
    const graph = syntheticGateGraph()
    testCase.mutate(graph)
    assert.throws(() => validateGraph(graph), testCase.pattern, testCase.name)
  }
})

test('validateGraph names every declaration problem it finds', () => {
  const broken = {
    gates: [
      null,
      gate('ok'),
      gate('ok'),
      {
        id: '',
        label: '',
        command: '',
        args: 'nope',
        env: { A: 1 },
        needs: ['ghost', 'self'],
        after: 'nope',
        resource: 'gpu',
        exclusive: 'yes',
        reach: ['telepathy'],
        inputs: 'nope',
        requiresBuild: 'no',
        shards: -1,
        allowFailure: 'no',
        testGate: 'no',
        retries: -1,
        retryReason: 7,
        releaseLane: 'unknown-lane',
      },
      gate('self', { needs: ['self'] }),
      gate('retries-without-reason', { retries: 1 }),
      gate('bad-prepare', { prepare: 'nope' }),
    ],
    modes: { quick: ['missing-gate'], slow: [], duplicated: ['ok', 'ok'], empty: 'nope' },
    resources: { host: 0 },
    releaseLanes: ['unit'],
  }
  assert.throws(() => validateGraph(broken), (error) => {
    for (const fragment of [
      'gates[0] must be an object',
      'duplicate gate id "ok"',
      'needs a non-empty id',
      'needs a non-empty label',
      'needs a non-empty command',
      'args must be an array of strings',
      'env must map variable names to strings',
      'references unknown gate "ghost"',
      'lists itself in needs',
      'references unknown resource "gpu"',
      'exclusive must be a boolean',
      'reach must list values from',
      'inputs must be an array of globs',
      'requiresBuild must be a boolean',
      'shards must be a non-negative integer',
      'base must be "required", "identity-only", or "none"',
      'allowFailure must be a boolean',
      'testGate must be a boolean',
      'retries must be a non-negative integer',
      'retryReason must be a non-empty string or null',
      'releaseLane "unknown-lane" is not declared',
      'sets retries without a retryReason',
      'prepare must be null or "record-lanes"',
      'resource "host" must have a positive integer limit',
      'mode "quick" references unknown gate "missing-gate"',
      'mode "slow" must name at least one gate',
      'mode "duplicated" lists a gate twice',
    ]) assert.ok(error.message.includes(fragment), `missing "${fragment}" in ${error.message}`)
    return true
  })
  assert.throws(() => validateGraph({ gates: [], modes: {}, resources: [] }), /gates must be a non-empty array/u)
  assert.throws(() => validateGraph(null), /expected an object/u)
})

test('base-required gates skip with a real record when base equals HEAD, and run when base differs', async () => {
  const project = await mkdtemp(join(tmpdir(), 'gates-runner-base-'))
  try {
    await writeFile(join(project, 'README.md'), '# fixture\n')
    const gitRun = (args) => exec('git', args, { cwd: project })
    await gitRun(['init', '-q', '-b', 'main'])
    await gitRun(['add', 'README.md'])
    await gitRun(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'])
    await writeFile(join(project, 'next.txt'), 'next\n')
    await gitRun(['add', 'next.txt'])
    await gitRun(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'next'])
    const marker = join(project, 'ran.txt')
    const graph = graphOf([
      gate('needs-base', {
        base: 'required',
        args: ['-e', "require('node:fs').writeFileSync(process.env.MARKER, 'ran')"],
        env: { MARKER: marker },
      }),
      gate('no-base'),
    ], { quick: ['needs-base', 'no-base'] })
    const skipped = await runGates({ graph, mode: 'quick', cwd: project, base: 'HEAD', log: () => {} })
    assert.equal(skipped.ledger.gates.find((entry) => entry.id === 'needs-base').state, 'skipped')
    assert.match(skipped.ledger.gates.find((entry) => entry.id === 'needs-base').skipReason, /no change scope \(base equals HEAD\)/u)
    assert.equal(skipped.ledger.gates.find((entry) => entry.id === 'no-base').state, 'passed')
    assert.deepEqual(skipped.ledger.summary.skipped, ['needs-base'])
    assert.ok(!skipped.ledger.summary.passed.includes('needs-base'))
    assert.equal(skipped.exitCode, 0)
    assert.deepEqual(skipped.ledger.summary.passed, ['no-base'])
    assert.equal(existsSync(marker), false)
    const ran = await runGates({ graph, mode: 'quick', cwd: project, base: 'HEAD~1', log: () => {} })
    assert.equal(ran.exitCode, 0)
    assert.deepEqual(states(ran.ledger), { 'needs-base': 'passed', 'no-base': 'passed' })
    assert.equal(existsSync(marker), true)
  } finally {
    await rm(project, { recursive: true, force: true })
  }
})

test('selectGates rejects an unknown mode and an out-of-mode --skip', () => {
  const graph = graphOf([gate('a'), gate('b')], { quick: ['a'] })
  assert.throws(() => selectGates(graph, 'nope'), /unknown gate mode/u)
  assert.throws(() => selectGates(graph, 'quick', { skip: ['ghost'] }), /unknown gate "ghost"/u)
  assert.throws(() => selectGates(graph, 'quick', { skip: ['b'] }), /mode "quick" does not run/u)
  assert.deepEqual(selectGates(graph, 'quick').layers, [['a']])
})

test('the scheduler progress assertion rejects a round that cannot finish', () => {
  assert.throws(() => assertSchedulingProgress({ pendingCount: 2, runningCount: 0, acquiring: false }), /cannot make progress/u)
  assert.doesNotThrow(() => assertSchedulingProgress({ pendingCount: 1, runningCount: 1, acquiring: false }))
  assert.doesNotThrow(() => assertSchedulingProgress({ pendingCount: 1, runningCount: 0, acquiring: true }))
  assert.doesNotThrow(() => assertSchedulingProgress({ pendingCount: 0, runningCount: 0, acquiring: false }))
})

test('runGates rejects an invalid graph, an unknown mode, and a bad --max', async () => {
  const graph = graphOf([gate('a')], { quick: ['a'] })
  await assert.rejects(runGates({ graph: { ...graph, gates: [] }, mode: 'quick', cwd: repo }), /invalid gate graph/u)
  await assert.rejects(runGates({ graph, mode: 'nope', cwd: repo }), /unknown gate mode/u)
  await assert.rejects(runGates({ graph, mode: 'quick', cwd: repo, max: 0 }), /--max must be a positive integer/u)
})

const PREPARE_RUN = 'run-prepare-fixture'
const PREPARE_TIMES = Object.freeze({ startedAt: '2026-12-03T10:00:00.000Z', finishedAt: '2026-12-03T10:01:00.000Z' })
const PREPARE_IDENTITY = Object.freeze({ headSha: 'a'.repeat(40), diffSha256: 'b'.repeat(64), artifactSha256: 'c'.repeat(64) })

/**
 * A record run's on-disk inputs: every channel lane the derivation expects plus
 * the budget gate's report, in a clean temporary git repository.
 */
async function prepareFixture(name, { budgetReport = true } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), `gates-${name}-`))
  await mkdir(join(cwd, 'tests/acceptance'), { recursive: true })
  await writeFile(join(cwd, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n')
  await writeFile(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}\n')
  await writeFile(join(cwd, 'tests/acceptance/invariants.json'), JSON.stringify({ formatVersion: 2, invariants: [] }))
  await writeFile(join(cwd, '.gitignore'), '.dsh-cowork/\nlib/\nnode_modules/\n')
  await exec('git', ['init', '-q', '-b', 'main'], { cwd })
  fixtureInputs(cwd)
  await exec('git', ['add', '.'], { cwd })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd })
  await mkdir(join(cwd, 'tests/tools'))
  await writeFile(join(cwd, 'src/fixture.ts'), 'export const value = 1\n')
  await writeFile(join(cwd, 'tests/tools/route.test.mjs'), "import '../../src/fixture.ts'\n")
  await writeFile(join(cwd, 'scripts/unit.mjs'), `
    import { runUnitCoverage } from '${new URL('../../scripts/lanes/test-coverage.mjs', import.meta.url)}'
    import { writeLaneResult, laneIdentity } from '${new URL('../../scripts/lib/lane-result.mjs', import.meta.url)}'
    import { writeFileSync } from 'node:fs'
    const cwd = process.cwd()
    const runId = process.env.DSH_GATE_RUN
    const { bundle } = await runUnitCoverage({ cwd, jobs: 1 })
    const lanes = {
      'test-unit': { coverageRef: bundle.ref, testFiles: { 'tests/tools/route.test.mjs': { 'a route test works': true } } },
      'test-e2e': {}, 'test-browser': {}, 'test-e2e-live': {}, 'test-negative-controls': {},
      'test-reproductions': {}, 'check-transcripts': {},
    }
    for (const [gateId, results] of Object.entries(lanes)) {
      writeLaneResult({ cwd, gateId, runId, results,
        identity: gateId === 'test-unit' ? laneIdentity(cwd) : ${JSON.stringify(PREPARE_IDENTITY)},
        command: { command: 'node ' + gateId + '.mjs', exitCode: 0, ...${JSON.stringify(PREPARE_TIMES)} },
      })
    }
    if (${budgetReport}) writeFileSync('.dsh-cowork/gates/' + runId + '/budget.raw.json', '{"metrics":{}}')
  `)
  await exec('git', ['add', '.'], { cwd })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'inputs'], { cwd })
  return cwd
}

/** The record graph up to compose, with a synthetic preparation target. */
function fixtureBuildGate(id, spec = {}) {
  const mode = id === 'build' ? 'measurement' : 'release'
  const source = `import { fixtureBuild } from '${new URL('./build-fixture.mjs', import.meta.url)}'; await fixtureBuild(process.cwd(), process.env.DSH_GATE_RUN, '${mode}')`
  return gate(id, { args: ['--input-type=module', '-e', source], ...spec })
}

function prepareGraph() {
  return graphOf([
    fixtureBuildGate('build'),
    gate('test-unit', { args: ['scripts/unit.mjs'] }),
    gate('test-budget'),
    fixtureBuildGate('release-build', { needs: ['build', 'test-unit', 'test-budget'] }),
    gate('evidence-compose', {
      needs: ['release-build'], prepare: 'record-lanes',
      args: ['--input-type=module', '-e', `
        import { mkdirSync, writeFileSync } from 'node:fs'
        import { sha256 } from '${new URL('../../scripts/lib/identity.mjs', import.meta.url)}'
        const runId = process.env.DSH_GATE_RUN
        const bytes = JSON.stringify({runId: runId})
        mkdirSync('tests/e2e')
        writeFileSync('.dsh-cowork/builds/' + runId + '/evidence-stage.json', bytes)
        writeFileSync('.dsh-cowork/builds/' + runId + '/evidence.json', JSON.stringify({runId, sha256: sha256(bytes)}))
      `],
    }),
  ], { record: ['build', 'test-unit', 'test-budget', 'release-build', 'evidence-compose'] })
}

test('record prepares compose lanes but a partial graph cannot publish', async () => {
  const cwd = await prepareFixture('prepare')
  const result = await run(prepareGraph(), 'record', { cwd, runId: PREPARE_RUN, env: cleanEnv() })
  assert.equal(result.exitCode, 1)
  assert.equal(result.ledger.gates.find((entry) => entry.id === 'evidence-compose').state, 'passed', JSON.stringify(result.ledger.gates))
  assert.equal(existsSync(join(cwd, 'tests/acceptance/evidence/release.json')), false)
  assert.match(result.ledger.abortReason, /complete record ledger/)
  for (const gateId of ['build', 'unit', 'budget']) {
    assert.ok(existsSync(join(cwd, '.dsh-cowork/lanes', PREPARE_RUN, `${gateId}.json`)), `${gateId} lane was not derived`)
  }
  assert.ok(existsSync(join(cwd, '.dsh-cowork/gates', PREPARE_RUN)), 'the record run keeps an input directory')
  await rm(cwd, { recursive: true, force: true })
})

test('a failed preparation fails the compose gate with its reason', async () => {
  const cwd = await prepareFixture('prepare-broken', { budgetReport: false })
  const result = await run(prepareGraph(), 'record', { cwd, runId: PREPARE_RUN, env: cleanEnv() })
  assert.equal(result.exitCode, 1)
  const compose = result.ledger.gates.find((entry) => entry.id === 'evidence-compose')
  assert.equal(compose.state, 'failed')
  assert.match(compose.skipReason, /prepare record-lanes: .*cannot read the budget report/u)
  await rm(cwd, { recursive: true, force: true })
})

test('the job summary renders the unified static format with invariant counts', () => {
  const table = formatJobSummary({
    mode: 'static',
    runId: 'run-1',
    identity: { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) },
    summary: { verdict: 'passed', totalMs: 2500 },
    gates: [
      { id: 'check-repo-rules', state: 'passed', durationMs: 1234, command: { exitCode: 0 }, reusedFrom: null },
      { id: 'check-typescript', state: 'reused', durationMs: 0, reusedFrom: { runId: 'prior', headSha: 'a'.repeat(40) } },
      { id: 'check-invariant-delta', state: 'skipped', durationMs: null, skipReason: 'needs build failed', reusedFrom: null },
    ],
  }, {
    invariantDelta: { affected: [{ id: 'INV-A-1' }], reportOnly: [{ id: 'INV-B-1' }, { id: 'INV-C-1' }] },
    event: 'pull_request',
  })
  assert.match(table, /^## Run static checks$/mu)
  assert.match(table, /^✅ passed — static aggregate passed in 2\.5s$/mu)
  assert.match(table, /^### Inputs$/mu)
  assert.match(table, /^- event: pull_request$/mu)
  assert.match(table, /^### Results$/mu)
  assert.match(table, /^\| check \| result \| time \| reason \|$/mu)
  assert.match(table, /^\| check-repo-rules \| passed \| 1\.2s \| exit 0 \|$/mu)
  assert.match(table, /^\| check-typescript \| reused \| 0ms \| reused from prior at aaaaaaaa \|$/mu)
  assert.match(table, /^\| check-invariant-delta \| skipped \| - \| needs build failed \|$/mu)
  assert.match(table, /^\| invariant-delta affected \| 1 \|/mu)
  assert.match(table, /^\| invariant-delta unchanged red \| 2 \|/mu)
  assert.match(table, /^### Artifacts$/mu)
})

test('GITHUB_STEP_SUMMARY appends the gate table to an existing summary', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-summary-'))
  const summaryPath = join(dir, 'summary.md')
  await writeFile(summaryPath, '# Existing summary\n')
  try {
    const graph = graphOf([
      gate('first'),
      gate('second', { args: ['-e', 'process.exit(2)'], allowFailure: true }),
    ], { quick: ['first', 'second'] })
    const result = await run(graph, 'quick', { env: cleanEnv({ GITHUB_STEP_SUMMARY: summaryPath }) })
    assert.equal(result.exitCode, 0)
    const summary = await readFile(summaryPath, 'utf8')
    assert.ok(summary.startsWith('# Existing summary\n'), 'the summary is appended, not replaced')
    assert.match(summary, /^## Quick aggregate$/mu)
    assert.match(summary, /^\| check \| result \| time \| reason \|$/mu)
    assert.match(summary, /^\| first \| passed \| .+ \| exit 0 \|$/mu)
    assert.match(summary, /^\| second \| failed \| .+ \| exit 2 \|$/mu)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('without GITHUB_STEP_SUMMARY the runner writes no summary in its cwd', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'gates-no-summary-'))
  await writeFile(join(cwd, 'README.md'), '# fixture\n')
  await exec('git', ['init', '-q', '-b', 'main'], { cwd })
  await exec('git', ['add', '.'], { cwd })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd })
  const logs = []
  try {
    const before = await readdir(cwd)
    const graph = graphOf([gate('only')], { quick: ['only'] })
    const result = await run(graph, 'quick', { cwd, log: (line) => logs.push(line) })
    assert.equal(result.exitCode, 0)
    assert.equal(result.ledger.summary.verdict, 'passed')
    const added = (await readdir(cwd)).filter((name) => !before.includes(name))
    assert.deepEqual(added, ['.dsh-cowork'], 'the run writes its ledger, never a summary file')
    assert.ok(!logs.some((line) => line.includes('WARN job summary')), 'an unset GITHUB_STEP_SUMMARY must not be treated as a path')
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('an unwritable GITHUB_STEP_SUMMARY logs a warning and keeps the verdict', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gates-summary-unwritable-'))
  const blocker = join(dir, 'not-a-directory')
  const summaryPath = join(blocker, 'summary.md')
  await writeFile(blocker, 'file\n')
  const logs = []
  try {
    const graph = graphOf([
      gate('first'),
      gate('second', { args: ['-e', 'process.exit(2)'], allowFailure: true }),
    ], { quick: ['first', 'second'] })
    const result = await run(graph, 'quick', { env: cleanEnv({ GITHUB_STEP_SUMMARY: summaryPath }), log: (line) => logs.push(line) })
    assert.equal(result.exitCode, 0)
    assert.equal(result.ledger.summary.verdict, 'passed')
    assert.ok(logs.some((line) => line.includes('WARN job summary')), 'the failed summary write is reported')
    assert.equal(existsSync(summaryPath), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createRunId is sortable and defaultMaxGates is at least one', () => {
  const id = createRunId(new Date('2026-12-03T10:00:00.123Z'))
  assert.match(id, /^2026-12-03T10-00-00-123Z-[0-9a-f]{8}$/u)
  assert.match(createRunId(), /^\d{4}-\d{2}-\d{2}T/u)
  assert.ok(defaultMaxGates() >= 1)
})

test('affectedFromPaths joins journeys, invariants, and changed paths', async () => {
  const project = await mkdtemp(join(tmpdir(), 'gates-affected-'))
  await mkdir(join(project, 'tests/acceptance'), { recursive: true })
  await writeFile(join(project, 'tests/acceptance/journeys.json'), JSON.stringify({
    formatVersion: 2,
    journeys: [
      { id: 'J-UI', paths: ['src/client/**'], invariants: ['INV-UI-1'] },
      { id: 'J-NOPATH', invariants: ['INV-UI-1'] },
      { id: 'J-OTHER', paths: ['src/other/**'], invariants: ['INV-MISSING'] },
    ],
  }))
  await writeFile(join(project, 'tests/acceptance/invariants.json'), JSON.stringify({
    formatVersion: 2,
    invariants: [{ id: 'INV-UI-1', reach: ['ui', 'state'] }],
  }))
  const affected = affectedFromPaths({ cwd: project, paths: ['src/client/panel.tsx'] })
  assert.deepEqual(affected.journeys, ['J-UI'])
  assert.deepEqual([...affected.reach].sort(), ['state', 'ui'])
  assert.deepEqual(affected.paths, ['src/client/panel.tsx'])
  assert.throws(() => affectedFromPaths({ cwd: join(project, 'absent'), paths: [] }), /cannot read tests\/acceptance\/journeys.json/u)
  await rm(project, { recursive: true, force: true })
})

test('affectedFromChange reads the change scope against a verified base', async () => {
  const project = await mkdtemp(join(tmpdir(), 'gates-change-'))
  await mkdir(join(project, 'tests/acceptance'), { recursive: true })
  await mkdir(join(project, 'src/ui'), { recursive: true })
  await writeFile(join(project, 'tests/acceptance/journeys.json'), JSON.stringify({ formatVersion: 2, journeys: [{ id: 'J-SRC', paths: ['src/**'], invariants: ['INV-1'] }] }))
  await writeFile(join(project, 'tests/acceptance/invariants.json'), JSON.stringify({ formatVersion: 2, invariants: [{ id: 'INV-1', reach: ['ui'] }] }))
  await exec('git', ['init', '-q', '-b', 'main'], { cwd: project })
  await exec('git', ['add', '.'], { cwd: project })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: project })
  await writeFile(join(project, 'src/ui/panel.ts'), 'export const panel = 1\n')
  const affected = affectedFromChange({ cwd: project, base: 'HEAD' })
  assert.deepEqual(affected.paths, ['src/ui/panel.ts'])
  assert.deepEqual(affected.journeys, ['J-SRC'])
  assert.ok(affected.reach.has('ui'))
  await rm(project, { recursive: true, force: true })
})


/** Whether a process is still alive. */
function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Wait (briefly) for a killed process to disappear, so the assertion is not a race. */
async function waitUntilGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return false
}

test('parallel gate output is buffered and printed per gate block', async () => {
  const script = await fixture('buffered-parallel.mjs', `
const [id] = process.argv.slice(2)
console.log(\`\${id}-out-first\`)
console.error(\`\${id}-err\`)
setTimeout(() => {
  console.log(\`\${id}-out-last\`)
  process.exit(0)
}, 80)
`)
  const graph = graphOf([
    gate('alpha', { args: [script, 'alpha'] }),
    gate('beta', { args: [script, 'beta'] }),
  ], { quick: ['alpha', 'beta'] })
  const logs = []
  const result = await run(graph, 'quick', { max: 2, env: cleanEnv(), log: (line) => logs.push(line) })
  assert.equal(result.exitCode, 0)
  for (const id of ['alpha', 'beta']) {
    const start = logs.indexOf(`START ${id}`)
    const end = logs.findIndex((line, index) => index > start && line.startsWith(`PASS ${id} `))
    assert.ok(start >= 0 && end > start, `missing ${id} block markers`)
    const block = logs.slice(start, end + 1).join('\n')
    assert.ok(block.includes(`${id}-out-first`))
    assert.ok(block.includes(`${id}-err`))
    assert.ok(block.includes(`${id}-out-last`))
    const other = id === 'alpha' ? 'beta' : 'alpha'
    assert.ok(!block.includes(`${other}-`), `${id} block contains ${other} output`)
  }
  assert.ok(Math.min(logs.indexOf('START alpha'), logs.indexOf('START beta')) >= 0)
})

test('a failed gate keeps its complete buffered output and failure footer', async () => {
  const script = await fixture('buffered-fail.mjs', `
console.log('fail-line-1')
console.error('fail-line-2')
setTimeout(() => {
  console.log('fail-line-3')
  process.exit(3)
}, 30)
`)
  const graph = graphOf([gate('broken', { args: [script] })], { quick: ['broken'] })
  const logs = []
  const result = await run(graph, 'quick', { failFast: false, env: cleanEnv(), log: (line) => logs.push(line) })
  assert.equal(result.exitCode, 1)
  const start = logs.indexOf('START broken')
  const end = logs.findIndex((line, index) => index > start && line.startsWith('FAIL broken '))
  assert.ok(start >= 0 && end > start)
  const block = logs.slice(start, end + 1).join('\n')
  for (const line of ['fail-line-1', 'fail-line-2', 'fail-line-3']) assert.ok(block.includes(line), `missing ${line}`)
  assert.match(block, /^FAIL broken \d+ms \(exit=3\)$/m)
})

test('an interrupted gate flushes its buffered output before the skip line', async () => {
  const slow = await fixture('buffered-interrupted.mjs', `
console.log('slow-output-before-kill')
setInterval(() => {}, 1000)
`)
  const graph = graphOf([
    gate('slow', { args: [slow] }),
    gate('boom', { args: ['-e', "setTimeout(() => process.exit(1), 200)"] }),
  ], { quick: ['slow', 'boom'] })
  const logs = []
  const result = await run(graph, 'quick', {
    max: 2,
    failFast: true,
    timeoutKillGraceMs: 120,
    env: cleanEnv(),
    log: (line) => logs.push(line),
  })
  assert.equal(result.exitCode, 1)
  const text = logs.join('\n')
  assert.ok(text.includes('slow-output-before-kill'), 'interrupted gate output was lost')
  assert.match(text, /^FAIL slow \d+ms \(interrupted\)$/m)
  assert.match(text, /^SKIP slow \(fail-fast\)$/m)
  const start = logs.indexOf('START slow')
  const footer = logs.findIndex((line, index) => index > start && line.startsWith('FAIL slow '))
  assert.ok(start >= 0 && footer > start)
  assert.ok(logs.slice(start, footer + 1).join('\n').includes('slow-output-before-kill'))
})

test('Actions groups wrap gate blocks while local runs stay ungrouped', async () => {
  const graph = graphOf([gate('grouped', { args: ['-e', "console.log('group-body')"] })], { quick: ['grouped'] })
  const actionsLogs = []
  const actions = await run(graph, 'quick', {
    env: cleanEnv({ GITHUB_ACTIONS: 'true' }),
    log: (line) => actionsLogs.push(line),
  })
  assert.equal(actions.exitCode, 0)
  assert.equal(actionsLogs[0], '::group::grouped')
  assert.ok(actionsLogs.includes('group-body'))
  assert.equal(actionsLogs.at(-1), '::endgroup::')
  assert.ok(!actionsLogs.join('\n').includes('START grouped'))
  const localLogs = []
  const local = await run(graph, 'quick', {
    env: cleanEnv({ GITHUB_ACTIONS: 'false' }),
    log: (line) => localLogs.push(line),
  })
  assert.equal(local.exitCode, 0)
  assert.ok(!localLogs.join('\n').includes('::group::'), 'local terminal must not get Actions group markers')
  assert.equal(localLogs[0], 'START grouped')
  assert.ok(localLogs.some((line) => line.startsWith('PASS grouped ')))
})

test('large gate output spills to a run log file and prints a bounded preview', async () => {
  const script = await fixture('buffered-spill.mjs', `
for (let i = 0; i < 80; i += 1) {
  console.log(\`line-\${String(i).padStart(2, '0')}-\${'x'.repeat(20)}\`)
}
`)
  const graph = graphOf([gate('noisy', { args: [script] })], { quick: ['noisy'] })
  const logs = []
  const result = await run(graph, 'quick', {
    env: cleanEnv(),
    gateOutputLimitBytes: 256,
    log: (line) => logs.push(line),
  })
  assert.equal(result.exitCode, 0)
  const text = logs.join('\n')
  const match = /output truncated after 256 of \d+ bytes; full log: ([^\]]+)/u.exec(text)
  assert.ok(match, `missing spill hint in: ${text.slice(0, 200)}`)
  const logPath = join(repo, match[1])
  assert.ok(existsSync(logPath), `spill log missing: ${logPath}`)
  const full = await readFile(logPath, 'utf8')
  assert.ok(full.includes('line-00-'))
  assert.ok(full.includes('line-79-'))
  assert.ok(!text.includes('line-79-'), 'the printed block exceeded the preview cap')
})

test('unit mode aggregates summary fragments once, and external ownership writes no unit summary', async () => {
  const cwd = await prepareFixture('summary')
  const fragmentScript = await fixture('unit-summary-fragment.mjs', `
await import(process.cwd() + '/scripts/unit.mjs')
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
mkdirSync(process.env.DSH_SUMMARY_DIR, { recursive: true })
writeFileSync(join(process.env.DSH_SUMMARY_DIR, 'test-unit.json'), JSON.stringify({
  job: 'unit',
  unit: {
    ok: true,
    testFiles: 1,
    jobs: 1,
    durationMs: 10,
    modules: [],
    owner: { ok: true, files: 1, covered: 1, total: 1, failures: [] },
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
  },
}))
`)
  const graph = graphOf([gate('test-unit', { args: [fragmentScript] })], { unit: ['test-unit'] })
  const dir = await mkdtemp(join(tmpdir(), 'gates-unit-summary-'))
  try {
    const summaryPath = join(dir, 'owned.md')
    const owned = await run(graph, 'unit', { cwd, env: cleanEnv({ GITHUB_STEP_SUMMARY: summaryPath }) })
    assert.equal(owned.exitCode, 0, JSON.stringify(owned.ledger.gates))
    const summary = await readFile(summaryPath, 'utf8')
    assert.equal((summary.match(/^## Run unit tests with coverage$/gmu) ?? []).length, 1)
    assert.match(summary, /^- `test-unit`$/mu)
    assert.match(summary, /^\| test-unit \| passed \|/mu)

    const externalPath = join(dir, 'external.md')
    const external = await run(graph, 'unit', {
      cwd, env: cleanEnv({ GITHUB_STEP_SUMMARY: externalPath, DSH_JOB_SUMMARY_EXTERNAL: '1' }),
    })
    assert.equal(external.exitCode, 0)
    assert.equal(existsSync(externalPath), false, 'an external owner suppresses the runner unit summary')
    await rm(cwd, { recursive: true, force: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a signaled gate records its signal and raw exit code while the run still fails', async () => {
  const script = await fixture('self-signal.mjs', "process.kill(process.pid, 'SIGTERM')\n")
  const dir = await mkdtemp(join(tmpdir(), 'gates-signal-'))
  try {
    const summaryPath = join(dir, 'summary.md')
    const commandsPath = join(dir, 'commands.jsonl')
    const graph = graphOf([gate('signaled', { args: [script] })], { quick: ['signaled'] })
    const result = await run(graph, 'quick', {
      failFast: false,
      commandsFile: commandsPath,
      env: cleanEnv({ GITHUB_STEP_SUMMARY: summaryPath }),
    })
    assert.equal(result.exitCode, 1)
    const entry = result.ledger.gates.find((gateEntry) => gateEntry.id === 'signaled')
    assert.equal(entry.state, 'failed')
    assert.equal(entry.exitCode, null)
    assert.equal(entry.signal, 'SIGTERM')
    assert.equal(entry.command.exitCode, null)
    assert.equal(entry.command.signal, 'SIGTERM')
    const row = JSON.parse((await readFile(commandsPath, 'utf8')).trim())
    assert.deepEqual(row, { name: 'signaled', exitCode: 1, signal: 'SIGTERM' })
    const summary = await readFile(summaryPath, 'utf8')
    assert.match(summary, /^❌ failed — quick aggregate failed: signaled$/mu)
    assert.match(summary, /^\| signaled \| failed \| .+ \| signal SIGTERM; exit null \|$/mu)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
