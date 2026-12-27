import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createProcessTree } from '../../tools/gates/process-tree.mjs'
import { finalizeRun } from '../../tools/gates/finalize.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'

/**
 * Runner signal handling, normal-exit residual cleanup, process-tree safety
 * rules, and ledger finalization after a late signal.
 */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const exec = promisify(execFile)
const node = process.execPath
const lockScript = resolve(root, 'scripts/dev/heavy-lock.mjs')
let repo
let fixtures

before(async () => {
  repo = await mkdtemp(join(tmpdir(), 'gate-signals-repo-'))
  fixtures = await mkdtemp(join(tmpdir(), 'gate-signals-fixtures-'))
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
    id, label: id, command: node, args: ['-e', ''], env: {}, needs: [], after: [],
    resource: null, exclusive: false, reach: [], inputs: [], reuse: 'never',
    requiresBuild: false, shards: 0, allowFailure: false, testGate: false, retries: 0,
    retryReason: null, releaseLane: null, base: 'none', cleanupBudgetMs: 15_000,
    summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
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

function assertSafePid(pid, label = 'fixture PID') {
  assert.ok(Number.isSafeInteger(pid) && pid > 1, `${label} ${String(pid)} must be a safe positive pid`)
  assert.ok(pid !== process.pid, `${label} ${String(pid)} must not be the test process pid`)
  assert.ok(pid !== process.ppid, `${label} ${String(pid)} must not be the test parent pid`)
  return pid
}

async function readPidFile(path, label = 'PID') {
  return assertSafePid(Number((await readFile(path, 'utf8')).trim()), label)
}

async function readOptionalPidFile(path, label = 'PID') {
  try { return await readPidFile(path, label) } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

async function waitUntilGone(pid, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error?.code === 'ESRCH' || error?.code === 'EPERM') return true
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  try { process.kill(pid, 0) } catch { return true }
  return false
}

async function killFixture(pidFile, childPid) {
  const gatePid = await readOptionalPidFile(`${pidFile}.gate`, 'fixture gate PID')
  for (const pid of [gatePid, childPid]) {
    if (pid === undefined) continue
    try { process.kill(assertSafePid(pid), 'SIGKILL') } catch { /* already exited */ }
  }
}

async function cleanupRunner(dir, runner, pid) {
  if (runner.child.exitCode === null && runner.child.signalCode === null) runner.child.kill('SIGKILL')
  await killFixture(runner.pidFile, pid)
  await rm(dir, { recursive: true, force: true })
}

async function withDeadline(promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) }),
  ]).finally(() => clearTimeout(timer))
}

async function waitChildClose(child, timeoutMs = 8_000) {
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

function rowsFromPidFile(pidFile, detachedChild) {
  try {
    const gatePid = Number(readFileSync(`${pidFile}.gate`, 'utf8').trim())
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    if (!Number.isSafeInteger(gatePid) || gatePid <= 1 || !Number.isSafeInteger(childPid) || childPid <= 1) return []
    return [
      { pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' },
      { pid: gatePid, ppid: process.pid, pgid: gatePid, stat: 'S', startTime: 'fixture-leader' },
      { pid: childPid, ppid: gatePid, pgid: detachedChild === '1' ? childPid : gatePid, stat: 'S', startTime: 'fixture-child' },
    ]
  } catch {
    return []
  }
}

function pidFileTreeOptions(pidFile, detachedChild = '0', pollMs = 20) {
  return {
    pollMs,
    enumerate: async () => rowsFromPidFile(pidFile, detachedChild),
    enumerateSync: () => rowsFromPidFile(pidFile, detachedChild),
  }
}

function runnerSource(runnerUrl, extra = {}) {
  return `
import { existsSync, readFileSync } from 'node:fs'
import { runGates } from ${JSON.stringify(runnerUrl)}

const detachedChild = process.env.DETACHED_CHILD ?? '0'
function rows() {
  try {
    const gatePid = Number(readFileSync(process.env.PID_FILE + '.gate', 'utf8').trim())
    const childPid = Number(readFileSync(process.env.PID_FILE, 'utf8').trim())
    if (!Number.isSafeInteger(gatePid) || gatePid <= 1 || !Number.isSafeInteger(childPid) || childPid <= 1) return []
    return [
      { pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' },
      { pid: gatePid, ppid: process.pid, pgid: gatePid, stat: 'S', startTime: 'fixture-leader' },
      { pid: childPid, ppid: gatePid, pgid: detachedChild === '1' ? childPid : gatePid, stat: 'S', startTime: 'fixture-child' },
    ]
  } catch {
    return []
  }
}
const gate = {
  id: 'g', label: 'g', command: process.execPath,
  args: JSON.parse(process.env.GATE_ARGS),
  env: {}, needs: [], after: [],
  resource: process.env.GATE_RESOURCE || null,
  exclusive: false, reach: [], inputs: [], reuse: 'never', requiresBuild: false,
  shards: 0, allowFailure: false, testGate: false, retries: 0, retryReason: null,
  releaseLane: null, base: 'none', cleanupBudgetMs: 15_000, summary: 'gate',
  prepare: null, hostRole: null,
  timeoutMs: process.env.GATE_TIMEOUT ? Number(process.env.GATE_TIMEOUT) : null,
}
const graph = { gates: [gate], modes: { quick: ['g'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
const env = { ...process.env, DSH_HEAVY_LOCK: process.env.LOCK_PATH, PID_FILE: process.env.PID_FILE }
delete env.DSH_HEAVY_LOCK_HELD
delete env.GITHUB_STEP_SUMMARY
${extra.triggerExit ? `
const triggerTimer = setInterval(() => {
  if (!existsSync(process.env.TRIGGER_FILE)) return
  clearInterval(triggerTimer)
  if (process.env.EXIT_MODE === 'throw') throw new Error('fixture uncaught failure')
  process.exit(42)
}, 20)
` : ''}
const result = await runGates({
  graph, mode: 'quick', cwd: process.env.REPO, base: 'HEAD', failFast: true,
  ledgerDir: process.env.LEDGER_DIR,
  timeoutKillGraceMs: Number(process.env.GRACE_MS ?? '600'),
  timeoutExitFallbackMs: Number(process.env.FALLBACK_MS ?? '1000'),
  processTreeOptions: { pollMs: 20, enumerate: async () => rows(), enumerateSync: () => rows() },
  env,
  log: (line) => console.error(line),
})
process.exitCode = result.exitCode
`
}

function readLedger(dir) {
  const files = readdirSync(dir).filter((name) => name.endsWith('.json'))
  assert.equal(files.length, 1, `expected one ledger, got ${files.join(', ')}`)
  return JSON.parse(readFileSync(join(dir, files[0]), 'utf8'))
}

async function runnerGateScript(dir, options) {
  if (options.gateScript !== undefined) return options.gateScript
  return fixture(`gate-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`, STUBBORN_GATE)
}

function runnerPaths(dir) {
  return {
    pidFile: join(dir, 'grandchild.pid'),
    lockPath: join(dir, 'heavy.lock'),
    ledgerDir: join(dir, 'ledgers'),
  }
}

function runnerEnv(dir, paths, options, args) {
  return {
    REPO: repo, PID_FILE: paths.pidFile, LOCK_PATH: paths.lockPath,
    LEDGER_DIR: paths.ledgerDir, GATE_ARGS: JSON.stringify(args),
    GATE_RESOURCE: options.resource ?? 'host',
    GATE_TIMEOUT: options.timeoutMs ? String(options.timeoutMs) : '',
    GRACE_MS: String(options.graceMs ?? 600), FALLBACK_MS: String(options.fallbackMs ?? 1000),
    DETACHED_CHILD: options.detachedChild ? '1' : '0',
    TRIGGER_FILE: join(dir, 'trigger'),
    EXIT_MODE: options.exitMode ?? 'exit',
    ...(options.env ?? {}),
  }
}

async function spawnRunner(dir, options = {}) {
  const paths = runnerPaths(dir)
  const gateScript = await runnerGateScript(dir, options)
  const args = options.useWrapper ? [lockScript, '--', node, gateScript] : [gateScript]
  const runnerUrl = new URL('../../tools/gates/scheduler.mjs', import.meta.url).href
  const childScript = join(dir, 'runner.mjs')
  await writeFile(childScript, runnerSource(runnerUrl, { triggerExit: options.triggerExit }), 'utf8')
  const child = spawn(node, [childScript], {
    cwd: repo,
    env: cleanEnv(runnerEnv(dir, paths, options, args)),
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  const waiters = new Set()
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
    for (const check of waiters) check()
  })
  const waitForLog = (pattern, timeoutMs = 5_000) => new Promise((resolveLog, rejectLog) => {
    const cleanup = () => { clearTimeout(timer); waiters.delete(check) }
    const check = () => {
      if (!pattern.test(stderr)) return
      cleanup()
      resolveLog()
    }
    const timer = setTimeout(() => {
      cleanup()
      rejectLog(new Error(`runner log did not match ${String(pattern)}: ${stderr}`))
    }, timeoutMs)
    waiters.add(check)
    check()
  })
  return { child, ...paths, waitForLog, stderr: () => stderr }
}

async function waitGateStarted(pidFile, lockPath, runner, expectLock = true) {
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline && !(existsSync(pidFile) && (!expectLock || existsSync(lockPath)))) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  assert.equal(existsSync(pidFile), true, `gate did not start: ${runner.stderr()}`)
  if (expectLock) assert.equal(existsSync(lockPath), true, `machine lock was not taken: ${runner.stderr()}`)
}

function gateFixture({ message = null, ignoreTerm = false, childSource, childOptions, exitAfter = null }) {
  return `
import { spawn } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
const publishPid = (path, value) => { const tmp = path + '.tmp-' + String(process.pid); writeFileSync(tmp, String(value)); renameSync(tmp, path) }
${message === null ? '' : `console.log(${JSON.stringify(message)})`}
${ignoreTerm ? "process.on('SIGTERM', () => {})" : ''}
const child = spawn(process.execPath, ['-e', ${JSON.stringify(childSource)}], ${JSON.stringify(childOptions)})
${childOptions.detached ? 'child.unref()' : ''}
publishPid(process.env.PID_FILE, child.pid)
publishPid(process.env.PID_FILE + '.gate', process.pid)
${exitAfter === null ? 'setInterval(() => {}, 1000)' : `setTimeout(() => process.exit(0), ${String(exitAfter)})`}
`
}

const IGNORE_TERM = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
const STUBBORN_GATE = gateFixture({ message: 'stubborn-before-timeout', ignoreTerm: true, childSource: IGNORE_TERM, childOptions: { stdio: 'ignore' } })
const DETACHED_STUBBORN_GATE = gateFixture({ ignoreTerm: true, childSource: IGNORE_TERM, childOptions: { detached: true, stdio: 'ignore' } })
const NORMAL_RESIDUAL_GATE = gateFixture({ message: 'normal-residual-before-exit', childSource: IGNORE_TERM, childOptions: { stdio: 'ignore' }, exitAfter: 80 })
const NORMAL_DETACHED_PIPE_GATE = gateFixture({ message: 'normal-detached-before-exit', childSource: 'setInterval(() => {}, 1000)', childOptions: { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }, exitAfter: 180 })

test('the first SIGINT/SIGTERM/SIGHUP cleans up running gate groups, releases the lock, and writes a signal ledger', { timeout: 30_000 }, async () => {
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM']) {
    const dir = await mkdtemp(join(tmpdir(), `gate-runner-first-${signal}-`))
    const runner = await spawnRunner(dir, { useWrapper: true })
    let grandchildPid
    try {
      await waitGateStarted(runner.pidFile, runner.lockPath, runner)
      runner.child.kill(signal)
      const result = await waitChildClose(runner.child)
      assert.equal(result.code, 1, `${signal}: expected runner exit 1, got code=${String(result.code)} signal=${String(result.signal)}`)
      assert.match(runner.stderr(), new RegExp(`SIGNAL ${signal}: terminating running gates`, 'u'))
      assert.doesNotMatch(runner.stderr(), /forcing exit/u)
      const ledger = readLedger(runner.ledgerDir)
      assert.equal(ledger.summary.verdict, 'failed')
      const locked = ledger.gates.find((entry) => entry.id === 'g')
      assert.equal(locked.state, 'skipped')
      assert.equal(locked.skipReason, 'signal')
      grandchildPid = await readPidFile(runner.pidFile, 'grandchild PID')
      const gatePid = await readPidFile(`${runner.pidFile}.gate`, 'gate PID')
      assert.equal(await waitUntilGone(grandchildPid), true, `${signal}: grandchild survived`)
      assert.equal(await waitUntilGone(gatePid), true, `${signal}: gate leader survived`)
      assert.equal(existsSync(runner.lockPath), false, `${signal}: machine lock survived`)
    } finally {
      await cleanupRunner(dir, runner, grandchildPid)
    }
  }
})

test('a second signal forces exit with the signal code well before the cleanup grace', { timeout: 30_000 }, async () => {
  for (const [signal, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    const dir = await mkdtemp(join(tmpdir(), `gate-runner-second-${signal}-`))
    const runner = await spawnRunner(dir, { graceMs: 5_000, useWrapper: false })
    let grandchildPid
    try {
      await waitGateStarted(runner.pidFile, runner.lockPath, runner)
      runner.child.kill('SIGTERM')
      await runner.waitForLog(/SIGNAL SIGTERM: terminating running gates/u)
      const forcedAt = Date.now()
      runner.child.kill(signal)
      const result = await waitChildClose(runner.child, 5_000)
      const elapsed = Date.now() - forcedAt
      assert.equal(result.code, expectedCode, `${signal}: expected exit ${String(expectedCode)}, got code=${String(result.code)} signal=${String(result.signal)}`)
      assert.match(runner.stderr(), new RegExp(`SIGNAL ${signal}: forcing exit`, 'u'))
      assert.doesNotMatch(runner.stderr(), /cleanup already in progress/u)
      assert.ok(elapsed < 2_000, `${signal}: forced exit took ${String(elapsed)}ms, not clearly shorter than the 5000ms grace`)
      grandchildPid = await readPidFile(runner.pidFile, 'grandchild PID')
      const gatePid = await readPidFile(`${runner.pidFile}.gate`, 'gate PID')
      assert.equal(await waitUntilGone(grandchildPid), true, `${signal}: grandchild survived forced exit`)
      assert.equal(await waitUntilGone(gatePid), true, `${signal}: gate leader survived forced exit`)
    } finally {
      await cleanupRunner(dir, runner, grandchildPid)
    }
  }
})

test('signal cleanup reclaims a detached grandchild outside the gate group', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-runner-detached-signal-'))
  const script = await fixture('detached-signal-gate.mjs', DETACHED_STUBBORN_GATE)
  const runner = await spawnRunner(dir, { gateScript: script, useWrapper: false, resource: null, graceMs: 300, detachedChild: true })
  let grandchildPid
  try {
    await waitGateStarted(runner.pidFile, runner.lockPath, runner, false)
    runner.child.kill('SIGTERM')
    await waitChildClose(runner.child)
    grandchildPid = await readPidFile(runner.pidFile, 'detached grandchild PID')
    assert.equal(await waitUntilGone(grandchildPid), true, 'detached grandchild survived signal cleanup')
    const ledger = readLedger(runner.ledgerDir)
    assert.equal(ledger.gates.find((entry) => entry.id === 'g').state, 'skipped')
  } finally {
    await cleanupRunner(dir, runner, grandchildPid)
  }
})

test('timeout cleanup reclaims a detached grandchild outside the gate group', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-timeout-detached-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('detached-timeout-gate.mjs', DETACHED_STUBBORN_GATE)
  let grandchildPid
  try {
    const graph = graphOf([gate('g', { args: [script], timeoutMs: 250, env: { PID_FILE: pidFile } })], { quick: ['g'] })
    const logs = []
    const result = await withDeadline(runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      timeoutKillGraceMs: 150, timeoutExitFallbackMs: 500,
      processTreeOptions: pidFileTreeOptions(pidFile, '1'),
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    }), 4_000, 'runner stayed blocked after detached timeout cleanup')
    grandchildPid = await readPidFile(pidFile, 'detached grandchild PID')
    assert.equal(result.exitCode, 1)
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').state, 'failed')
    assert.equal(await waitUntilGone(grandchildPid), true, 'detached grandchild survived timeout cleanup')
    assert.match(logs.join('\n'), /^TIMEOUT g after 250ms$/mu)
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('normal exit cleans a residual same-group child before settling and logs a warning', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-normal-residual-'))
  const pidFile = join(dir, 'child.pid')
  const script = await fixture('normal-residual-gate.mjs', NORMAL_RESIDUAL_GATE)
  let childPid
  try {
    const graph = graphOf([gate('g', { args: [script], env: { PID_FILE: pidFile } })], { quick: ['g'] })
    const logs = []
    const result = await runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      timeoutKillGraceMs: 150, timeoutExitFallbackMs: 500,
      processTreeOptions: pidFileTreeOptions(pidFile, '0'),
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    })
    childPid = await readPidFile(pidFile, 'residual child PID')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').state, 'passed')
    assert.equal(await waitUntilGone(childPid), true, 'residual child survived normal-exit cleanup')
    assert.match(logs.join('\n'), /WARN g: cleaned 1 residual process group or descendant/u)
  } finally {
    await killFixture(pidFile, childPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('normal exit bounded by timeoutMs null reclaims a detached stdout-holding grandchild', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-normal-detached-pipe-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('normal-detached-pipe-gate.mjs', NORMAL_DETACHED_PIPE_GATE)
  let grandchildPid
  try {
    const graph = graphOf([gate('g', { args: [script], timeoutMs: null, env: { PID_FILE: pidFile } })], { quick: ['g'] })
    const logs = []
    const result = await withDeadline(runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      timeoutKillGraceMs: 150, timeoutExitFallbackMs: 400,
      processTreeOptions: pidFileTreeOptions(pidFile, '1', 10),
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    }), 4_000, 'runner stayed blocked on a detached grandchild holding stdout')
    grandchildPid = await readPidFile(pidFile, 'detached grandchild PID')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').state, 'passed')
    assert.equal(await waitUntilGone(grandchildPid), true, 'detached grandchild survived normal-exit cleanup')
    assert.match(logs.join('\n'), /WARN g: cleaned 1 residual process group or descendant/u)
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('first signal cleans every running gate and records both as skipped', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-runner-two-gates-'))
  const pidFileA = join(dir, 'a.pid')
  const pidFileB = join(dir, 'b.pid')
  const script = await fixture('two-gates.mjs', STUBBORN_GATE)
  const runnerScript = join(dir, 'two-runner.mjs')
  const runnerUrl = new URL('../../tools/gates/scheduler.mjs', import.meta.url).href
  await writeFile(runnerScript, `
import { runGates } from ${JSON.stringify(runnerUrl)}
const make = (id, pidFile) => ({
  id, label: id, command: process.execPath, args: [process.env.GATE_SCRIPT],
  env: { PID_FILE: pidFile }, needs: [], after: [], resource: null, exclusive: false,
  reach: [], inputs: [], reuse: 'never', requiresBuild: false, shards: 0, allowFailure: false,
  testGate: false, retries: 0, retryReason: null, releaseLane: null, base: 'none',
  cleanupBudgetMs: 15_000, summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
})
const graph = { gates: [make('a', process.env.PID_FILE_A), make('b', process.env.PID_FILE_B)], modes: { quick: ['a', 'b'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
const result = await runGates({ graph, mode: 'quick', cwd: process.env.REPO, base: 'HEAD', max: 2, failFast: false, timeoutKillGraceMs: 250, ledgerDir: process.env.LEDGER_DIR, processTreeOptions: { pollMs: 20, enumerate: async () => [], enumerateSync: () => [] }, env: { ...process.env }, log: (line) => console.error(line) })
process.exitCode = result.exitCode
`, 'utf8')
  const child = spawn(node, [runnerScript], {
    cwd: repo,
    env: cleanEnv({
      REPO: repo, GATE_SCRIPT: script, PID_FILE_A: pidFileA, PID_FILE_B: pidFileB,
      LEDGER_DIR: join(dir, 'ledgers'),
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  try {
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && !(existsSync(pidFileA) && existsSync(pidFileB))) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 25))
    }
    assert.equal(existsSync(pidFileA) && existsSync(pidFileB), true, `gates did not start: ${stderr}`)
    child.kill('SIGTERM')
    const result = await waitChildClose(child)
    assert.equal(result.code, 1, `expected runner exit 1: ${stderr}`)
    const ledger = readLedger(join(dir, 'ledgers'))
    assert.deepEqual(ledger.gates.map((entry) => [entry.id, entry.state, entry.skipReason]), [
      ['a', 'skipped', 'signal'],
      ['b', 'skipped', 'signal'],
    ])
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await killFixture(pidFileA, undefined)
    await killFixture(pidFileB, undefined)
    await rm(dir, { recursive: true, force: true })
  }
})

test('process.exit and uncaught-exception exit paths force-kill registered gate groups', { timeout: 30_000 }, async () => {
  for (const mode of ['exit', 'throw']) {
    const dir = await mkdtemp(join(tmpdir(), `gate-runner-${mode}-`))
    const runner = await spawnRunner(dir, { triggerExit: true, exitMode: mode, useWrapper: false, graceMs: 5_000 })
    let grandchildPid
    try {
      await waitGateStarted(runner.pidFile, runner.lockPath, runner)
      await writeFile(join(dir, 'trigger'), 'go')
      const result = await waitChildClose(runner.child, 5_000)
      assert.equal(result.code, mode === 'exit' ? 42 : 1, `${mode}: unexpected exit code ${String(result.code)}`)
      if (mode === 'throw') assert.match(runner.stderr(), /fixture uncaught failure/u)
      grandchildPid = await readPidFile(runner.pidFile, 'grandchild PID')
      const gatePid = await readPidFile(`${runner.pidFile}.gate`, 'gate PID')
      assert.equal(await waitUntilGone(grandchildPid), true, `${mode}: grandchild survived exit fallback`)
      assert.equal(await waitUntilGone(gatePid), true, `${mode}: gate leader survived exit fallback`)
    } finally {
      await cleanupRunner(dir, runner, grandchildPid)
    }
  }
})

test('cleanup is bounded and fails the gate when a detached grandchild cannot be confirmed gone', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-cleanup-unconfirmed-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('unconfirmed-gate.mjs', DETACHED_STUBBORN_GATE)
  let grandchildPid
  try {
    const graph = graphOf([gate('g', { args: [script], timeoutMs: 200, env: { PID_FILE: pidFile } })], { quick: ['g'] })
    const logs = []
    const started = Date.now()
    const result = await withDeadline(runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      timeoutKillGraceMs: 100, timeoutExitFallbackMs: 200,
      processTreeOptions: pidFileTreeOptions(pidFile, '1'),
      killProcess: () => {},
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    }), 3_000, 'runner did not stop at the bounded confirmation deadline')
    const elapsed = Date.now() - started
    grandchildPid = await readPidFile(pidFile, 'detached grandchild PID')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').state, 'failed')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').skipReason, 'cleanup failed')
    assert.ok(elapsed < 2_000, `cleanup wait took ${String(elapsed)}ms`)
    assert.match(logs.join('\n'), /WARN g: residual processes did not exit within 200ms/u)
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('F19: ps query failures yield no process-group id and never fall back to the test pid', () => {
  const parse = (result) => {
    const text = result?.status === 0 && typeof result.stdout === 'string' ? result.stdout.trim() : ''
    const match = /^(\d+)$/u.exec(text)
    const pgid = match ? Number(match[1]) : Number.NaN
    return Number.isSafeInteger(pgid) && pgid > 1 ? pgid : undefined
  }
  const source = readFileSync(resolve(root, 'tests/guards/gate-timeout.test.mjs'), 'utf8')
  assert.match(source, /const TEST_PGID = parseTestPgid\(spawnSync\('ps'/u)
  assert.doesNotMatch(source, /TEST_PGID\s*(\?\?|\|\|)\s*process\.pid/u)
  assert.match(source, /TEST_PGID !== undefined/u)
  assert.equal(parse(null), undefined)
  assert.equal(parse({ error: new Error('Operation not permitted') }), undefined)
  assert.equal(parse({ status: 1, stdout: '', stderr: 'denied' }), undefined)
  assert.equal(parse({ status: 0, stdout: '   \n' }), undefined)
  assert.equal(parse({ status: 0, stdout: 'not-a-number' }), undefined)
  assert.equal(parse({ status: 0, stdout: '0' }), undefined)
  assert.equal(parse({ status: 0, stdout: '1' }), undefined)
  assert.equal(parse({ status: 0, stdout: '4242\n' }), 4242)
})

test('a known descendant whose start time changed is never signalled', async () => {
  const signals = []
  let rows = [
    { pid: 900_001, ppid: 1, pgid: 900_001, stat: 'S', startTime: 'fixture-start' },
    { pid: 900_002, ppid: 900_001, pgid: 900_002, stat: 'S', startTime: 'descendant-start' },
  ]
  const tree = createProcessTree({
    enumerate: async () => rows,
    enumerateSync: () => rows,
    killProcess: (target, signal) => { signals.push([target, signal]) },
    pollMs: 50,
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  rows = [
    { pid: 900_001, ppid: 1, pgid: 900_001, stat: 'S', startTime: 'fixture-start' },
    { pid: 900_002, ppid: 900_001, pgid: 900_002, stat: 'S', startTime: 'recycled-start' },
  ]
  const signaled = await tree.signalVerifiedDescendants('g', 'SIGTERM')
  assert.equal(signaled, 0)
  assert.deepEqual(signals, [])
})

test('a failing signal on one descendant does not stop the others and is logged', async () => {
  const signals = []
  const warnings = []
  const rows = [
    { pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' },
    { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'fixture-start' },
    { pid: 900_002, ppid: 900_001, pgid: 900_002, stat: 'S', startTime: 'a' },
    { pid: 900_003, ppid: 900_001, pgid: 900_003, stat: 'S', startTime: 'b' },
  ]
  const tree = createProcessTree({
    enumerate: async () => rows,
    enumerateSync: () => rows,
    log: (line) => warnings.push(line),
    killProcess: (target, signal) => {
      if (target === -900_002) throw new Error('permission denied')
      signals.push([target, signal])
    },
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  const signaled = await tree.signalVerifiedDescendants('g', 'SIGKILL')
  assert.equal(signaled, 1)
  assert.deepEqual(signals, [[-900_003, 'SIGKILL']])
  assert.match(warnings.join('\n'), /WARN g: cannot signal pid -900002: permission denied/u)
})

test('enumeration failure during forced exit kills registered groups, logs a warning, and never uses the test pid', () => {
  const signals = []
  const warnings = []
  const tree = createProcessTree({
    enumerate: async () => [],
    enumerateSync: () => { throw new Error('ps unavailable') },
    log: (line) => warnings.push(line),
    killProcess: (target, signal) => { signals.push([target, signal]) },
  })
  tree.registerGate('g', 900_001)
  const result = tree.forceKillRegistered((target, signal) => { signals.push([target, signal]) })
  assert.equal(result.enumerationFailed, true)
  assert.deepEqual(signals, [[-900_001, 'SIGKILL']])
  assert.ok(signals.every(([target]) => target !== process.pid && target !== -process.pid))
  assert.match(warnings.join('\n'), /WARN process tree enumeration failed during forced exit: ps unavailable/u)
})

test('real ps enumeration refreshes the process tree in the current environment', async () => {
  const tree = createProcessTree({ pollMs: 50 })
  try {
    await tree.refresh()
  } finally {
    tree.stop()
  }
})

test('a signal arriving after the ledger write keeps the ledger and only changes the exit code', () => {
  const ledger = { summary: { verdict: 'passed' } }
  const ctx = { persistedLedgerResult: { ledger, ledgerPath: '/tmp/ledger.json', exitCode: 0 }, signalReceived: null }
  assert.equal(finalizeRun(ctx).exitCode, 0)
  ctx.signalReceived = 'SIGTERM'
  const late = finalizeRun(ctx)
  assert.equal(late.exitCode, 1)
  assert.equal(late.ledger, ledger)
  assert.equal(late.ledgerPath, '/tmp/ledger.json')
  assert.equal(ctx.persistedLedgerResult, late)
})
