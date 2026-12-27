import test, { after, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { chmod, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { acquireLock, holderIsAlive, probeTargetAlive, readPsProcessStart, LOCK_MAX_BYTES } from '../../scripts/dev/heavy-lock.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { formatResidualTargets, writeTargetRegistration } from '../../tools/gates/lock.mjs'
import { assertSafePid, killIfAlive, TEST_PGID } from '../support/fixture-process.mjs'
import { withDeadline } from '../support/deadline.mjs'

/** Heavy-lock release paths, retention warnings, and lock registration guards. */
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const lockUrl = pathToFileURL(resolve(root, 'scripts/dev/heavy-lock.mjs')).href
const schedulerUrl = pathToFileURL(resolve(root, 'tools/gates/scheduler.mjs')).href
const node = process.execPath
import {
  cleanupFixtureRepo, initFixtureRepo, cleanEnv, gate, graphOf, gateFile, runModuleFile,
  waitFor, waitForFile, waitForGone, waitForLockRecord, readPidFile, killSpawned, killFixture,
  waitChildClose, waitPidGone, exitedPid, takeoverHelperSource, contenderSource,
  stubbornGateSource, residualGateSource, detachedPipeGateSource, runnerSource, rowsFromPidFiles,
  EMPTY_TREE,
} from '../support/heavy-lock-fixtures.mjs'
let repo
before(async () => { repo = await initFixtureRepo() })
after(async () => { await cleanupFixtureRepo() })

describe('heavy lock release', { concurrency: 4 }, () => {
test('the normal release path keeps the lock until the gate exits and then removes it', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-normal-'))
  const lockPath = join(dir, 'heavy.lock')
  const started = join(dir, 'started')
  const finish = join(dir, 'finish')
  const script = await gateFile(dir, 'gate.mjs', `
import { existsSync, writeFileSync } from 'node:fs'
writeFileSync(process.env.STARTED_FILE, String(process.pid))
const timer = setInterval(() => {
  if (!existsSync(process.env.FINISH_FILE)) return
  clearInterval(timer)
  process.exit(0)
}, 10)
`)
  const logs = []
  try {
    const running = runGates({
      graph: graphOf([gate('g', { args: [script], env: { STARTED_FILE: started, FINISH_FILE: finish } })]),
      mode: 'quick', cwd: repo, base: 'HEAD', ledgerDir: join(dir, 'ledgers'),
      timeoutKillGraceMs: 50, timeoutExitFallbackMs: 150,
      processTreeOptions: EMPTY_TREE,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: (line) => logs.push(line), errorLog: (line) => logs.push(line),
    })
    await waitForFile(started)
    assert.equal(existsSync(lockPath), true, 'normal gate ran without the machine lock')
    writeFileSync(finish, 'exit')
    const result = await withDeadline(running, 5_000, 'normal run did not finish')
    assert.equal(result.exitCode, 0)
    await waitForGone(lockPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the timeout path retains the lock while a target survives and releases it after the target exits', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-timeout-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'gate.pid')
  const script = await gateFile(dir, 'gate.mjs', stubbornGateSource())
  const logs = []
  let gatePid
  let holderPid
  let waiter
  try {
    const running = runGates({
      graph: graphOf([gate('g', { args: [script], env: { PID_FILE: pidFile }, timeoutMs: 150 })]),
      mode: 'quick', cwd: repo, base: 'HEAD', ledgerDir: join(dir, 'ledgers'),
      timeoutKillGraceMs: 50, timeoutExitFallbackMs: 150,
      killProcess: () => {},
      processTreeOptions: { ...EMPTY_TREE, killProcess: () => {} },
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: (line) => logs.push(line), errorLog: (line) => logs.push(line),
    })
    await waitForFile(pidFile)
    await waitFor(() => existsSync(lockPath), 5_000, 'timeout gate did not take the machine lock')
    gatePid = readPidFile(pidFile)
    holderPid = assertSafePid(JSON.parse(readFileSync(lockPath, 'utf8')).pid, 'holder PID')
    waiter = startWaiter(lockPath)
    const result = await withDeadline(running, 8_000, 'timeout run did not finish after unconfirmed cleanup')
    assert.equal(result.exitCode, 1)
    assert.match(logs.join('\n'), /WARN machine lock retained: residual processes did not exit/u)
    assert.equal(existsSync(lockPath), true, 'lock was removed while the timed-out gate was still alive')
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
    assert.equal(waiter.settled(), false, 'second waiter took the lock while cleanup confirmation failed')
    await killFixture(gatePid)
    await waitPidGone(gatePid)
    const outcome = await waiter.promise
    assert.equal(outcome.acquired, true)
    await waitForGone(lockPath)
    await waitPidGone(holderPid)
  } finally {
    if (gatePid !== undefined) await killFixture(gatePid)
    if (waiter !== undefined) await waiter.promise
    await rm(dir, { recursive: true, force: true })
  }
})

test('the abort path retains the lock while a target survives and releases it after the target exits', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-abort-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'gate.pid')
  const ledgerDir = join(dir, 'ledgers')
  const runId = 'hardening-abort'
  const script = await gateFile(dir, 'gate.mjs', stubbornGateSource())
  const logs = []
  let gatePid
  try {
    mkdirSync(join(ledgerDir, runId, 'g.log'), { recursive: true })
    const result = await withDeadline(runGates({
      graph: graphOf([gate('g', { args: [script], env: { PID_FILE: pidFile } })]),
      mode: 'quick', cwd: repo, base: 'HEAD', runId, ledgerDir,
      timeoutKillGraceMs: 50, timeoutExitFallbackMs: 150,
      killProcess: () => {},
      processTreeOptions: { ...EMPTY_TREE, killProcess: () => {} },
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: (line) => logs.push(line), errorLog: (line) => logs.push(line),
    }), 8_000, 'abort run did not finish after unconfirmed cleanup')
    gatePid = readPidFile(pidFile)
    assert.equal(result.exitCode, 1)
    assert.match(logs.join('\n'), /WARN machine lock retained: residual processes did not exit/u)
    assert.equal(existsSync(lockPath), true, 'lock was removed while the aborted gate was still alive')
    await killFixture(gatePid)
    await waitPidGone(gatePid)
    await waitForGone(lockPath)
  } finally {
    if (gatePid !== undefined) await killFixture(gatePid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('normal-exit residual cleanup retains the lock while a residual target survives', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-residual-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'residual.pid')
  const script = await gateFile(dir, 'gate.mjs', residualGateSource())
  const logs = []
  let childPid
  try {
    const result = await withDeadline(runGates({
      graph: graphOf([gate('g', { args: [script], env: { PID_FILE: pidFile } })]),
      mode: 'quick', cwd: repo, base: 'HEAD', ledgerDir: join(dir, 'ledgers'),
      timeoutKillGraceMs: 50, timeoutExitFallbackMs: 150,
      killProcess: () => {},
      processTreeOptions: {
        pollMs: 20,
        enumerate: async () => rowsFromPidFiles(pidFile),
        enumerateSync: () => rowsFromPidFiles(pidFile),
        killProcess: () => {},
      },
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: (line) => logs.push(line), errorLog: (line) => logs.push(line),
    }), 8_000, 'normal-exit residual run did not finish after unconfirmed cleanup')
    childPid = readPidFile(pidFile)
    assert.equal(result.exitCode, 1)
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').state, 'failed')
    assert.equal(result.ledger.gates.find((entry) => entry.id === 'g').skipReason, 'cleanup failed')
    assert.match(logs.join('\n'), /WARN machine lock retained: residual processes did not exit/u)
    assert.equal(existsSync(lockPath), true, 'lock was removed while the residual child was still alive')
    await killFixture(childPid)
    await waitPidGone(childPid)
    await waitForGone(lockPath)
  } finally {
    if (childPid !== undefined) await killFixture(childPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a detached grandchild holding output pipes keeps the lock without blocking runner exit past its fallback', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-detached-pipe-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'detached.pid')
  const sampleFile = join(dir, 'sampled')
  const script = await gateFile(dir, 'gate.mjs', detachedPipeGateSource())
  const logs = []
  let childPid
  try {
    const started = Date.now()
    const result = await withDeadline(runGates({
      graph: graphOf([gate('g', { args: [script], env: { PID_FILE: pidFile, SAMPLE_FILE: sampleFile } })]),
      mode: 'quick', cwd: repo, base: 'HEAD', ledgerDir: join(dir, 'ledgers'),
      timeoutKillGraceMs: 50, timeoutExitFallbackMs: 250,
      killProcess: () => {},
      processTreeOptions: {
        pollMs: 20,
        enumerate: async () => rowsFromPidFiles(pidFile, true),
        enumerateSync: () => rowsFromPidFiles(pidFile, true),
        killProcess: () => {},
        onSample: (rows) => {
          try {
            const child = Number(readFileSync(pidFile, 'utf8').trim())
            if (Number.isSafeInteger(child) && child > 1 && rows.some((row) => row.pid === child)) writeFileSync(sampleFile, String(child))
          } catch { /* PID files not written yet */ }
        },
      },
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: (line) => logs.push(line), errorLog: (line) => logs.push(line),
    }), 8_000, 'detached-pipe run did not finish within its fallback bound')
    const elapsed = Date.now() - started
    childPid = readPidFile(pidFile)
    assert.equal(result.exitCode, 1)
    assert.ok(elapsed < 4_000, `detached-pipe runner took ${String(elapsed)}ms past its existing fallback`)
    assert.match(logs.join('\n'), /WARN machine lock retained: residual processes did not exit/u)
    assert.equal(existsSync(lockPath), true, 'lock was removed while the detached grandchild held output pipes')
    await killFixture(childPid)
    await waitPidGone(childPid)
    await waitForGone(lockPath)
    const next = await acquireLock(lockPath, ['next'], { waitSeconds: 2 })
    await next.release()
    assert.equal(existsSync(lockPath), false)
  } finally {
    if (childPid !== undefined) await killFixture(childPid)
    await rm(dir, { recursive: true, force: true })
  }
})

function startWaiter(lockPath, waitSeconds = 5) {
  let outcome = null
  const promise = acquireLock(lockPath, ['second-waiter'], { waitSeconds }).then(
    async (lock) => {
      outcome = { acquired: true }
      await lock.release()
      return outcome
    },
    (error) => {
      outcome = { acquired: false, error }
      return outcome
    },
  )
  return { promise, settled: () => outcome !== null, outcome: () => outcome }
}

async function spawnSignalRunner(dir, options) {
  const pidFile = join(dir, 'gate.pid')
  const lockPath = join(dir, 'heavy.lock')
  const ledgerDir = join(dir, 'ledgers')
  const gateScript = await gateFile(dir, 'gate.mjs', stubbornGateSource())
  const runnerPath = await gateFile(dir, 'runner.mjs', runnerSource())
  const child = spawn(node, [runnerPath], {
    cwd: repo,
    env: cleanEnv({
      REPO: repo, LOCK_PATH: lockPath, PID_FILE: pidFile, LEDGER_DIR: ledgerDir,
      GATE_SCRIPT: gateScript, GRACE_MS: String(options.graceMs ?? 50),
      FALLBACK_MS: String(options.fallbackMs ?? 150),
    }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    detached: options.detached === true,
  })
  let stderr = ''
  const waiters = new Set()
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
    for (const check of waiters) check()
  })
  const waitForLog = (pattern, timeoutMs = 5_000) => new Promise((resolveLog, rejectLog) => {
    const check = () => {
      if (!pattern.test(stderr)) return
      cleanup()
      resolveLog()
    }
    const timer = setTimeout(() => { cleanup(); rejectLog(new Error(`runner log did not match ${String(pattern)}: ${stderr}`)) }, timeoutMs)
    const cleanup = () => { clearTimeout(timer); waiters.delete(check) }
    waiters.add(check)
    check()
  })
  await withDeadline(new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error('runner did not report ready')), 5_000)
    child.on('message', (message) => {
      if (message !== 'ready') return
      clearTimeout(timer)
      resolveReady()
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      rejectReady(new Error(`runner exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderr}`))
    })
  }), 6_000, 'runner did not report ready')
  await waitFor(() => existsSync(pidFile) && existsSync(lockPath), 5_000, `gate did not start: ${stderr}`)
  return { child, pidFile, lockPath, ledgerDir, waitForLog, stderr: () => stderr }
}

test('the signal release path retains the lock while the interrupted target survives', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-signal-'))
  let runner
  let gatePid
  try {
    runner = await spawnSignalRunner(dir, { graceMs: 50, fallbackMs: 150 })
    gatePid = readPidFile(runner.pidFile)
    runner.child.kill('SIGTERM')
    const exit = await waitChildClose(runner.child, 5_000)
    assert.equal(exit.code, 1)
    assert.match(runner.stderr(), /WARN machine lock retained: residual processes did not exit/u)
    assert.equal(existsSync(runner.lockPath), true, 'lock was removed while the interrupted gate survived')
    await killFixture(gatePid)
    await waitPidGone(gatePid)
    await waitForGone(runner.lockPath)
  } finally {
    killSpawned(runner?.child)
    if (gatePid !== undefined) await killFixture(gatePid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('the second-signal release path keeps its forced-exit timing and retains the lock for a surviving target', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-second-signal-'))
  let runner
  let gatePid
  let holderPid
  let waiter
  try {
    runner = await spawnSignalRunner(dir, { graceMs: 5_000, fallbackMs: 150 })
    gatePid = readPidFile(runner.pidFile)
    holderPid = assertSafePid(JSON.parse(readFileSync(runner.lockPath, 'utf8')).pid, 'holder PID')
    waiter = startWaiter(runner.lockPath)
    runner.child.kill('SIGTERM')
    await runner.waitForLog(/SIGNAL SIGTERM: terminating running gates/u)
    const forcedAt = Date.now()
    runner.child.kill('SIGINT')
    const exit = await waitChildClose(runner.child, 5_000)
    const elapsed = Date.now() - forcedAt
    assert.equal(exit.code, 130)
    assert.ok(elapsed < 2_000, `second signal took ${String(elapsed)}ms, not clearly shorter than the grace`)
    assert.equal(existsSync(runner.lockPath), true, 'lock was removed while the forced-exit gate survived')
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
    assert.equal(waiter.settled(), false, 'second waiter took the lock after the runner was force-exited')
    await killFixture(gatePid)
    await waitPidGone(gatePid)
    const outcome = await waiter.promise
    assert.equal(outcome.acquired, true)
    await waitForGone(runner.lockPath)
    await waitPidGone(holderPid)
  } finally {
    killSpawned(runner?.child)
    if (gatePid !== undefined) await killFixture(gatePid)
    if (waiter !== undefined) await waiter.promise
    await rm(dir, { recursive: true, force: true })
  }
})

test('a runner SIGKILL leaves the holder guarding the lock until the gate exits', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-runner-kill-'))
  let runner
  let gatePid
  let holderPid
  let waiter
  try {
    runner = await spawnSignalRunner(dir, { graceMs: 50, fallbackMs: 150 })
    gatePid = readPidFile(runner.pidFile)
    holderPid = assertSafePid(JSON.parse(readFileSync(runner.lockPath, 'utf8')).pid, 'holder PID')
    waiter = startWaiter(runner.lockPath)
    runner.child.kill('SIGKILL')
    const exit = await waitChildClose(runner.child, 5_000)
    assert.equal(exit.signal, 'SIGKILL')
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250))
    assert.equal(waiter.settled(), false, 'second waiter took the lock while the holder guarded the gate')
    assert.equal(existsSync(runner.lockPath), true, 'lock disappeared after the runner was killed')
    process.kill(gatePid, 0)
    await killFixture(gatePid)
    await waitPidGone(gatePid)
    const outcome = await waiter.promise
    assert.equal(outcome.acquired, true)
    await waitForGone(runner.lockPath)
    await waitPidGone(holderPid)
  } finally {
    killSpawned(runner?.child)
    if (gatePid !== undefined) await killFixture(gatePid)
    if (holderPid !== undefined) await killFixture(holderPid)
    if (waiter !== undefined) await waiter.promise
    await rm(dir, { recursive: true, force: true })
  }
})

test('a holder exit while the runner holds the lock aborts the run and records the reason', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-holder-exit-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'gate.pid')
  const script = await gateFile(dir, 'gate.mjs', `
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.PID_FILE, String(process.pid))
console.log('started')
setInterval(() => {}, 1000)
`)
  const logs = []
  let gatePid
  try {
    const running = runGates({
      graph: graphOf([gate('g', { args: [script], env: { PID_FILE: pidFile } })]),
      mode: 'quick', cwd: repo, base: 'HEAD', ledgerDir: join(dir, 'ledgers'),
      timeoutKillGraceMs: 50, timeoutExitFallbackMs: 150,
      processTreeOptions: EMPTY_TREE,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: (line) => logs.push(line), errorLog: (line) => logs.push(line),
    })
    await waitFor(() => existsSync(pidFile) && existsSync(lockPath), 5_000, 'gate did not start with the machine lock')
    const holderPid = assertSafePid(JSON.parse(readFileSync(lockPath, 'utf8')).pid, 'holder PID')
    process.kill(-holderPid, 'SIGKILL')
    const result = await withDeadline(running, 8_000, 'run did not abort after the holder exited')
    gatePid = readPidFile(pidFile)
    assert.equal(result.exitCode, 1)
    assert.match(result.ledger.abortReason, /machine lock holder exited unexpectedly/u)
    const gateRecord = result.ledger.gates.find((entry) => entry.id === 'g')
    assert.equal(gateRecord.state, 'skipped')
    assert.match(gateRecord.skipReason, /^abort: machine lock holder exited unexpectedly/u)
    await waitPidGone(gatePid)
    assert.equal(existsSync(lockPath), true, 'stale lock disappeared without its dead holder')
    const next = await acquireLock(lockPath, ['next'], { waitSeconds: 2 })
    await next.release()
    assert.equal(existsSync(lockPath), false)
  } finally {
    if (gatePid !== undefined) await killFixture(gatePid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a terminal process-group SIGINT does not release the detached holder lock early', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-group-signal-'))
  let runner
  let gatePid
  try {
    runner = await spawnSignalRunner(dir, { graceMs: 50, fallbackMs: 150, detached: true })
    const runnerPid = assertSafePid(runner.child.pid, 'runner PID')
    gatePid = readPidFile(runner.pidFile)
    process.kill(-runnerPid, 'SIGINT')
    const exit = await waitChildClose(runner.child, 5_000)
    assert.equal(exit.code, 1)
    assert.match(runner.stderr(), /WARN machine lock retained: residual processes did not exit/u)
    assert.equal(existsSync(runner.lockPath), true, 'lock disappeared while the interrupted gate survived')
    process.kill(gatePid, 0)
    await killFixture(gatePid)
    await waitPidGone(gatePid)
    await waitForGone(runner.lockPath)
  } finally {
    killSpawned(runner?.child)
    if (gatePid !== undefined) await killFixture(gatePid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('ps-derived start identity is stable across caller TZ and locale and waiters do not take over a live holder', { timeout: 25_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-ps-env-'))
  const lockPath = join(dir, 'heavy.lock')
  const rawFile = await gateFile(dir, 'raw-ps.mjs', `
import { spawnSync } from 'node:child_process'
const result = spawnSync('ps', ['-o', 'lstart=', '-p', process.env.TARGET_PID], { encoding: 'utf8' })
process.stdout.write(JSON.stringify({ status: result.status, error: result.error?.code ?? null, out: (result.stdout ?? '').trim() }))
`)
  const identityFile = await gateFile(dir, 'identity.mjs', `
import { readPsProcessStart } from ${JSON.stringify(lockUrl)}
process.stdout.write(JSON.stringify({ ps: readPsProcessStart(Number(process.env.TARGET_PID)) }))
`)
  const waiterFile = await gateFile(dir, 'waiter.mjs', `
import { acquireLock, readPsProcessStart, readProcessStart } from ${JSON.stringify(lockUrl)}
const target = Number(process.env.TARGET_PID)
const identity = { start: readProcessStart(target), ps: readPsProcessStart(target) }
try {
  const lock = await acquireLock(process.env.LOCK_PATH, ['waiter'], { waitSeconds: 0.7 })
  await lock.release()
  process.stdout.write(JSON.stringify({ identity, outcome: 'ACQUIRED' }) + '\\n')
} catch (error) {
  process.stdout.write(JSON.stringify({ identity, outcome: 'REJECTED', message: error instanceof Error ? error.message : String(error) }) + '\\n')
}
`)
  const envA = cleanEnv({ TARGET_PID: String(process.pid), TZ: 'UTC', LANG: 'C' })
  const envB = cleanEnv({ TARGET_PID: String(process.pid), TZ: 'UTC-9', LANG: 'ja_JP.UTF-8' })
  delete envA.LC_ALL
  delete envB.LC_ALL
  let held
  try {
    const rawA = await runModuleFile(rawFile, envA)
    const rawB = await runModuleFile(rawFile, envB)
    assert.equal(rawA.code, 0)
    assert.equal(rawB.code, 0)
    const rawValueA = JSON.parse(rawA.stdout)
    const rawValueB = JSON.parse(rawB.stdout)
    assert.equal(rawValueA.status, 0, `real ps is required for this test (error=${String(rawValueA.error)}): ${rawA.stderr}${rawB.stderr}`)
    assert.equal(rawValueB.status, 0, `real ps is required for this test (error=${String(rawValueB.error)}): ${rawA.stderr}${rawB.stderr}`)
    assert.notEqual(rawValueA.out, rawValueB.out, 'unfixed ps lstart did not vary with TZ/LANG; negative control is not meaningful')
    const idA = JSON.parse((await runModuleFile(identityFile, envA)).stdout)
    const idB = JSON.parse((await runModuleFile(identityFile, envB)).stdout)
    assert.ok(idA.ps, 'readPsProcessStart returned no identity')
    assert.equal(idA.ps, idB.ps, 'readPsProcessStart identity changed with caller TZ/LANG')

    held = await acquireLock(lockPath, ['env-holder'])
    const before = JSON.parse(readFileSync(lockPath, 'utf8'))
    const [waiterA, waiterB] = await Promise.all([
      runModuleFile(waiterFile, { ...envA, LOCK_PATH: lockPath }),
      runModuleFile(waiterFile, { ...envB, LOCK_PATH: lockPath }),
    ])
    for (const result of [waiterA, waiterB]) {
      assert.equal(result.code, 0, result.stderr)
      const line = JSON.parse(result.stdout.trim())
      assert.equal(line.outcome, 'REJECTED', `waiter took over a live holder under a different environment: ${result.stdout}`)
      assert.match(line.message, new RegExp(`held by pid ${String(process.pid)}`, 'u'))
      assert.ok(line.identity.start)
      assert.equal(line.identity.ps, idA.ps)
    }
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, before.token)
  } finally {
    if (held !== undefined) await held.release()
    await rm(dir, { recursive: true, force: true })
  }
})

test('retention warnings list only live targets and cap the list at 20 with a total', () => {
  assert.equal(formatResidualTargets([], () => true), 'no live targets')
  const mixed = [
    { kind: 'group', id: 1 },
    { kind: 'pid', id: 2 },
    { kind: 'group', id: 3 },
  ]
  assert.equal(formatResidualTargets(mixed, (target) => target.id !== 2), 'group 1, group 3')
  const many = Array.from({ length: 25 }, (_, index) => ({ kind: 'pid', id: index + 1 }))
  const text = formatResidualTargets(many, () => true)
  assert.ok(text.includes('(+5 more, total 25)'), text)
  assert.equal((text.split('(+')[0].match(/pid \d+/gu) ?? []).length, 20, text)
})

test('target registration writes every group claim instead of permanently deduplicating', () => {
  const lines = []
  const targets = new Map()
  const stdin = { write: (line) => { lines.push(line); return true } }
  writeTargetRegistration(stdin, targets, { kind: 'group', id: 42 })
  writeTargetRegistration(stdin, targets, { kind: 'group', id: 42 })
  assert.deepEqual(lines, ['group 42\n', 'group 42\n'])
  assert.deepEqual([...targets.keys()], ['group:42'])
  assert.throws(() => writeTargetRegistration(stdin, targets, { kind: 'other', id: 1 }), /unknown lock target kind/u)
  assert.throws(() => writeTargetRegistration(stdin, targets, { kind: 'pid', id: 0 }), /positive integer/u)
})

test('lock acquisition backfills a gate that started before the lock and WARN lists only live targets', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-backfill-'))
  const lockPath = join(dir, 'heavy.lock')
  const unitPidFile = join(dir, 'unit.pid')
  const hostPidFile = join(dir, 'host.pid')
  const unitScript = await gateFile(dir, 'unit.mjs', `
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.PID_FILE, String(process.pid))
console.log('unit-started')
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
`)
  const hostScript = await gateFile(dir, 'host.mjs', `
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.HOST_PID_FILE, String(process.pid))
console.log('host-started')
process.exit(1)
`)
  const logs = []
  let unitPid
  let hostPid
  let pre
  try {
    pre = await acquireLock(lockPath, ['pre-holder'])
    const running = runGates({
      graph: {
        ...graphOf([
          gate('unit', { resource: 'unit', args: [unitScript], env: { PID_FILE: unitPidFile } }),
          gate('host', { resource: 'host', args: [hostScript], env: { HOST_PID_FILE: hostPidFile } }),
        ]),
        resources: { host: 1, live: 1, unit: 1 },
      },
      mode: 'quick', cwd: repo, base: 'HEAD', ledgerDir: join(dir, 'ledgers'),
      failFast: true,
      timeoutKillGraceMs: 50, timeoutExitFallbackMs: 250,
      killProcess: () => {},
      processTreeOptions: {
        pollMs: 20,
        enumerate: async () => {
          const rows = [{ pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' }]
          if (existsSync(unitPidFile)) {
            const pid = Number(readFileSync(unitPidFile, 'utf8').trim())
            if (Number.isSafeInteger(pid) && pid > 1) {
              try { process.kill(pid, 0); rows.push({ pid, ppid: process.pid, pgid: pid, stat: 'S', startTime: 'unit-gate' }) } catch { /* exited */ }
            }
          }
          return rows
        },
        enumerateSync: () => [],
        killProcess: () => {},
      },
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      log: (line) => logs.push(line), errorLog: (line) => logs.push(line),
    })
    await waitForFile(unitPidFile)
    unitPid = readPidFile(unitPidFile)
    const preRecord = JSON.parse(readFileSync(lockPath, 'utf8'))
    assert.equal(preRecord.token, pre.token, 'runner acquired the lock before the pre-held lock was released')
    assert.equal(existsSync(hostPidFile), false, 'host gate started before the machine lock was acquired')
    await pre.release()
    pre = undefined
    const result = await withDeadline(running, 10_000, 'backfill run did not finish')
      .catch((error) => { throw new Error(`${String(error.message)}\n${logs.join('\n')}`) })
    assert.equal(result.exitCode, 1)
    hostPid = readPidFile(hostPidFile)
    const warn = logs.find((line) => /WARN machine lock retained/u.test(line))
    assert.ok(warn, logs.join('\n'))
    assert.match(warn, new RegExp(`targets: group ${String(unitPid)}(?:,|$)`, 'u'))
    assert.equal(warn.includes(`group ${String(hostPid)}`), false, warn)
    assert.equal(existsSync(lockPath), true, 'lock was removed while the pre-lock gate survived')
    await killFixture(unitPid)
    await waitPidGone(unitPid)
    await waitForGone(lockPath)
  } finally {
    if (pre !== undefined) await pre.release()
    if (unitPid !== undefined) await killFixture(unitPid)
    await rm(dir, { recursive: true, force: true })
  }
})
})
