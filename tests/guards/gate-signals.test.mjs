import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createProcessTree } from '../../tools/gates/process-tree.mjs'
import { finalizeRun } from '../../tools/gates/finalize.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { assertSafePid, killIfAlive, parseTestPgid, TEST_PGID } from '../support/fixture-process.mjs'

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
    if (TEST_PGID === undefined) {
      killIsolatedFixture(pid)
      continue
    }
    await killIfAlive(pid)
  }
}

function killIsolatedFixture(pid) {
  const safePid = assertSafePid(pid, 'fixture PID', TEST_PGID)
  try {
    process.kill(safePid, 'SIGKILL')
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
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

function livePid(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

function rowsFromPidFile(pidFile, detachedChild) {
  try {
    const gatePid = Number(readFileSync(`${pidFile}.gate`, 'utf8').trim())
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    if (!Number.isSafeInteger(gatePid) || gatePid <= 1 || !Number.isSafeInteger(childPid) || childPid <= 1) return []
    const rows = [
      { pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' },
    ]
    if (livePid(gatePid)) rows.push({ pid: gatePid, ppid: process.pid, pgid: gatePid, stat: 'S', startTime: 'fixture-leader' })
    rows.push({ pid: childPid, ppid: gatePid, pgid: detachedChild === '1' ? childPid : gatePid, stat: 'S', startTime: 'fixture-child' })
    return rows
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
    const sampled = [
      { pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' },
    ]
    let gateAlive = false
    try { process.kill(gatePid, 0); gateAlive = true } catch { /* leader exited */ }
    if (gateAlive) sampled.push({ pid: gatePid, ppid: process.pid, pgid: gatePid, stat: 'S', startTime: 'fixture-leader' })
    sampled.push({ pid: childPid, ppid: gatePid, pgid: detachedChild === '1' ? childPid : gatePid, stat: 'S', startTime: 'fixture-child' })
    return sampled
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
${extra.realProcessTree ? `
function reportSample(sampleRows) {
  try {
    const childPid = Number(readFileSync(process.env.PID_FILE, 'utf8').trim())
    if (Number.isSafeInteger(childPid) && childPid > 1 && sampleRows.some((row) => row.pid === childPid && !(typeof row.stat === 'string' && row.stat.startsWith('Z')))) {
      process.send?.({ sampled: true, childPid })
    }
  } catch { /* gate PID files are not written yet */ }
}
` : ''}
${extra.triggerExit ? `
const triggerTimer = setInterval(() => {
  if (!existsSync(process.env.TRIGGER_FILE)) return
  clearInterval(triggerTimer)
  if (process.env.EXIT_MODE === 'throw') throw new Error('fixture uncaught failure')
  process.exit(42)
}, 20)
` : ''}
const noKill = ${extra.noKill ? '() => {}' : 'undefined'}
const result = await runGates({
  graph, mode: 'quick', cwd: process.env.REPO, base: 'HEAD', failFast: true,
  ledgerDir: process.env.LEDGER_DIR,
  timeoutKillGraceMs: Number(process.env.GRACE_MS ?? '600'),
  timeoutExitFallbackMs: Number(process.env.FALLBACK_MS ?? '1000'),
  ...(noKill ? { killProcess: noKill } : {}),
  processTreeOptions: ${extra.realProcessTree ? '{ pollMs: 20, onSample: reportSample }' : `{ pollMs: 20, enumerate: async () => rows(), enumerateSync: () => rows()${extra.noKill ? ', killProcess: noKill' : ''} }`},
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
  await writeFile(childScript, runnerSource(runnerUrl, { triggerExit: options.triggerExit, realProcessTree: options.realProcessTree === true, noKill: options.noKill === true }), 'utf8')
  const child = spawn(node, [childScript], {
    cwd: repo,
    env: cleanEnv(runnerEnv(dir, paths, options, args)),
    stdio: options.ipc ? ['ignore', 'ignore', 'pipe', 'ipc'] : ['ignore', 'ignore', 'pipe'],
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

function waitForRunnerSample(runner, timeoutMs = 5_000) {
  return withDeadline(new Promise((resolveSample) => {
    const onMessage = (message) => {
      if (message?.sampled !== true) return
      runner.child.off('message', onMessage)
      resolveSample(message)
    }
    runner.child.on('message', onMessage)
  }), timeoutMs, 'runner did not report a default-ps process-tree sample')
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
const NORMAL_RESIDUAL_PIPE_GATE = gateFixture({ message: 'normal-residual-pipe-before-exit', childSource: IGNORE_TERM, childOptions: { stdio: ['ignore', 'inherit', 'inherit'] }, exitAfter: 80 })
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

test('a second signal with default ps enumeration forces exit and reclaims the detached grandchild', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-real-ps-second-'))
  const script = await fixture('real-ps-second-signal-gate.mjs', DETACHED_STUBBORN_GATE)
  const runner = await spawnRunner(dir, {
    gateScript: script, useWrapper: false, resource: '', graceMs: 5_000,
    detachedChild: true, realProcessTree: true, ipc: true,
  })
  let grandchildPid
  const sampled = waitForRunnerSample(runner)
  try {
    await waitGateStarted(runner.pidFile, runner.lockPath, runner, false)
    const message = await sampled
    runner.child.kill('SIGTERM')
    await runner.waitForLog(/SIGNAL SIGTERM: terminating running gates/u)
    const forcedAt = Date.now()
    runner.child.kill('SIGTERM')
    const result = await waitChildClose(runner.child, 5_000)
    const elapsed = Date.now() - forcedAt
    assert.equal(result.code, 143, `expected forced exit code 143, got ${String(result.code)}`)
    assert.match(runner.stderr(), /SIGNAL SIGTERM: forcing exit/u)
    assert.ok(elapsed < 2_000, `default-ps forced exit took ${String(elapsed)}ms, not clearly shorter than the 5000ms grace`)
    grandchildPid = await readPidFile(runner.pidFile, 'detached grandchild PID')
    const gatePid = await readPidFile(`${runner.pidFile}.gate`, 'gate leader PID')
    assert.equal(grandchildPid, message.childPid)
    assert.equal(await waitUntilGone(grandchildPid), true, 'detached grandchild survived default-ps forced exit')
    assert.equal(await waitUntilGone(gatePid), true, 'gate leader survived default-ps forced exit')
  } finally {
    await cleanupRunner(dir, runner, grandchildPid)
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

test('default ps enumeration reclaims a timeout detached grandchild sampled before the timeout', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-real-ps-timeout-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('real-ps-timeout-gate.mjs', DETACHED_STUBBORN_GATE)
  let grandchildPid
  try {
    const graph = graphOf([gate('g', { args: [script], timeoutMs: 2_000, env: { PID_FILE: pidFile } })], { quick: ['g'] })
    const logs = []
    let resolveSample
    const sampled = new Promise((resolve) => { resolveSample = resolve })
    const running = runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      timeoutKillGraceMs: 150, timeoutExitFallbackMs: 500,
      processTreeOptions: {
        pollMs: 20,
        onSample: (rows) => {
          try {
            const childPid = Number(readFileSync(pidFile, 'utf8').trim())
            if (Number.isSafeInteger(childPid) && childPid > 1 && rows.some((row) => row.pid === childPid && !(typeof row.stat === 'string' && row.stat.startsWith('Z')))) resolveSample(childPid)
          } catch { /* gate PID files are not written yet */ }
        },
      },
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    })
    const sampledPid = await withDeadline(sampled, 5_000, 'default ps enumeration did not sample the detached grandchild')
    const result = await running
    grandchildPid = await readPidFile(pidFile, 'detached grandchild PID')
    assert.equal(sampledPid, grandchildPid)
    assert.equal(result.exitCode, 1)
    const gateRecord = result.ledger.gates.find((entry) => entry.id === 'g')
    assert.equal(gateRecord.state, 'failed')
    assert.equal(gateRecord.skipReason, 'timeout after 2000ms')
    assert.equal(await waitUntilGone(grandchildPid), true, 'detached grandchild survived default-ps timeout cleanup')
    assert.match(logs.join('\n'), /^TIMEOUT g after 2000ms$/mu)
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

test('normal exit treats a zombie-only group as empty and logs no cleanup warning', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-normal-zombie-'))
  const pidFile = join(dir, 'child.pid')
  const triggerFile = join(dir, 'sampled')
  const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const gateScript = await fixture('normal-zombie-gate.mjs', `
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
const gatePid = process.pid
writeFileSync(process.env.PID_FILE + '.gate', String(gatePid))
writeFileSync(process.env.PID_FILE, String(process.env.HELPER_PID))
while (!existsSync(process.env.TRIGGER_FILE)) await wait(10)
`)
  try {
    const rows = () => {
      const gatePid = Number(readFileSync(`${pidFile}.gate`, 'utf8').trim())
      const helperPid = Number(readFileSync(pidFile, 'utf8').trim())
      let gateAlive = true
      try { process.kill(gatePid, 0) } catch { gateAlive = false }
      const stat = gateAlive ? 'S' : 'Z'
      return [
        { pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' },
        { pid: gatePid, ppid: process.pid, pgid: gatePid, stat, startTime: 'fixture-leader' },
        { pid: helperPid, ppid: gatePid, pgid: gatePid, stat, startTime: 'fixture-child' },
      ]
    }
    let sampled = false
    const graph = graphOf([gate('g', { args: [gateScript], env: { PID_FILE: pidFile, HELPER_PID: String(helper.pid), TRIGGER_FILE: triggerFile } })], { quick: ['g'] })
    const logs = []
    const result = await withDeadline(runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      processTreeOptions: {
        pollMs: 20,
        enumerate: async () => rows(),
        enumerateSync: () => rows(),
        onSample: (sampleRows) => {
          if (sampled) return
          if (!sampleRows.some((row) => row.pid === helper.pid && row.stat === 'S')) return
          sampled = true
          writeFileSync(triggerFile, 'sampled')
        },
      },
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    }), 5_000, 'runner waited on a zombie-only group')
    assert.equal(sampled, true, 'the process tree never sampled the live child before exit')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').state, 'passed')
    assert.doesNotMatch(logs.join('\n'), /WARN g: cleaned/u)
  } finally {
    helper.kill('SIGKILL')
    await new Promise((resolveClose) => helper.once('close', resolveClose))
    await rm(dir, { recursive: true, force: true })
  }
})

test('normal exit with unconfirmed residual cleanup fails with cleanup failed', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-normal-cleanup-failed-'))
  const pidFile = join(dir, 'child.pid')
  const script = await fixture('normal-cleanup-failed.mjs', NORMAL_RESIDUAL_GATE)
  let childPid
  try {
    const graph = graphOf([gate('g', { args: [script], timeoutMs: null, env: { PID_FILE: pidFile } })], { quick: ['g'] })
    const logs = []
    const result = await withDeadline(runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      timeoutKillGraceMs: 100, timeoutExitFallbackMs: 200,
      processTreeOptions: pidFileTreeOptions(pidFile, '0'),
      killProcess: () => {},
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    }), 3_000, 'normal cleanup failure did not stop at the bounded confirmation deadline')
    childPid = await readPidFile(pidFile, 'residual child PID')
    const record = result.ledger.gates.find((entry) => entry.id === 'g')
    assert.equal(record.state, 'failed')
    assert.equal(record.skipReason, 'cleanup failed')
    assert.match(logs.join('\n'), /WARN g: residual processes did not exit within 200ms/u)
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

test('normal exit falls back when a detached stdout holder is absent from the process tree', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-normal-unenumerated-pipe-'))
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('normal-unenumerated-pipe-gate.mjs', NORMAL_DETACHED_PIPE_GATE)
  let grandchildPid
  try {
    const graph = graphOf([gate('g', { args: [script], timeoutMs: null, env: { PID_FILE: pidFile } })], { quick: ['g'] })
    const logs = []
    const result = await withDeadline(runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', failFast: false,
      timeoutKillGraceMs: 150, timeoutExitFallbackMs: 250,
      processTreeOptions: { pollMs: 20, enumerate: async () => [], enumerateSync: () => [] },
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    }), 2_500, 'runner stayed blocked on an unenumerated detached pipe holder')
    grandchildPid = await readPidFile(pidFile, 'detached grandchild PID')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').state, 'passed')
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a signal during a pending normal-exit recheck still settles after cleanup', { timeout: 30_000 }, async () => {
  for (const [name, gateSource] of [['close-after', NORMAL_RESIDUAL_PIPE_GATE], ['close-first', NORMAL_RESIDUAL_GATE]]) {
    const dir = await mkdtemp(join(tmpdir(), `gate-pending-${name}-`))
    const pidFile = join(dir, 'child.pid')
    const gateScript = await fixture(`pending-${name}-gate.mjs`, gateSource)
    const runnerScript = join(dir, 'runner.mjs')
    const runnerUrl = new URL('../../tools/gates/scheduler.mjs', import.meta.url).href
    await writeFile(runnerScript, `
import { readFileSync } from 'node:fs'
import { runGates } from ${JSON.stringify(runnerUrl)}
const pidFile = process.env.PID_FILE
function snapshot() {
  try {
    const gatePid = Number(readFileSync(pidFile + '.gate', 'utf8').trim())
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    if (!Number.isSafeInteger(gatePid) || gatePid <= 1 || !Number.isSafeInteger(childPid) || childPid <= 1) return null
    const rows = [{ pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' }]
    let alive = false
    try { process.kill(gatePid, 0); alive = true } catch { /* leader exited */ }
    if (alive) rows.push({ pid: gatePid, ppid: process.pid, pgid: gatePid, stat: 'S', startTime: 'fixture-leader' })
    rows.push({ pid: childPid, ppid: gatePid, pgid: gatePid, stat: 'S', startTime: 'fixture-child' })
    return { rows, gatePid }
  } catch { return null }
}
let release
const hold = new Promise((resolveHold) => { release = resolveHold })
process.on('message', (message) => { if (message?.release === true) { release(); process.disconnect?.() } })
let held = false
const enumerate = async () => {
  const state = snapshot()
  if (state === null) return []
  if (!held && !state.rows.some((row) => row.pid === state.gatePid)) {
    held = true
    process.send?.({ pending: true })
    await hold
  }
  return state.rows
}
const gate = {
  id: 'g', label: 'g', command: process.execPath, args: [process.env.GATE_SCRIPT],
  env: { PID_FILE: pidFile }, needs: [], after: [], resource: null, exclusive: false,
  reach: [], inputs: [], reuse: 'never', requiresBuild: false, shards: 0, allowFailure: false,
  testGate: false, retries: 0, retryReason: null, releaseLane: null, base: 'none',
  cleanupBudgetMs: 15_000, summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
}
const graph = { gates: [gate], modes: { quick: ['g'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
const result = await runGates({
  graph, mode: 'quick', cwd: process.env.REPO, base: 'HEAD', failFast: false,
  ledgerDir: process.env.LEDGER_DIR, timeoutKillGraceMs: 200, timeoutExitFallbackMs: 5_000,
  processTreeOptions: { pollMs: 600_000, enumerate, enumerateSync: () => snapshot()?.rows ?? [] },
  env: { ...process.env }, log: (line) => console.error(line),
})
process.exitCode = result.exitCode
`, 'utf8')
    const child = spawn(node, [runnerScript], {
      cwd: repo,
      env: cleanEnv({ REPO: repo, PID_FILE: pidFile, GATE_SCRIPT: gateScript, LEDGER_DIR: join(dir, 'ledgers') }),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    let stderr = ''
    let childPid
    try {
      const pending = new Promise((resolvePending, rejectPending) => {
        const timer = setTimeout(() => rejectPending(new Error(`${name}: no pending recheck`)), 5_000)
        child.on('message', (message) => {
          if (message?.pending !== true) return
          clearTimeout(timer)
          resolvePending()
        })
        child.once('exit', (code) => {
          clearTimeout(timer)
          rejectPending(new Error(`${name}: runner exited before pending recheck: ${String(code)}\n${stderr}`))
        })
      })
      let resolveLog
      const logSeen = new Promise((resolveWait) => { resolveLog = resolveWait })
      child.stderr.on('data', (chunk) => {
        stderr += String(chunk)
        if (stderr.includes('SIGNAL SIGTERM: terminating running gates')) resolveLog()
      })
      await withDeadline(pending, 6_000, `${name}: normal-exit recheck did not reach the controlled enumeration`)
      child.kill('SIGTERM')
      await withDeadline(logSeen, 5_000, `${name}: runner did not report the first signal`)
      child.send({ release: true })
      const closed = await waitChildClose(child, 5_000)
      childPid = await readOptionalPidFile(pidFile, 'residual child PID')
      assert.equal(closed.code, 1, `${name}: expected exit 1: ${stderr}`)
      const ledger = readLedger(join(dir, 'ledgers'))
      const record = ledger.gates.find((entry) => entry.id === 'g')
      assert.equal(record.state, 'skipped', `${name}: ${stderr}`)
      assert.equal(record.skipReason, 'signal')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await killFixture(pidFile, childPid)
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('fail-fast during a pending normal-exit recheck still settles after cleanup', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-failfast-pending-'))
  const pidFile = join(dir, 'child.pid')
  const triggerFile = join(dir, 'fail-trigger')
  const scriptA = await fixture('pending-failfast-gate-a.mjs', NORMAL_RESIDUAL_PIPE_GATE)
  const scriptB = await fixture('pending-failfast-gate-b.mjs', `
import { existsSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
while (!existsSync(process.env.TRIGGER_FILE)) await wait(10)
process.exit(1)
`)
  let childPid
  let release = () => {}
  try {
    const graph = graphOf([
      gate('a', { args: [scriptA], timeoutMs: null, env: { PID_FILE: pidFile } }),
      gate('b', { args: [scriptB], env: { TRIGGER_FILE: triggerFile } }),
    ], { quick: ['a', 'b'] })
    let entered
    const enteredCheck = new Promise((resolveCheck) => { entered = resolveCheck })
    const hold = new Promise((resolveHold) => { release = resolveHold })
    let held = false
    const enumerate = async () => {
      const rows = rowsFromPidFile(pidFile, '0')
      if (!held && existsSync(`${pidFile}.gate`) && rows.length > 0 && !rows.some((row) => row.startTime === 'fixture-leader')) {
        held = true
        entered()
        await hold
      }
      return rows
    }
    let failSeen
    const failCheck = new Promise((resolveFail) => { failSeen = resolveFail })
    const logs = []
    const running = runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', max: 2, failFast: true,
      timeoutKillGraceMs: 150, timeoutExitFallbackMs: 5_000,
      processTreeOptions: { pollMs: 20, enumerate, enumerateSync: () => rowsFromPidFile(pidFile, '0') },
      env: cleanEnv({ PID_FILE: pidFile, TRIGGER_FILE: triggerFile }),
      log: (line) => {
        logs.push(line)
        if (/^FAIL b /u.test(line)) failSeen()
      },
    })
    await withDeadline(enteredCheck, 5_000, 'normal-exit recheck did not reach the controlled enumeration')
    await writeFile(triggerFile, 'go')
    await withDeadline(failCheck, 3_000, `gate b did not fail-tail: ${logs.join('\n')}`)
    release()
    const result = await withDeadline(running, 3_000, 'runner stayed blocked after fail-fast interrupted a normal-exit recheck')
    childPid = await readOptionalPidFile(pidFile, 'residual child PID')
    assert.equal(result.exitCode, 1)
    const records = new Map(result.ledger.gates.map((entry) => [entry.id, entry]))
    assert.equal(records.get('a').state, 'skipped')
    assert.equal(records.get('a').skipReason, 'fail-fast')
    assert.equal(records.get('b').state, 'failed')
  } finally {
    release()
    await killFixture(pidFile, childPid)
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
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').skipReason, 'timeout after 200ms; cleanup failed')
    assert.ok(elapsed < 2_000, `cleanup wait took ${String(elapsed)}ms`)
    assert.match(logs.join('\n'), /WARN g: residual processes did not exit within 200ms/u)
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('fail-fast interrupted gate that cannot confirm cleanup is failed with both reasons', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-failfast-cleanup-failed-'))
  const pidFile = join(dir, 'grandchild.pid')
  const scriptA = await fixture('failfast-cleanup-stubborn.mjs', DETACHED_STUBBORN_GATE)
  const scriptB = await fixture('failfast-cleanup-b.mjs', `
import { existsSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
while (!existsSync(process.env.PID_FILE_A)) await wait(10)
process.exit(1)
`)
  let grandchildPid
  try {
    const graph = graphOf([
      gate('a', { args: [scriptA], timeoutMs: null, env: { PID_FILE: pidFile } }),
      gate('b', { args: [scriptB], env: { PID_FILE_A: pidFile } }),
    ], { quick: ['a', 'b'] })
    const logs = []
    const result = await withDeadline(runGates({
      graph, mode: 'quick', cwd: repo, base: 'HEAD', max: 2, failFast: true,
      timeoutKillGraceMs: 100, timeoutExitFallbackMs: 200,
      processTreeOptions: pidFileTreeOptions(pidFile, '1'),
      killProcess: () => {},
      env: cleanEnv({ PID_FILE: pidFile }), log: (line) => logs.push(line),
    }), 4_000, 'fail-fast cleanup did not stop at the bounded confirmation deadline')
    grandchildPid = await readOptionalPidFile(pidFile, 'detached grandchild PID')
    const records = new Map(result.ledger.gates.map((entry) => [entry.id, entry]))
    assert.equal(records.get('a').state, 'failed')
    assert.equal(records.get('a').skipReason, 'fail-fast; cleanup failed')
    assert.equal(records.get('b').state, 'failed')
  } finally {
    await killFixture(pidFile, grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('signal interrupted gate that cannot confirm cleanup is failed with both reasons', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-signal-cleanup-failed-'))
  const gateScript = await fixture('signal-cleanup-stubborn.mjs', DETACHED_STUBBORN_GATE)
  const runner = await spawnRunner(dir, {
    useWrapper: true, gateScript, detachedChild: true, graceMs: 100, fallbackMs: 200, noKill: true,
  })
  let grandchildPid
  try {
    await waitGateStarted(runner.pidFile, runner.lockPath, runner)
    runner.child.kill('SIGTERM')
    const closed = await waitChildClose(runner.child, 5_000)
    grandchildPid = await readOptionalPidFile(runner.pidFile, 'detached grandchild PID')
    assert.equal(closed.code, 1, `expected exit 1: ${runner.stderr()}`)
    const ledger = readLedger(runner.ledgerDir)
    const record = ledger.gates.find((entry) => entry.id === 'g')
    assert.equal(record.state, 'failed')
    assert.equal(record.skipReason, 'signal; cleanup failed')
  } finally {
    await cleanupRunner(dir, runner, grandchildPid)
  }
})

test('F19: failed PGID queries never signal a live target and return cleanly for an exited one', async () => {
  assert.equal(parseTestPgid(null), undefined)
  assert.equal(parseTestPgid({ error: new Error('Operation not permitted') }), undefined)
  assert.equal(parseTestPgid({ status: 1, stdout: '', stderr: 'denied' }), undefined)
  assert.equal(parseTestPgid({ status: 0, stdout: '   \n' }), undefined)
  assert.equal(parseTestPgid({ status: 0, stdout: 'not-a-number' }), undefined)
  assert.equal(parseTestPgid({ status: 0, stdout: '0' }), undefined)
  assert.equal(parseTestPgid({ status: 0, stdout: '1' }), undefined)
  assert.equal(parseTestPgid({ status: 0, stdout: '4242\n' }), 4242)
  const failedPgid = parseTestPgid({ status: 1, stdout: '', stderr: 'denied' })
  const pid = 424_253
  const signals = []
  const liveKill = (target, signal) => {
    if (signal === 0) {
      if (target === pid) return true
      const error = new Error('no group')
      error.code = 'ESRCH'
      throw error
    }
    signals.push([target, signal])
  }
  await assert.rejects(
    () => killIfAlive(pid, { testPgid: failedPgid, kill: liveKill }),
    /cannot verify the process group for live fixture PID/u,
  )
  assert.deepEqual(signals, [])
  const exitedKill = (target, signal) => {
    if (signal === 0) {
      const error = new Error('no such process')
      error.code = 'ESRCH'
      throw error
    }
    signals.push([target, signal])
  }
  await killIfAlive(pid, { testPgid: failedPgid, kill: exitedKill })
  assert.deepEqual(signals, [])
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

const runnerRow = { pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' }

test('a registered group is signalled while its leader has not exited', async () => {
  const signals = []
  const rows = [
    runnerRow,
    { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'leader' },
    { pid: 900_002, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'child' },
  ]
  const tree = createProcessTree({
    enumerate: async () => rows,
    enumerateSync: () => rows,
    killProcess: (target, signal) => { signals.push([target, signal]) },
    pollMs: 50,
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  assert.equal(tree.signalGateGroup('g', 'SIGTERM'), true)
  assert.deepEqual(signals, [[-900_001, 'SIGTERM']])
})

test('an exited leader still signals its group when a registered member identity matches', async () => {
  const signals = []
  let rows = [
    runnerRow,
    { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'leader' },
    { pid: 900_002, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'child' },
  ]
  let fail = false
  const tree = createProcessTree({
    enumerate: async () => { if (fail) throw new Error('transient failure'); return rows },
    enumerateSync: () => rows,
    killProcess: (target, signal) => { signals.push([target, signal]) },
    pollMs: 50,
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  tree.markLeaderExited('g', true)
  fail = true
  await assert.rejects(() => tree.refresh(), /transient failure/u)
  fail = false
  rows = [
    runnerRow,
    { pid: 900_002, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'child' },
    { pid: 900_003, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'new-member' },
  ]
  await tree.refresh()
  assert.deepEqual(tree.descendantsFor('g').map((row) => row.pid).sort(), [900_002, 900_003])
  assert.equal(tree.signalGateGroup('g', 'SIGKILL'), true)
  assert.deepEqual(signals, [[-900_001, 'SIGKILL']])
})

test('a reused PGID is never signalled after its gate leader exits', async () => {
  const signals = []
  const warnings = []
  let rows = [
    runnerRow,
    { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'leader' },
    { pid: 900_002, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'child' },
  ]
  const tree = createProcessTree({
    enumerate: async () => rows,
    enumerateSync: () => rows,
    log: (line) => warnings.push(line),
    killProcess: (target, signal) => { signals.push([target, signal]) },
    pollMs: 50,
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  tree.markLeaderExited('g', true)
  rows = [
    runnerRow,
    { pid: 900_001, ppid: 1, pgid: 900_001, stat: 'S', startTime: 'reused-leader' },
    { pid: 900_004, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'reused-child' },
  ]
  tree.forceKillRegistered((target, signal) => { signals.push([target, signal]) })
  assert.deepEqual(signals, [])
  assert.match(warnings.join('\n'), /WARN g: .*process group 900001/u)
})

test('an exited leader with a failed enumeration is not signalled and logs a warning', async () => {
  const signals = []
  const warnings = []
  let rows = [
    runnerRow,
    { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'leader' },
  ]
  let fail = false
  const tree = createProcessTree({
    enumerate: async () => { if (fail) throw new Error('ps unavailable'); return rows },
    enumerateSync: () => { if (fail) throw new Error('ps unavailable'); return rows },
    log: (line) => warnings.push(line),
    killProcess: (target, signal) => { signals.push([target, signal]) },
    pollMs: 50,
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  tree.markLeaderExited('g', true)
  fail = true
  rows = [runnerRow, { pid: 900_002, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'late' }]
  tree.forceKillRegistered((target, signal) => { signals.push([target, signal]) })
  assert.deepEqual(signals, [])
  assert.match(warnings.join('\n'), /WARN g: .*process group 900001.*enumeration failed/u)
})

test('a continuously non-empty group after leader exit keeps un-sampled members owned', async () => {
  const signals = []
  let rows = [
    runnerRow,
    { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'leader' },
  ]
  const tree = createProcessTree({
    enumerate: async () => rows,
    enumerateSync: () => rows,
    killProcess: (target, signal) => { signals.push([target, signal]) },
    pollMs: 50,
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  tree.markLeaderExited('g', true)
  rows = [runnerRow, { pid: 900_003, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'late-member' }]
  await tree.refresh()
  assert.equal(tree.signalGateGroup('g', 'SIGTERM'), true)
  assert.deepEqual(signals, [[-900_001, 'SIGTERM']])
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

test('periodic process-tree sampling warns once when enumeration keeps failing', async () => {
  const warnings = []
  let calls = 0
  let enough
  const callsSeen = new Promise((resolveCalls) => { enough = resolveCalls })
  const tree = createProcessTree({
    pollMs: 5,
    enumerate: async () => {
      calls += 1
      if (calls >= 4) enough()
      throw new Error('ps denied')
    },
    log: (line) => warnings.push(line),
  })
  tree.start()
  try {
    await withDeadline(callsSeen, 2_000, 'periodic sampling did not run four times')
    await tree.refresh().catch(() => {})
  } finally {
    tree.stop()
  }
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /^WARN process tree enumeration failed: ps denied$/u)
})

test('real ps enumeration refreshes the process tree in the current environment', async () => {
  const tree = createProcessTree({ pollMs: 50 })
  try {
    await tree.refresh()
  } finally {
    tree.stop()
  }
})

test('a signal arriving before the ledger write fails the real finalized ledger', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-finalize-'))
  try {
    const gate = { id: 'g', needs: [], after: [], allowFailure: false, resource: null }
    const records = new Map([['g', {
      id: 'g', state: 'passed', exitCode: 0, startedAt: null, finishedAt: null, durationMs: 1,
      queueMs: 0, skipReason: null, reusedFrom: null, command: null, reuseKey: null,
      artifactSha256: null, attempts: 1,
    }]])
    const ctx = {
      graph: { gates: [gate], resources: {} }, modeGateIds: ['g'], selection: { gates: [gate] },
      records, mode: 'quick', argv: ['node'], failFast: true,
      identity: { headSha: 'a', baseSha: 'b', diffSha256: 'c', porcelain: [] },
      startedAt: new Date().toISOString(), startedMs: Date.now() - 1, lock: { queueMs: 0 },
      ledgerDir: dir, runId: 'run-1', signalReceived: 'SIGTERM', env: {},
    }
    const result = finalizeRun(ctx)
    assert.equal(result.exitCode, 1)
    assert.equal(result.ledger.summary.verdict, 'failed')
    assert.equal(JSON.parse(readFileSync(result.ledgerPath, 'utf8')).summary.verdict, 'failed')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
