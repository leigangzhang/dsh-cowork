import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { runGates } from '../../tools/gates/scheduler.mjs'
import {
  TIMEOUT_EXIT_FALLBACK_MS,
} from '../../tools/gates/process.mjs'
import { CLEANUP_FORCE_EXIT_MS, SHUTDOWN_TIMEOUT_MS } from '../../scripts/lib/dsh-host-session.mjs'
import { CLEANUP_GRACE_MARGIN_MS, cleanupGraceMs } from '../../tools/gates/process.mjs'

/**
 * Per-gate timeout behavior of `tools/gates/scheduler.mjs`.
 *
 * Each fixture gate spawns a long-lived child process, so reverting the
 * timeout or process-group kill leaves the runner (and the test) hanging
 * instead of recording a timeout and finishing the run.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const exec = promisify(execFile)
const node = process.execPath
const lockScript = resolve(root, 'scripts/dev/heavy-lock.mjs')
let repo
let fixtures

before(async () => {
  repo = await mkdtemp(join(tmpdir(), 'gate-timeout-repo-'))
  fixtures = await mkdtemp(join(tmpdir(), 'gate-timeout-fixtures-'))
  await writeFile(join(repo, 'README.md'), '# fixture repository\n')
  await exec('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  await exec('git', ['add', 'README.md'], { cwd: repo })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: repo })
})

after(async () => {
  await rm(repo, { recursive: true, force: true })
  await rm(fixtures, { recursive: true, force: true })
})

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  if (!Object.hasOwn(extra, 'DSH_HEAVY_LOCK_HELD')) delete env.DSH_HEAVY_LOCK_HELD
  if (!Object.hasOwn(extra, 'GITHUB_STEP_SUMMARY')) delete env.GITHUB_STEP_SUMMARY
  if (!Object.hasOwn(extra, 'GITHUB_ACTIONS')) delete env.GITHUB_ACTIONS
  return env
}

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
  summary: 'gate',
    summary: id === 'test-unit' ? 'unit' : id === 'check-invariant-delta' ? 'invariant-delta' : 'gate',
    prepare: null,
    timeoutMs: null,
    ...spec,
  }
}

function graphOf(gates, modes) {
  return { gates, modes, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
}

async function fixture(name, source) {
  const path = join(fixtures, name)
  await writeFile(path, source)
  return path
}

const TEST_PGID = (() => {
  const pgid = Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout?.trim())
  return Number.isSafeInteger(pgid) && pgid > 1 ? pgid : process.pid
})()
const assertSafePid = (pid, label = 'PID') => {
  assert.ok(Number.isSafeInteger(pid) && pid > 1, `${label} must be a positive integer greater than 1, got ${String(pid)}`)
  assert.ok(pid !== process.pid && pid !== TEST_PGID, `${label} ${String(pid)} must not be the test process pid or process group id`)
  return pid
}
async function readPidFile(path, label = 'PID') {
  return assertSafePid(Number((await readFile(path, 'utf8')).trim()), label)
}
async function readOptionalPidFile(path, label = 'PID') {
  try { return await readPidFile(path, label) } catch (error) { if (error?.code === 'ENOENT') return undefined; throw error }
}
function isAlive(pid) {
  const safePid = assertSafePid(pid, 'fixture PID')
  try { process.kill(safePid, 0); return true } catch { return false }
}

async function waitUntilGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return !isAlive(pid)
}

async function killIfAlive(pid) {
  if (pid === undefined) return
  const safePid = assertSafePid(pid, 'fixture PID')
  for (const target of [-safePid, safePid]) {
    try { process.kill(target, 'SIGKILL') } catch { /* already exited */ }
  }
}

/** Kill a fixture's gate process group and its recorded child, if either remains. */
async function killFixture(pidFile, childPid) {
  const gatePid = await readOptionalPidFile(`${pidFile}.gate`, 'fixture gate PID')
  await killIfAlive(gatePid)
  await killIfAlive(childPid)
}

const SPAWNING_GATE = `
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
const publishPid = (path, value) => { const tmp = path + '.tmp-' + String(process.pid); writeFileSync(tmp, String(value)); renameSync(tmp, path) }
console.log('hung-before-timeout')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
publishPid(process.env.PID_FILE, child.pid)
publishPid(process.env.PID_FILE + '.gate', process.pid)
setInterval(() => {}, 1000)
`

const DETACHED_STDOUT_GATE = `
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
const publishPid = (path, value) => { const tmp = path + '.tmp-' + String(process.pid); writeFileSync(tmp, String(value)); renameSync(tmp, path) }
console.log('detached-before-timeout')
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit'],
})
grandchild.unref()
publishPid(process.env.PID_FILE, grandchild.pid)
publishPid(process.env.PID_FILE + '.gate', process.pid)
setInterval(() => {}, 1000)
`

const STUBBORN_GATE = `
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
const publishPid = (path, value) => { const tmp = path + '.tmp-' + String(process.pid); writeFileSync(tmp, String(value)); renameSync(tmp, path) }
console.log('stubborn-before-timeout')
process.on('SIGTERM', () => {})
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
publishPid(process.env.PID_FILE, child.pid)
publishPid(process.env.PID_FILE + '.gate', process.pid)
setInterval(() => {}, 1000)
`

const FAILFAST_SLOW_CLEANUP_GATE = `
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
const publishPid = (path, value) => { const tmp = path + '.tmp-' + String(process.pid); writeFileSync(tmp, String(value)); renameSync(tmp, path) }
console.log('slow-cleanup-before-failfast')
const host = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  detached: true,
  stdio: 'ignore',
})
host.unref()
publishPid(process.env.PID_FILE, host.pid)
publishPid(process.env.PID_FILE + '.gate', process.pid)
process.on('SIGTERM', () => {
  setTimeout(() => {
    try {
      process.kill(-host.pid, 'SIGKILL')
    } catch {
      // The host group already exited.
    }
    process.exit(0)
  }, 700)
})
setInterval(() => {}, 1000)
`

const FAILFAST_STUBBORN_STDOUT_GATE = `
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
const publishPid = (path, value) => { const tmp = path + '.tmp-' + String(process.pid); writeFileSync(tmp, String(value)); renameSync(tmp, path) }
console.log('stubborn-stdout-before-failfast')
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
  stdio: ['ignore', 'inherit', 'inherit'],
})
publishPid(process.env.PID_FILE, grandchild.pid)
publishPid(process.env.PID_FILE + '.gate', process.pid)
process.on('SIGTERM', () => process.exit(0))
setInterval(() => {}, 1000)
`

async function readJsonl(path) {
  return (await readFile(path, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function assertTimeoutGraceCoversCleanup(graceMs) {
  const cleanupChainMs = SHUTDOWN_TIMEOUT_MS + CLEANUP_FORCE_EXIT_MS
  assert.ok(graceMs > cleanupChainMs, `timeout grace ${String(graceMs)}ms must exceed the ${String(cleanupChainMs)}ms host cleanup chain`)
}

test('timeout kill grace exceeds the whole host cleanup chain', () => {
  const graceMs = cleanupGraceMs({ cleanupBudgetMs: SHUTDOWN_TIMEOUT_MS + CLEANUP_FORCE_EXIT_MS })
  assert.equal(CLEANUP_GRACE_MARGIN_MS, 5_000)
  assert.equal(graceMs, 20_000)
  assertTimeoutGraceCoversCleanup(graceMs)
  assert.throws(
    () => assertTimeoutGraceCoversCleanup(SHUTDOWN_TIMEOUT_MS + CLEANUP_FORCE_EXIT_MS),
    /host cleanup chain/u,
    'a grace equal to the cleanup chain must turn the guard red',
  )
  assert.throws(
    () => assertTimeoutGraceCoversCleanup(6_000),
    /host cleanup chain/u,
    'the old 6s grace must turn the guard red',
  )
})

test('an empty PID file fails the guard without sending any signal', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-pid-empty-'))
  const childFile = join(dir, 'child.pid'), grandchildFile = join(dir, 'grandchild.pid')
  await writeFile(childFile, '')
  await writeFile(grandchildFile, '')
  const originalKill = process.kill
  const signals = []
  process.kill = (...args) => { signals.push(args); return true }
  try {
    await assert.rejects(() => readLeafPids(childFile, grandchildFile), /PID/u)
    assert.throws(() => isAlive(0), /PID/u)
    await assert.rejects(() => killIfAlive(0), /PID/u)
    await assert.rejects(() => killIfAlive(process.pid), /PID/u)
    await assert.rejects(() => killIfAlive(TEST_PGID), /PID/u)
    assert.deepEqual(signals, [])
  } finally {
    process.kill = originalKill
    await rm(dir, { recursive: true, force: true })
  }
})

test('a timed-out gate terminates its process group, records timeout, and lets the run finish', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-timeout-basic-'))
  const pidFile = join(dir, 'grandchild.pid')
  const commandsPath = join(dir, 'commands.jsonl')
  const summaryPath = join(dir, 'summary.md')
  const script = await fixture('spawning-gate.mjs', SPAWNING_GATE)
  let grandchildPid
  try {
    const graph = graphOf([
      gate('hung', { args: [script], timeoutMs: 300, env: { PID_FILE: pidFile } }),
      gate('after-hung', { after: ['hung'], args: ['-e', "console.log('sibling-ran')"] }),
    ], { quick: ['hung', 'after-hung'] })
    const logs = []
    const result = await runGates({
      graph,
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      failFast: false,
      timeoutKillGraceMs: 100,
      commandsFile: commandsPath,
      env: cleanEnv({ GITHUB_STEP_SUMMARY: summaryPath, PID_FILE: pidFile }),
      log: (line) => logs.push(line),
    })
    grandchildPid = await readPidFile(pidFile, 'grandchild PID')
    assert.equal(result.exitCode, 1)
    assert.equal(result.ledger.summary.verdict, 'failed')
    const hung = result.ledger.gates.find((entry) => entry.id === 'hung')
    assert.equal(hung.state, 'failed')
    assert.equal(hung.skipReason, 'timeout after 300ms')
    assert.equal(hung.signal, 'SIGTERM')
    assert.equal(hung.command.signal, 'SIGTERM')
    assert.equal(hung.command.exitCode, null)
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'after-hung').state, 'passed')
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived the timeout`)
    const text = logs.join('\n')
    assert.ok(text.includes('hung-before-timeout'), 'cached output from before the timeout was lost')
    assert.match(text, /^TIMEOUT hung after 300ms$/mu)
    assert.match(text, /^FAIL hung \d+ms \(timeout after 300ms; signal SIGTERM\)$/mu)
    assert.ok(text.includes('sibling-ran'))
    assert.ok(existsSync(result.ledgerPath))
    assert.deepEqual(await readJsonl(commandsPath), [
      { name: 'hung', exitCode: 1, signal: 'SIGTERM' },
      { name: 'after-hung', exitCode: 0, signal: null },
    ])
    const summary = await readFile(summaryPath, 'utf8')
    assert.match(summary, /^\| hung \| failed \| .+ \| timeout after 300ms \|$/mu)
    assert.match(summary, /^\| after-hung \| passed \|/mu)
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

function withDeadline(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}

test('a timed-out gate with a detached stdout-holding grandchild finishes via the fallback bound', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-timeout-detached-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('detached-stdout-gate.mjs', DETACHED_STDOUT_GATE)
  let grandchildPid
  try {
    const timeoutMs = 200
    const timeoutKillGraceMs = 120
    const graph = graphOf([
      gate('detached', { args: [script], timeoutMs, env: { PID_FILE: pidFile } }),
    ], { quick: ['detached'] })
    const logs = []
    const started = Date.now()
    const result = await withDeadline(
      runGates({
        graph,
        mode: 'quick',
        cwd: repo,
        base: 'HEAD',
        failFast: false,
        timeoutKillGraceMs,
        timeoutExitFallbackMs: TIMEOUT_EXIT_FALLBACK_MS,
        env: cleanEnv({ PID_FILE: pidFile }),
        log: (line) => logs.push(line),
      }),
      timeoutMs + timeoutKillGraceMs + TIMEOUT_EXIT_FALLBACK_MS + 2_000,
      'runner stayed blocked waiting for the inherited stdout pipe to close',
    )
    const elapsed = Date.now() - started
    grandchildPid = await readPidFile(pidFile, 'grandchild PID')
    assert.equal(result.exitCode, 1)
    const detached = result.ledger.gates.find((entry) => entry.id === 'detached')
    assert.equal(detached.state, 'failed')
    assert.equal(detached.skipReason, `timeout after ${String(timeoutMs)}ms`)
    assert.ok(elapsed < timeoutMs + timeoutKillGraceMs + TIMEOUT_EXIT_FALLBACK_MS + 1_500, `runner took ${String(elapsed)}ms`)
    assert.equal(isAlive(grandchildPid), true, 'the fixture grandchild should still hold stdout open when the runner finishes')
    const text = logs.join('\n')
    assert.ok(text.includes('detached-before-timeout'), 'cached output from before the timeout was lost')
    assert.match(text, /^TIMEOUT detached after 200ms$/mu)
    assert.match(text, /^FAIL detached \d+ms \(timeout after 200ms; signal SIGTERM\)$/mu)
  } finally {
    if (grandchildPid === undefined && existsSync(pidFile)) {
      grandchildPid = await readPidFile(pidFile, 'grandchild PID')
    }
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

function assertTimeoutFallbackWiring(source) {
  assert.match(source, /const TIMEOUT_EXIT_FALLBACK_MS = /u)
  assert.match(source, /entry\.terminationFallbackHandle = setTimeout\(/u)
  assert.match(source, /destroyGateStreams\(entry\)/u)
}

test('removing the timeout exit fallback turns the detached-grandchild regression red', () => {
  const source = readFileSync(resolve(root, 'tools/gates/process.mjs'), 'utf8')
  assertTimeoutFallbackWiring(source)
  assert.throws(
    () => assertTimeoutFallbackWiring(source.replaceAll('destroyGateStreams(entry)', 'void entry')),
    /destroyGateStreams/u,
    'removing the pipe destruction must turn the guard red',
  )
  assert.throws(
    () => assertTimeoutFallbackWiring(source.replace('entry.terminationFallbackHandle = setTimeout(', 'entry.terminationFallbackHandle = undefined; void(')),
    /terminationFallbackHandle/u,
    'removing the fallback timer must turn the guard red',
  )
})

function assertFailFastGroupLivenessWiring(processSource, runnerSource) {
  assert.match(processSource, /const alive = \(\) => Number\.isSafeInteger\(pid\) && pid > 0 && processGroupAlive\(pid\)/u)
  assert.match(processSource, /if \(!alive\(\)\) return/u)
  assert.match(processSource, /while \(Date\.now\(\) < deadline && alive\(\)\)/u)
  assert.match(processSource, /if \(alive\(\)\) killGroup\(pid, 'SIGKILL'\)/u)
  assert.match(runnerSource, /function isTerminatingEntry\(entry\) \{\s*return entry\.timedOut \|\| entry\.interrupted\s*\}/u)
}

test('removing the process-group liveness probe or interrupted fallback turns the fail-fast guard red', () => {
  const processSource = readFileSync(resolve(root, 'tools/gates/process.mjs'), 'utf8')
  const runnerSource = readFileSync(resolve(root, 'tools/gates/process.mjs'), 'utf8')
  assertFailFastGroupLivenessWiring(processSource, runnerSource)
  assert.throws(
    () => assertFailFastGroupLivenessWiring(
      processSource.replace("const alive = () => Number.isSafeInteger(pid) && pid > 0 && processGroupAlive(pid)", "const alive = () => Number.isSafeInteger(pid) && pid > 0 && process.kill(pid, 0)"),
      runnerSource,
    ),
    /processGroupAlive/u,
    'checking only the leader pid must turn the fail-fast guard red',
  )
  assert.throws(
    () => assertFailFastGroupLivenessWiring(
      processSource,
      runnerSource.replace('return entry.timedOut || entry.interrupted', 'return entry.timedOut'),
    ),
    /interrupted/u,
    'dropping the interrupted fallback path must turn the guard red',
  )
})

test('timeoutKillGraceMs is explicit, validated, and otherwise derived from the gate cleanup budget', async () => {
  const source = readFileSync(resolve(root, 'tools/gates/scheduler.mjs'), 'utf8')
  const processSource = readFileSync(resolve(root, 'tools/gates/process.mjs'), 'utf8')
  assert.doesNotMatch(source, /CLEANUP_KILL_GRACE_MS/u)
  assert.match(processSource, /return budget \+ CLEANUP_GRACE_MARGIN_MS/u)
  assert.doesNotMatch(source, /options\.timeoutKillGraceMs \?\? options\.killGraceMs/u)
  const graph = graphOf([gate('only')], { quick: ['only'] })
  await assert.rejects(
    runGates({ graph, mode: 'quick', cwd: repo, base: 'HEAD', timeoutKillGraceMs: 0 }),
    /timeoutKillGraceMs must be a positive integer/u,
  )
  await assert.rejects(
    runGates({ graph, mode: 'quick', cwd: repo, base: 'HEAD', timeoutKillGraceMs: 1.5 }),
    /timeoutKillGraceMs must be a positive integer/u,
  )
})

test('a SIGTERM-ignoring gate group is killed with SIGKILL after the grace', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-timeout-kill-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('stubborn-gate.mjs', STUBBORN_GATE)
  let grandchildPid
  try {
    const graph = graphOf([
      gate('stubborn', { args: [script], timeoutMs: 200, env: { PID_FILE: pidFile } }),
    ], { quick: ['stubborn'] })
    const logs = []
    const result = await runGates({
      graph,
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      failFast: false,
      timeoutKillGraceMs: 120,
      env: cleanEnv({ PID_FILE: pidFile }),
      log: (line) => logs.push(line),
    })
    grandchildPid = await readPidFile(pidFile, 'grandchild PID')
    assert.equal(result.exitCode, 1)
    const stubborn = result.ledger.gates.find((entry) => entry.id === 'stubborn')
    assert.equal(stubborn.state, 'failed')
    assert.equal(stubborn.skipReason, 'timeout after 200ms')
    assert.equal(stubborn.signal, 'SIGKILL')
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived SIGKILL`)
    const text = logs.join('\n')
    assert.ok(text.includes('stubborn-before-timeout'), 'cached output from before the timeout was lost')
    assert.match(text, /^FAIL stubborn \d+ms \(timeout after 200ms; signal SIGKILL\)$/mu)
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('fail-fast waits the shared cleanup grace for a gate whose cleanup takes longer than 500ms', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-failfast-grace-'))
  const pidFile = join(dir, 'host.pid')
  const script = await fixture('failfast-slow-cleanup.mjs', FAILFAST_SLOW_CLEANUP_GATE)
  let hostPid
  try {
    const graph = graphOf([
      gate('slow-cleanup', { args: [script], env: { PID_FILE: pidFile } }),
      gate('boom', { args: ['-e', 'setTimeout(() => process.exit(1), 300)'] }),
    ], { quick: ['slow-cleanup', 'boom'] })
    const logs = []
    const result = await runGates({
      graph,
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      max: 2,
      failFast: true,
      timeoutKillGraceMs: 1_200,
      env: cleanEnv({ PID_FILE: pidFile }),
      log: (line) => logs.push(line),
    })
    hostPid = await readPidFile(pidFile, 'host PID')
    assert.equal(result.exitCode, 1)
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'slow-cleanup').state, 'skipped')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'slow-cleanup').skipReason, 'fail-fast')
    assert.equal(await waitUntilGone(hostPid), true, `detached host ${String(hostPid)} survived fail-fast with a 700ms cleanup`)
    assert.ok(logs.join('\n').includes('slow-cleanup-before-failfast'))
  } finally {
    await killFixture(pidFile, hostPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('fail-fast kills a stubborn grandchild after its leader exits and still settles', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-failfast-stdout-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('failfast-stubborn-stdout.mjs', FAILFAST_STUBBORN_STDOUT_GATE)
  let grandchildPid
  try {
    const timeoutKillGraceMs = 200
    const graph = graphOf([
      gate('slow', { args: [script], env: { PID_FILE: pidFile } }),
      gate('boom', { args: ['-e', 'setTimeout(() => process.exit(1), 300)'] }),
    ], { quick: ['slow', 'boom'] })
    const started = Date.now()
    const result = await withDeadline(
      runGates({
        graph,
        mode: 'quick',
        cwd: repo,
        base: 'HEAD',
        max: 2,
        failFast: true,
        timeoutKillGraceMs,
        timeoutExitFallbackMs: 1_000,
        env: cleanEnv({ PID_FILE: pidFile }),
      }),
      timeoutKillGraceMs + 1_000 + 3_000,
      'runner stayed blocked on a stubborn grandchild after the gate leader exited',
    )
    const elapsed = Date.now() - started
    grandchildPid = await readPidFile(pidFile, 'grandchild PID')
    assert.equal(result.exitCode, 1)
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'slow').state, 'skipped')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'slow').skipReason, 'fail-fast')
    assert.ok(elapsed < 4_000, `runner took ${String(elapsed)}ms after fail-fast`)
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived fail-fast SIGKILL`)
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a timed-out gate whose heavy-lock wrapper holds the lock still releases it', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-timeout-lock-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('locked-gate.mjs', SPAWNING_GATE)
  let grandchildPid
  try {
    const graph = graphOf([
      gate('locked', {
        args: [lockScript, '--', node, script],
        timeoutMs: 400,
        env: { PID_FILE: pidFile },
      }),
    ], { quick: ['locked'] })
    const result = await runGates({
      graph,
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      failFast: false,
      timeoutKillGraceMs: 100,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath, PID_FILE: pidFile }),
    })
    grandchildPid = await readPidFile(pidFile, 'grandchild PID')
    assert.equal(result.exitCode, 1)
    const locked = result.ledger.gates.find((entry) => entry.id === 'locked')
    assert.equal(locked.state, 'failed')
    assert.equal(locked.skipReason, 'timeout after 400ms')
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived the timeout`)
    assert.equal(existsSync(lockPath), false, 'the machine lock outlived the timed-out host gate')
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

/** Resolve when a child closes, or kill it after the bound. */
function waitChildClose(child, timeoutMs = 10_000) {
  return new Promise((resolveClose, rejectClose) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectClose(new Error('child did not exit within its bound'))
    }, timeoutMs)
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolveClose({ code, signal })
    })
  })
}

test('SIGTERM to the runner terminates running gate groups and releases the machine lock', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-runner-signal-'))
  const pidFile = join(dir, 'grandchild.pid')
  const lockPath = join(dir, 'heavy.lock')
  const script = await fixture('signal-runner-gate.mjs', STUBBORN_GATE)
  const runnerUrl = new URL('../../tools/gates/scheduler.mjs', import.meta.url).href
  const childScript = join(dir, 'signal-runner.mjs')
  await writeFile(childScript, `
import { runGates } from ${JSON.stringify(runnerUrl)}

const gate = {
  id: 'locked',
  label: 'locked',
  command: process.execPath,
  args: [${JSON.stringify(lockScript)}, '--', process.execPath, ${JSON.stringify(script)}],
  env: {},
  needs: [],
  after: [],
  resource: 'host',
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
  summary: 'gate',
  prepare: null,
  hostRole: null,
  timeoutMs: null,
}
const graph = { gates: [gate], modes: { quick: ['locked'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
const env = { ...process.env, DSH_HEAVY_LOCK: process.env.LOCK_PATH, PID_FILE: process.env.PID_FILE }
delete env.DSH_HEAVY_LOCK_HELD
delete env.GITHUB_STEP_SUMMARY
const result = await runGates({
  graph,
  mode: 'quick',
  cwd: process.env.REPO,
  base: 'HEAD',
  failFast: true,
  timeoutKillGraceMs: 600,
  env,
  log: (line) => console.error(line),
})
process.exitCode = result.exitCode
`, 'utf8')
  const child = spawn(process.execPath, [childScript], {
    cwd: repo,
    env: { ...process.env, REPO: repo, PID_FILE: pidFile, LOCK_PATH: lockPath },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  let grandchildPid
  try {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && !(existsSync(pidFile) && existsSync(lockPath))) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50))
    }
    assert.equal(existsSync(pidFile), true, `gate did not start: ${stderr}`)
    assert.equal(existsSync(lockPath), true, `machine lock was not taken: ${stderr}`)
    child.kill('SIGTERM')
    await new Promise((resolveWait) => setTimeout(resolveWait, 150))
    child.kill('SIGTERM')
    const result = await waitChildClose(child)
    assert.equal(result.code, 1, `expected runner exit 1, got code=${String(result.code)} signal=${String(result.signal)}`)
    assert.match(stderr, /SIGNAL SIGTERM: terminating running gates/u)
    assert.match(stderr, /SIGNAL SIGTERM: cleanup already in progress/u)
    assert.match(stderr, /SKIP locked \(signal\)/u)
    grandchildPid = await readPidFile(pidFile, 'grandchild PID')
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived runner SIGTERM`)
    assert.equal(existsSync(lockPath), false, 'the machine lock survived runner SIGTERM')
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

async function waitForFileState(path, present, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && existsSync(path) !== present) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return existsSync(path) === present
}

async function waitForLockText(path, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, 'utf8')
      if (text.trim() !== '') return text
    } catch {
      // The holder has not written the lock file yet.
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error(`holder did not write a lock record at ${path}`)
}

function killSpawned(child) {
  if (child === undefined || child.pid === undefined) return
  const pid = assertSafePid(child.pid, 'spawned child PID')
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  try { process.kill(-pid, 'SIGKILL') } catch { /* group already exited */ }
  try { process.kill(pid, 'SIGKILL') } catch { /* process already exited */ }
}

function waitForGatesReady(child, timeoutMs = 5_000) {
  return new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      cleanup()
      rejectReady(new Error('timed out waiting for the runner ready signal'))
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      child.off('message', onMessage)
      child.off('exit', onExit)
    }
    const onMessage = (message) => {
      if (message === 'gates-ready') {
        cleanup()
        resolveReady()
        return
      }
      if (message === 'gates-ready-missing-sigterm') {
        cleanup()
        rejectReady(new Error('runner reported ready before the SIGTERM handler was installed'))
      }
    }
    const onExit = (code, signal) => {
      cleanup()
      rejectReady(new Error(`runner exited before ready (code=${String(code)}, signal=${String(signal)})`))
    }
    child.on('message', onMessage)
    child.once('exit', onExit)
  })
}

function lockWaitRunnerSource(runnerUrl) {
  return `
import { runGates } from ${JSON.stringify(runnerUrl)}
const installOn = process.on.bind(process)
process.on = (event, listener) => {
  if (process.env.DROP_SIGTERM === '1' && event === 'SIGTERM') return process
  return installOn(event, listener)
}
const gate = {
  id: 'locked', label: 'locked', command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
  env: {}, needs: [], after: [], resource: 'host', exclusive: false, reach: [], inputs: [], reuse: 'never',
  requiresBuild: false, shards: 0, allowFailure: false, testGate: false, retries: 0, retryReason: null,
  releaseLane: null, base: 'none', cleanupBudgetMs: 15_000, summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
}
const graph = { gates: [gate], modes: { quick: ['locked'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
const env = { ...process.env, DSH_HEAVY_LOCK: process.env.LOCK_PATH }
delete env.DSH_HEAVY_LOCK_HELD
delete env.GITHUB_STEP_SUMMARY
const result = await runGates({
  graph,
  mode: 'quick',
  cwd: process.env.REPO,
  base: 'HEAD',
  lockWaitSeconds: 3600,
  ledgerDir: process.env.LEDGER_DIR,
  env,
  log: (line) => console.error(line),
  onReady: () => {
    if (typeof process.send !== 'function') return
    const ready = process.listenerCount('SIGINT') > 0 && process.listenerCount('SIGTERM') > 0
    process.send(ready ? 'gates-ready' : 'gates-ready-missing-sigterm')
  },
})
process.exitCode = result.exitCode
`
}

test('SIGTERM while waiting for the machine lock cancels the waiter and exits promptly', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-lock-wait-signal-'))
  const lockPath = join(dir, 'heavy.lock')
  const runnerUrl = new URL('../../tools/gates/scheduler.mjs', import.meta.url).href
  const childScript = join(dir, 'lock-wait-runner.mjs')
  await writeFile(childScript, lockWaitRunnerSource(runnerUrl), 'utf8')
  const holder = spawn(
    process.execPath,
    [lockScript, '--wait', '5', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    { cwd: repo, env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }), stdio: 'ignore', detached: true },
  )
  let runner
  try {
    assert.equal(await waitForFileState(lockPath, true), true, 'the holder did not acquire the machine lock')
    const ledgerDir = join(dir, 'ledgers')
    runner = spawn(process.execPath, [childScript], {
      cwd: repo,
      env: cleanEnv({ REPO: repo, LOCK_PATH: lockPath, LEDGER_DIR: ledgerDir }),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      detached: true,
    })
    let stderr = ''
    runner.stderr.on('data', (chunk) => { stderr += String(chunk) })
    await waitForGatesReady(runner)
    const started = Date.now()
    runner.kill('SIGTERM')
    const runnerExit = await waitChildClose(runner, 5_000)
    const elapsed = Date.now() - started
    assert.equal(runnerExit.code, 1, `expected runner exit 1, got code=${String(runnerExit.code)} signal=${String(runnerExit.signal)}; stderr=${stderr}`)
    assert.doesNotMatch(stderr, /ReferenceError|LOCK_CANCEL_GRACE_MS/u, `runner crashed while cancelling the lock waiter: ${stderr}`)
    assert.ok(elapsed < 3_000, `runner took ${String(elapsed)}ms to exit while waiting for the lock`)
    const ledgerNames = existsSync(ledgerDir) ? readdirSync(ledgerDir).filter((name) => name.endsWith('.json')) : []
    assert.equal(ledgerNames.length, 1, `runner did not write a ledger after cancelling the lock wait: ${ledgerNames.join(', ')}`)
    const ledger = JSON.parse(readFileSync(join(ledgerDir, ledgerNames[0]), 'utf8'))
    assert.equal(ledger.gates.find((entry) => entry.id === 'locked').state, 'skipped')
    assert.equal(ledger.gates.find((entry) => entry.id === 'locked').skipReason, 'signal')
    assert.equal(existsSync(lockPath), true, 'the runner removed the other process lock')
    holder.kill('SIGTERM')
    await waitChildClose(holder, 5_000)
    assert.equal(await waitForFileState(lockPath, false, 3_000), true, 'the machine lock survived after the holder exited')
  } finally {
    killSpawned(runner)
    killSpawned(holder)
    await rm(dir, { recursive: true, force: true })
  }
})

function lockSpawnFailureRunnerSource(runnerUrl) {
  return `
import { runGates } from ${JSON.stringify(runnerUrl)}
process.execPath = '/nonexistent/node-for-lock-spawn'
const gate = {
  id: 'locked', label: 'locked', command: 'node', args: ['-e', ''],
  env: {}, needs: [], after: [], resource: 'host', exclusive: false, reach: [], inputs: [], reuse: 'never',
  requiresBuild: false, shards: 0, allowFailure: false, testGate: false, retries: 0, retryReason: null,
  releaseLane: null, base: 'none', cleanupBudgetMs: 15_000, summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
}
const graph = { gates: [gate], modes: { quick: ['locked'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
const env = { ...process.env, DSH_HEAVY_LOCK: process.env.LOCK_PATH }
delete env.DSH_HEAVY_LOCK_HELD
delete env.GITHUB_STEP_SUMMARY
const result = await runGates({
  graph,
  mode: 'quick',
  cwd: process.env.REPO,
  base: 'HEAD',
  ledgerDir: process.env.LEDGER_DIR,
  lockWaitSeconds: 2,
  env,
  log: (line) => console.error(line),
  onReady: () => {
    if (typeof process.send === 'function') process.send('gates-ready')
  },
})
process.exitCode = result.exitCode
`
}

test('a lock waiter that cannot spawn reports ready, exits failed, and writes a failed ledger', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-lock-spawn-error-'))
  const runnerUrl = new URL('../../tools/gates/scheduler.mjs', import.meta.url).href
  const childScript = join(dir, 'lock-spawn-error-runner.mjs')
  await writeFile(childScript, lockSpawnFailureRunnerSource(runnerUrl), 'utf8')
  const ledgerDir = join(dir, 'ledgers')
  let runner
  try {
    runner = spawn(process.execPath, [childScript], {
      cwd: repo,
      env: cleanEnv({ REPO: repo, LOCK_PATH: join(dir, 'heavy.lock'), LEDGER_DIR: ledgerDir }),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      detached: true,
    })
    let stderr = ''
    runner.stderr.on('data', (chunk) => { stderr += String(chunk) })
    await waitForGatesReady(runner)
    const runnerExit = await waitChildClose(runner, 5_000)
    assert.equal(runnerExit.code, 1, `expected runner exit 1, got code=${String(runnerExit.code)} signal=${String(runnerExit.signal)}; stderr=${stderr}`)
    const ledgerNames = existsSync(ledgerDir) ? readdirSync(ledgerDir).filter((name) => name.endsWith('.json')) : []
    assert.equal(ledgerNames.length, 1, `runner did not write a failed ledger: ${ledgerNames.join(', ')}`)
    const ledger = JSON.parse(readFileSync(join(ledgerDir, ledgerNames[0]), 'utf8'))
    assert.equal(ledger.summary.verdict, 'failed')
    assert.match(ledger.abortReason ?? '', /cannot make progress|ENOENT|spawn/u)
    const locked = ledger.gates.find((entry) => entry.id === 'locked')
    assert.equal(locked.state, 'skipped')
    assert.match(locked.skipReason, /abort:/u)
  } finally {
    killSpawned(runner)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a runner that only registers SIGINT never reports gates-ready', { timeout: 10_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-lock-wait-missing-sigterm-'))
  const lockPath = join(dir, 'heavy.lock')
  const runnerUrl = new URL('../../tools/gates/scheduler.mjs', import.meta.url).href
  const childScript = join(dir, 'lock-wait-runner.mjs')
  await writeFile(childScript, lockWaitRunnerSource(runnerUrl), 'utf8')
  const holder = spawn(
    process.execPath,
    [lockScript, '--wait', '5', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    { cwd: repo, env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }), stdio: 'ignore', detached: true },
  )
  let runner
  try {
    assert.equal(await waitForFileState(lockPath, true), true, 'the holder did not acquire the machine lock')
    runner = spawn(process.execPath, [childScript], {
      cwd: repo,
      env: cleanEnv({ REPO: repo, LOCK_PATH: lockPath, LEDGER_DIR: join(dir, 'ledgers'), DROP_SIGTERM: '1' }),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: true,
    })
    await assert.rejects(waitForGatesReady(runner), /SIGTERM/u)
  } finally {
    killSpawned(runner)
    killSpawned(holder)
    await rm(dir, { recursive: true, force: true })
  }
})

/** A live gate that owns a child and grandchild and can delete a selected input. */
const LIVE_TREE_GATE = `
import { spawn } from 'node:child_process'
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs'
const publishPid = (path, value) => { const tmp = path + '.tmp-' + String(process.pid); writeFileSync(tmp, String(value)); renameSync(tmp, path) }
const child = spawn(process.execPath, ['-e', "const { spawn } = require('node:child_process'); const { renameSync, writeFileSync } = require('node:fs'); const g = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 15000)'], { stdio: 'ignore' }); const tmp = process.env.GRANDCHILD_PID + '.tmp-' + String(process.pid); writeFileSync(tmp, String(g.pid)); renameSync(tmp, process.env.GRANDCHILD_PID); setTimeout(() => process.exit(0), 15000)"], { stdio: 'ignore', env: process.env })
publishPid(process.env.CHILD_PID, child.pid)
const whenGrandchildPublished = (run) => {
  if (process.env.GRANDCHILD_PID === undefined) return
  const timer = setInterval(() => {
    if (!existsSync(process.env.GRANDCHILD_PID)) return
    clearInterval(timer)
    run()
  }, 10)
}
// Abort triggers wait until both leaf PIDs are published, so a trigger cannot kill the parent before its grandchild is observable.
if (process.env.DELETE_INPUT !== undefined) whenGrandchildPublished(() => {
  rmSync(process.env.DELETE_INPUT, { force: true })
  if (process.env.DELETED_MARKER !== undefined) writeFileSync(process.env.DELETED_MARKER, 'deleted')
})
if (process.env.SAY_AFTER_MS !== undefined) {
  whenGrandchildPublished(() => setTimeout(() => console.log('live-output'), Number(process.env.SAY_AFTER_MS)))
}
setTimeout(() => process.exit(0), 15000)
`

async function abortRepo(name) {
  const cwd = await mkdtemp(join(tmpdir(), `gate-abort-${name}-`))
  await mkdir(join(cwd, 'inputs'), { recursive: true })
  await writeFile(join(cwd, '.gitignore'), '.dsh-cowork/\nlib/\n')
  await writeFile(join(cwd, 'README.md'), '# fixture repository\n')
  await writeFile(join(cwd, 'inputs/reuse.txt'), 'one\n')
  await exec('git', ['init', '-q', '-b', 'main'], { cwd })
  await exec('git', ['add', '-A'], { cwd })
  await exec('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd })
  return cwd
}

async function readLeafPids(childFile, grandchildFile) {
  return {
    childPid: await readPidFile(childFile, 'child PID'),
    grandchildPid: await readPidFile(grandchildFile, 'grandchild PID'),
  }
}

async function killLiveFixture(childPid, grandchildPid) {
  for (const pid of [grandchildPid, childPid]) {
    if (pid !== undefined) await killIfAlive(pid)
  }
}

const REUSE_VERSIONS = Object.freeze({ nodeVersion: 'v-fixture', dshVersion: 'dsh-fixture', modelVersion: null })

test('a reuse-input read error aborts the run, drains a live gate group, releases the lock, and writes a failed ledger', { timeout: 20_000 }, async () => {
  const cwd = await abortRepo('reuse-error')
  const lockDir = await mkdtemp(join(tmpdir(), 'gate-abort-reuse-lock-'))
  const lockPath = join(lockDir, 'heavy.lock')
  const pidDir = await mkdtemp(join(tmpdir(), 'gate-abort-reuse-pid-'))
  const childFile = join(pidDir, 'child.pid')
  const grandchildFile = join(pidDir, 'grandchild.pid')
  const deletedMarker = join(pidDir, 'deleted.marker')
  const prereqScript = `const fs = require('node:fs'); let tries = 0; const timer = setInterval(() => { if (fs.existsSync(process.env.DELETED_MARKER)) { clearInterval(timer); process.exit(0) } if (++tries > 1000) { clearInterval(timer); process.exit(1) } }, 10)`
  const script = await fixture('abort-live-reuse.mjs', LIVE_TREE_GATE)
  let childPid
  let grandchildPid
  try {
    const graph = graphOf([
      gate('live-synthetic', {
        resource: 'live',
        args: [script],
        env: { CHILD_PID: childFile, GRANDCHILD_PID: grandchildFile, DELETE_INPUT: join(cwd, 'inputs/reuse.txt'), DELETED_MARKER: deletedMarker },
        cleanupBudgetMs: 1_000,
      }),
      gate('prereq', { args: ['-e', prereqScript], env: { DELETED_MARKER: deletedMarker } }),
      gate('check-typescript', { needs: ['prereq'], inputs: ['inputs/**'], reuse: 'inputs' }),
    ], { record: ['live-synthetic', 'prereq', 'check-typescript'] })
    const logs = []
    const result = await runGates({
      graph,
      mode: 'record',
      cwd,
      base: 'HEAD',
      failFast: true,
      reuse: true,
      versions: REUSE_VERSIONS,
      timeoutKillGraceMs: 150,
      timeoutExitFallbackMs: 150,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath, CHILD_PID: childFile, GRANDCHILD_PID: grandchildFile, DELETE_INPUT: join(cwd, 'inputs/reuse.txt') }),
      log: (line) => logs.push(line),
      errorLog: (line) => logs.push(line),
    })
    ;({ childPid, grandchildPid } = await readLeafPids(childFile, grandchildFile))
    assert.equal(result.exitCode, 1)
    const ledger = JSON.parse(await readFile(result.ledgerPath, 'utf8'))
    assert.equal(ledger.summary.verdict, 'failed')
    assert.match(ledger.abortReason, /inputs\/reuse\.txt/u)
    const byId = new Map(ledger.gates.map((entry) => [entry.id, entry]))
    assert.equal(byId.get('check-typescript').state, 'failed')
    assert.match(byId.get('check-typescript').skipReason, /inputs\/reuse\.txt/u)
    assert.equal(byId.get('live-synthetic').state, 'skipped')
    assert.match(byId.get('live-synthetic').skipReason, /abort:/u)
    assert.equal(await waitUntilGone(childPid), true, `child ${String(childPid)} survived the abort`)
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived the abort`)
    assert.equal(existsSync(lockPath), false, 'the machine lock outlived the aborted run')
    assert.ok(logs.join('\n').includes('FAILED'), 'the abort path did not print the failed summary')
    const next = await runGates({
      graph: graphOf([gate('next', { resource: 'host' })], { quick: ['next'] }),
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      lockWaitSeconds: 2,
      timeoutKillGraceMs: 150,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: () => {},
    })
    assert.equal(next.exitCode, 0, 'the second runner could not take the released lock')
    assert.equal(existsSync(lockPath), false)
  } finally {
    await killLiveFixture(childPid, grandchildPid)
    await rm(cwd, { recursive: true, force: true })
    await rm(lockDir, { recursive: true, force: true })
    await rm(pidDir, { recursive: true, force: true })
  }
})

test('a gate log write error aborts the run, drains the live gate group, releases the lock, and writes a failed ledger', { timeout: 20_000 }, async () => {
  const cwd = await abortRepo('log-error')
  const lockDir = await mkdtemp(join(tmpdir(), 'gate-abort-log-lock-'))
  const lockPath = join(lockDir, 'heavy.lock')
  const pidDir = await mkdtemp(join(tmpdir(), 'gate-abort-log-pid-'))
  const childFile = join(pidDir, 'child.pid')
  const grandchildFile = join(pidDir, 'grandchild.pid')
  const ledgerDir = join(pidDir, 'ledgers')
  const runId = 'run-log-error'
  const script = await fixture('abort-live-log.mjs', LIVE_TREE_GATE)
  let childPid
  let grandchildPid
  try {
    await mkdir(join(ledgerDir, runId, 'live-synthetic.log'), { recursive: true })
    const graph = graphOf([
      gate('live-synthetic', {
        resource: 'live',
        args: [script],
        env: { CHILD_PID: childFile, GRANDCHILD_PID: grandchildFile, SAY_AFTER_MS: '80' },
        cleanupBudgetMs: 1_000,
      }),
    ], { quick: ['live-synthetic'] })
    const logs = []
    const result = await runGates({
      graph,
      mode: 'quick',
      cwd,
      base: 'HEAD',
      runId,
      ledgerDir,
      failFast: true,
      timeoutKillGraceMs: 150,
      timeoutExitFallbackMs: 150,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath, CHILD_PID: childFile, GRANDCHILD_PID: grandchildFile, SAY_AFTER_MS: '80' }),
      log: (line) => logs.push(line),
      errorLog: (line) => logs.push(line),
    })
    ;({ childPid, grandchildPid } = await readLeafPids(childFile, grandchildFile))
    assert.equal(result.exitCode, 1)
    const ledger = JSON.parse(await readFile(result.ledgerPath, 'utf8'))
    assert.equal(ledger.summary.verdict, 'failed')
    assert.match(ledger.abortReason, /live-synthetic.*log/u)
    const entry = ledger.gates.find((item) => item.id === 'live-synthetic')
    assert.equal(entry.state, 'failed')
    assert.match(entry.skipReason, /log/u)
    assert.equal(await waitUntilGone(childPid), true, `child ${String(childPid)} survived the log error abort`)
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived the log error abort`)
    assert.equal(existsSync(lockPath), false, 'the machine lock outlived the aborted run')
    assert.ok(logs.join('\n').includes('FAILED'), 'the abort path did not print the failed summary')
    const next = await runGates({
      graph: graphOf([gate('next', { resource: 'host' })], { quick: ['next'] }),
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      lockWaitSeconds: 2,
      timeoutKillGraceMs: 150,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: () => {},
    })
    assert.equal(next.exitCode, 0, 'the second runner could not take the released lock')
  } finally {
    await killLiveFixture(childPid, grandchildPid)
    await rm(cwd, { recursive: true, force: true })
    await rm(lockDir, { recursive: true, force: true })
    await rm(pidDir, { recursive: true, force: true })
  }
})

test('the same abort while waiting for the machine lock cancels and joins the waiter without touching the holder lock', { timeout: 20_000 }, async () => {
  const cwd = await abortRepo('lock-wait')
  const lockDir = await mkdtemp(join(tmpdir(), 'gate-abort-wait-lock-'))
  const lockPath = join(lockDir, 'heavy.lock')
  const pidDir = await mkdtemp(join(tmpdir(), 'gate-abort-wait-pid-'))
  const childFile = join(pidDir, 'child.pid')
  const grandchildFile = join(pidDir, 'grandchild.pid')
  const ledgerDir = join(pidDir, 'ledgers')
  const runId = 'run-lock-wait-abort'
  const script = await fixture('abort-lock-wait.mjs', LIVE_TREE_GATE)
  const holder = spawn(
    process.execPath,
    [lockScript, '--wait', '5', '--', process.execPath, '-e', 'setInterval(() => {}, 1000)'],
    { cwd: repo, env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }), stdio: 'ignore', detached: true },
  )
  let childPid
  let grandchildPid
  try {
    assert.equal(await waitForFileState(lockPath, true), true, 'the holder did not acquire the machine lock')
    const holderText = await waitForLockText(lockPath)
    await mkdir(join(ledgerDir, runId, 'no-lock.log'), { recursive: true })
    const graph = graphOf([
      gate('waiting-lock', { resource: 'host' }),
      gate('no-lock', {
        args: [script],
        env: { CHILD_PID: childFile, GRANDCHILD_PID: grandchildFile, SAY_AFTER_MS: '80' },
        cleanupBudgetMs: 1_000,
      }),
    ], { quick: ['waiting-lock', 'no-lock'] })
    const logs = []
    const result = await runGates({
      graph,
      mode: 'quick',
      cwd,
      base: 'HEAD',
      runId,
      ledgerDir,
      failFast: true,
      lockWaitSeconds: 3600,
      timeoutKillGraceMs: 150,
      timeoutExitFallbackMs: 150,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath, CHILD_PID: childFile, GRANDCHILD_PID: grandchildFile, SAY_AFTER_MS: '80' }),
      log: (line) => logs.push(line),
      errorLog: (line) => logs.push(line),
    })
    ;({ childPid, grandchildPid } = await readLeafPids(childFile, grandchildFile))
    assert.equal(result.exitCode, 1)
    const ledger = JSON.parse(await readFile(result.ledgerPath, 'utf8'))
    assert.equal(ledger.summary.verdict, 'failed')
    assert.match(ledger.abortReason, /no-lock.*log/u)
    const byId = new Map(ledger.gates.map((entry) => [entry.id, entry]))
    assert.equal(byId.get('no-lock').state, 'failed')
    assert.equal(byId.get('waiting-lock').state, 'skipped')
    assert.match(byId.get('waiting-lock').skipReason, /abort:/u)
    assert.equal(await waitUntilGone(childPid), true)
    assert.equal(await waitUntilGone(grandchildPid), true)
    assert.equal(existsSync(lockPath), true, 'the aborted waiter removed the live holder lock')
    assert.equal(readFileSync(lockPath, 'utf8'), holderText, 'the aborted waiter rewrote the live holder lock')
    holder.kill('SIGTERM')
    await waitChildClose(holder, 5_000)
    assert.equal(await waitForFileState(lockPath, false, 3_000), true, 'the holder lock survived its exit')
    const next = await runGates({
      graph: graphOf([gate('next', { resource: 'host' })], { quick: ['next'] }),
      mode: 'quick',
      cwd: repo,
      base: 'HEAD',
      lockWaitSeconds: 2,
      timeoutKillGraceMs: 150,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: () => {},
    })
    assert.equal(next.exitCode, 0, 'the next runner could not take the lock after the cancelled waiter joined')
  } finally {
    await killLiveFixture(childPid, grandchildPid)
    killSpawned(holder)
    await rm(cwd, { recursive: true, force: true })
    await rm(lockDir, { recursive: true, force: true })
    await rm(pidDir, { recursive: true, force: true })
  }
})
