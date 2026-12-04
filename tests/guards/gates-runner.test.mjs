import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  affectedFromChange,
  affectedFromPaths,
  assertSchedulingProgress,
  createRunId,
  defaultMaxGates,
  readLedgers,
  runGates,
  selectGates,
  validateGraph,
} from '../../tools/gates/runner.mjs'
import { graphSelfTestCases, graphSelfTestFailures, syntheticGateGraph } from '../../tools/gates/self-test.mjs'
import { writeLaneResult } from '../../scripts/evidence/lane-result.mjs'

/**
 * Scheduler behavior of `tools/gates/runner.mjs`.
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
  const env = { ...process.env, DSH_HEAVY_LOCK: lockPath, ...extra }
  if (!Object.hasOwn(extra, 'DSH_HEAVY_LOCK_HELD')) delete env.DSH_HEAVY_LOCK_HELD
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
    shards: 0,
    allowFailure: false,
    testGate: false,
    retries: 0,
    retryReason: null,
    releaseLane: null,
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

test('the ledger identity matches npm run gate-artifact for the same base', async () => {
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
  const result = await run(graph, 'quick', { max: 3, failFast: true, killGraceMs: 100, env: cleanEnv({ FIXTURE_PID_FILE: pidFile }) })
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
  const result = await run(graph, 'quick', { max: 2, failFast: true, killGraceMs: 120 })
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
      { name: 'first', exitCode: 0 },
      { name: 'second', exitCode: 0 },
      { name: 'observational', exitCode: 7 },
      { name: 'blocked', exitCode: 4 },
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
    assert.equal((await readFile(commandsPath, 'utf8')).trim(), '{"name":"flaky","exitCode":0}')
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

test('validateGraph rejects the four synthetic graph counterexamples', () => {
  assert.deepEqual(graphSelfTestFailures(), [])
  assert.doesNotThrow(() => validateGraph(syntheticGateGraph()))
  for (const testCase of graphSelfTestCases()) {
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
      'shards must be a non-negative integer',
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
  await writeFile(join(cwd, 'package.json'), '{"name":"fixture"}\n')
  await writeFile(join(cwd, 'package-lock.json'), '{"lockfileVersion":3}\n')
  await writeFile(join(cwd, 'tests/acceptance/invariants.json'), JSON.stringify({ formatVersion: 2, invariants: [] }))
  const lanes = {
    'unit-coverage': { testFiles: { 'tests/tools/route.test.mjs': { 'a route test works': true } } },
    e2e: {},
    browser: {},
    live: {},
    negative: {},
    reproduction: {},
    transcripts: {},
  }
  for (const [gateId, results] of Object.entries(lanes)) {
    writeLaneResult({
      cwd,
      gateId,
      runId: PREPARE_RUN,
      identity: PREPARE_IDENTITY,
      command: { command: `node ${gateId}.mjs`, exitCode: 0, ...PREPARE_TIMES },
      results,
    })
  }
  if (budgetReport) {
    await mkdir(join(cwd, '.dsh-cowork/gates', PREPARE_RUN), { recursive: true })
    await writeFile(join(cwd, '.dsh-cowork/gates', PREPARE_RUN, 'budget.raw.json'), '{"metrics":{}}\n')
  }
  await exec('git', ['init', '-q', '-b', 'main'], { cwd })
  await exec('git', ['add', '.'], { cwd })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd })
  return cwd
}

/** The record graph up to compose, with a synthetic preparation target. */
function prepareGraph() {
  return graphOf([
    gate('build'),
    gate('unit-coverage'),
    gate('budget'),
    gate('release-build', { needs: ['build', 'unit-coverage', 'budget'] }),
    gate('compose', { needs: ['release-build'], prepare: 'record-lanes' }),
  ], { record: ['build', 'unit-coverage', 'budget', 'release-build', 'compose'] })
}

test('record mode prepares the compose lanes from the finished run', async () => {
  const cwd = await prepareFixture('prepare')
  const result = await run(prepareGraph(), 'record', { cwd, runId: PREPARE_RUN, env: cleanEnv() })
  assert.equal(result.exitCode, 0)
  assert.equal(result.ledger.gates.find((entry) => entry.id === 'compose').state, 'passed')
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
  const compose = result.ledger.gates.find((entry) => entry.id === 'compose')
  assert.equal(compose.state, 'failed')
  assert.match(compose.skipReason, /prepare record-lanes: .*cannot read the budget report/u)
  await rm(cwd, { recursive: true, force: true })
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


// ---------------------------------------------------------------------------
// E6: channel-result reuse
// ---------------------------------------------------------------------------

/** Toolchain versions the reuse fixtures pin, so no test depends on the host. */
const REUSE_VERSIONS = Object.freeze({ nodeVersion: 'v-fixture', dshVersion: 'dsh-fixture', modelVersion: null })

/** The fixture channel script: log one line, optionally write a lane and lib/. */
function channelSource(laneResultUrl) {
  return `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { writeLaneResult } from '${laneResultUrl}'
appendFileSync(process.env.FIXTURE_LOG, \`\${process.env.FIXTURE_NAME}\\n\`)
const lane = process.env.FIXTURE_LANE ?? ''
if (lane !== '') {
  writeLaneResult({
    cwd: process.cwd(),
    gateId: lane,
    runId: process.env.DSH_GATE_RUN,
    command: { command: 'node scripts/run.mjs', exitCode: 0, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() },
    results: { marker: process.env.FIXTURE_NAME },
  })
}
if (process.env.FIXTURE_WRITE_LIB === '1') {
  mkdirSync('lib', { recursive: true })
  writeFileSync('lib/index.js', readFileSync('inputs/data.txt'))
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
  await writeFile(join(cwd, '.gitignore'), '.dsh-cowork/\nlib/\n')
  const laneResultUrl = pathToFileURL(resolve(root, 'scripts/evidence/lane-result.mjs')).href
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
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs' }),
      channelGate(repo, 'unit-coverage', {
        needs: ['typecheck'],
        inputs: ['inputs/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'unit-coverage', FIXTURE_LANE: 'unit-coverage' },
        testGate: true,
        releaseLane: 'unit',
      }),
    ], { record: ['typecheck', 'unit-coverage'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    assert.deepEqual(states(first.ledger), { typecheck: 'passed', 'unit-coverage': 'passed' })
    assert.deepEqual(await channelCounts(repo), { typecheck: 1, 'unit-coverage': 1 })

    const second = await runReuse(graph, 'record', repo)
    assert.equal(second.exitCode, 0)
    assert.deepEqual(states(second.ledger), { typecheck: 'reused', 'unit-coverage': 'reused' })
    assert.deepEqual(await channelCounts(repo), { typecheck: 1, 'unit-coverage': 1 }, 'a reused channel ran again')
    assert.deepEqual(second.ledger.summary.reused, ['typecheck', 'unit-coverage'])
    assert.deepEqual(second.ledger.summary.passed, [])
    for (const entry of second.ledger.gates) {
      assert.equal(entry.durationMs, 0)
      assert.deepEqual(entry.reusedFrom, { runId: first.ledger.runId, headSha: first.ledger.identity.headSha, gateId: entry.id })
      assert.ok(entry.reuseKey !== null, `${entry.id} recorded no reuse key`)
    }
    const lane = JSON.parse(await readFile(join(repo.cwd, '.dsh-cowork', 'lanes', second.ledger.runId, 'unit-coverage.json'), 'utf8'))
    assert.equal(lane.runId, second.ledger.runId)
    assert.equal(lane.identity.headSha, second.ledger.identity.headSha)
    assert.deepEqual(lane.reusedFrom, { runId: first.ledger.runId, headSha: first.ledger.identity.headSha, gateId: 'unit-coverage' })
    assert.match(lane.reuse.key, /^[0-9a-f]{64}$/u)
    assert.equal(lane.reuse.files, 1)
    assert.equal(lane.results.marker, 'unit-coverage')
  } finally {
    await repo.cleanup()
  }
})

test('reuse follows an ancestor HEAD when the inputs did not change', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['typecheck'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--allow-empty', '-m', 'advance'])
    const second = await runReuse(graph, 'record', repo)
    assert.notEqual(second.ledger.identity.headSha, first.ledger.identity.headSha)
    assert.equal(states(second.ledger).typecheck, 'reused')
    assert.deepEqual(second.ledger.gates[0].reusedFrom, {
      runId: first.ledger.runId,
      headSha: first.ledger.identity.headSha,
      gateId: 'typecheck',
    })
    assert.deepEqual(await channelCounts(repo), { typecheck: 1 })
  } finally {
    await repo.cleanup()
  }
})

test('a changed input reruns only the affected channel', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs' }),
      channelGate(repo, 'invariant-delta', { inputs: ['other/**'], reuse: 'inputs', testGate: true }),
    ], { record: ['typecheck', 'invariant-delta'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await writeFile(join(repo.cwd, 'inputs/data.txt'), 'two\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change input'])
    const second = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(second.ledger), { typecheck: 'passed', 'invariant-delta': 'reused' })
    assert.deepEqual(await channelCounts(repo), { typecheck: 2, 'invariant-delta': 1 })
    assert.equal(second.ledger.gates.find((entry) => entry.id === 'typecheck').reusedFrom, null)
  } finally {
    await repo.cleanup()
  }
})


test('an evidence-only commit keeps a channel reusable', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['tests/**'], reuse: 'inputs' }),
    ], { record: ['typecheck'] })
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
    assert.equal(states(second.ledger).typecheck, 'reused', 'the evidence commit must not expire the channel')
    assert.deepEqual(await channelCounts(repo), { typecheck: 1 })

    await writeFile(join(repo.cwd, 'tests/a.test.mjs'), '// changed fixture test\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change a real input'])
    const third = await runReuse(graph, 'record', repo)
    assert.equal(states(third.ledger).typecheck, 'passed', 'a real input change still reruns the channel')
  } finally {
    await repo.cleanup()
  }
})

test('pr records reuse keys only from a clean tree, and record reuses them', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { pr: ['typecheck'], record: ['typecheck'] })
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
    assert.equal(states(record.ledger).typecheck, 'reused')
    assert.equal(record.ledger.gates[0].reusedFrom.runId, clean.ledger.runId)
    assert.deepEqual(await channelCounts(repo), { typecheck: 2 })
  } finally {
    await repo.cleanup()
  }
})

test('a failed or skipped result is never reused', async () => {
  const repo = await reuseRepo()
  try {
    const failing = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs', env: { ...repo.env, FIXTURE_NAME: 'typecheck', FIXTURE_EXIT: '1' } }),
    ], { record: ['typecheck'] })
    assert.equal((await runReuse(failing, 'record', repo)).exitCode, 1)
    const failedAgain = await runReuse(failing, 'record', repo)
    assert.equal(failedAgain.exitCode, 1)
    assert.equal(states(failedAgain.ledger).typecheck, 'failed')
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
      channelGate(repo, 'negative', {
        inputs: ['inputs/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'negative', FIXTURE_LANE: 'negative' },
        testGate: true,
      }),
      channelGate(repo, 'reproduce', {
        inputs: ['other/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'reproduce', FIXTURE_LANE: 'reproduction' },
        testGate: true,
      }),
    ], { record: ['negative', 'reproduce'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await writeFile(join(repo.cwd, 'tests/a.test.mjs'), '// changed fixture test\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change another test file'])
    const second = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(second.ledger), { negative: 'passed', reproduce: 'reused' }, 'the negative lane must not reuse after a test file changed')
    assert.deepEqual(await channelCounts(repo), { negative: 2, reproduce: 1 })
  } finally {
    await repo.cleanup()
  }
})

test('a dirty worktree disables reuse', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['typecheck'] })
    assert.equal((await runReuse(graph, 'record', repo)).exitCode, 0)
    await writeFile(join(repo.cwd, 'dirty.txt'), 'not committed\n')
    const second = await runReuse(graph, 'record', repo)
    assert.equal(states(second.ledger).typecheck, 'passed')
    assert.equal(second.ledger.gates[0].reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { typecheck: 2 })
  } finally {
    await repo.cleanup()
  }
})

test('a prior HEAD that is not an ancestor is never reused', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['typecheck'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '--amend', '-m', 'rewritten base'])
    const second = await runReuse(graph, 'record', repo)
    assert.equal(states(second.ledger).typecheck, 'passed')
    assert.equal(second.ledger.gates[0].reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { typecheck: 2 })
  } finally {
    await repo.cleanup()
  }
})

test('live reuses only while the model version is unchanged', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'live', {
        inputs: ['inputs/**'],
        reuse: 'inputs',
        resource: 'live',
        env: { ...repo.env, FIXTURE_NAME: 'live', FIXTURE_LANE: 'live' },
        testGate: true,
      }),
    ], { record: ['live'] })
    const first = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: 'deepseek-official/m1@high' } })
    assert.equal(first.exitCode, 0)
    const changedModel = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: 'deepseek-official/m2@high' } })
    assert.equal(states(changedModel.ledger).live, 'passed')
    assert.equal(changedModel.ledger.gates[0].reusedFrom, null)
    const missingModel = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: null } })
    assert.equal(states(missingModel.ledger).live, 'passed')
    assert.equal(missingModel.ledger.gates[0].reusedFrom, null)
    const sameModel = await runReuse(graph, 'record', repo, { versions: { ...REUSE_VERSIONS, modelVersion: 'deepseek-official/m1@high' } })
    assert.equal(states(sameModel.ledger).live, 'reused')
    assert.deepEqual(await channelCounts(repo), { live: 3 })
  } finally {
    await repo.cleanup()
  }
})

test('the build artifact hash is recorded and gates dependents reuse it', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'build', {
        inputs: ['inputs/**'],
        reuse: 'inputs',
        env: { ...repo.env, FIXTURE_NAME: 'build', FIXTURE_WRITE_LIB: '1' },
      }),
      channelGate(repo, 'host-smoke', {
        needs: ['build'],
        inputs: ['inputs/**'],
        reuse: 'inputs',
        resource: 'host',
        testGate: true,
      }),
    ], { record: ['build', 'host-smoke'] })
    const first = await runReuse(graph, 'record', repo)
    assert.equal(first.exitCode, 0)
    const buildRecord = first.ledger.gates.find((entry) => entry.id === 'build')
    assert.match(buildRecord.artifactSha256, /^[0-9a-f]{64}$/u)
    const artifact = buildRecord.artifactSha256
    assert.equal(first.ledger.gates.find((entry) => entry.id === 'host-smoke').artifactSha256, artifact)
    assert.equal(buildRecord.reuseKey !== null, true)

    // Same artifact on disk: the build and its dependent may both reuse.
    const second = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(second.ledger), { build: 'reused', 'host-smoke': 'reused' })
    assert.deepEqual(await channelCounts(repo), { build: 1, 'host-smoke': 1 })

    // A missing artifact is never treated as unchanged: the build must rerun.
    await rm(join(repo.cwd, 'lib'), { recursive: true, force: true })
    const third = await runReuse(graph, 'record', repo)
    assert.equal(states(third.ledger).build, 'passed')
    assert.equal(third.ledger.gates.find((entry) => entry.id === 'build').reusedFrom, null)
    assert.deepEqual(await channelCounts(repo), { build: 2, 'host-smoke': 1 })

    // A changed build input changes the artifact, so the dependent reruns.
    await writeFile(join(repo.cwd, 'inputs/data.txt'), 'three\n')
    await gitIn(repo.cwd, ['add', '-A'])
    await gitIn(repo.cwd, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'change build input'])
    const fourth = await runReuse(graph, 'record', repo)
    assert.deepEqual(states(fourth.ledger), { build: 'passed', 'host-smoke': 'passed' })
    assert.notEqual(fourth.ledger.gates.find((entry) => entry.id === 'build').artifactSha256, artifact)
  } finally {
    await repo.cleanup()
  }
})

test('reuse can be disabled for a baseline run and records no key', async () => {
  const repo = await reuseRepo()
  try {
    const graph = graphOf([
      channelGate(repo, 'typecheck', { inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['typecheck'] })
    assert.equal((await runReuse(graph, 'record', repo, { reuse: false })).exitCode, 0)
    const second = await runReuse(graph, 'record', repo, { reuse: false })
    assert.equal(states(second.ledger).typecheck, 'passed')
    assert.equal(second.ledger.gates[0].reusedFrom, null)
    assert.equal(second.ledger.gates[0].reuseKey, null)
    assert.deepEqual(await channelCounts(repo), { typecheck: 2 })
  } finally {
    await repo.cleanup()
  }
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
