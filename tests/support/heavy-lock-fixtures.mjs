import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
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
import { acquireLock, holderIsAlive, probeTargetAlive, readProcessStart, readPsProcessStart, LOCK_MAX_BYTES } from '../../scripts/dev/heavy-lock.mjs'
import { runGates } from '../../tools/gates/scheduler.mjs'
import { formatResidualTargets, writeTargetRegistration } from '../../tools/gates/lock.mjs'
import { assertSafePid, killIfAlive, TEST_PGID, parseTestPgid } from '../support/fixture-process.mjs'
import { withDeadline } from '../support/deadline.mjs'

/** Shared fixtures for heavy-lock guard tests. */
export const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const lockUrl = pathToFileURL(resolve(root, 'scripts/dev/heavy-lock.mjs')).href
export const schedulerUrl = pathToFileURL(resolve(root, 'tools/gates/scheduler.mjs')).href
export const node = process.execPath
let repo = ''

export async function initFixtureRepo() {
  repo = await mkdtemp(join(tmpdir(), 'heavy-lock-hardening-repo-'))
  await writeFile(join(repo, 'README.md'), '# fixture repository\n')
  await new Promise((resolveRun, rejectRun) => {
    const init = spawn('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    init.once('error', rejectRun)
    init.once('close', (code) => {
      if (code !== 0) {
        rejectRun(new Error(`git init exited with ${String(code)}`))
        return
      }
      const add = spawn('git', ['add', 'README.md'], { cwd: repo })
      add.once('close', (addCode) => {
        if (addCode !== 0) {
          rejectRun(new Error(`git add exited with ${String(addCode)}`))
          return
        }
        const commit = spawn('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'base'], { cwd: repo })
        commit.once('close', (commitCode) => {
          if (commitCode === 0) resolveRun()
          else rejectRun(new Error(`git commit exited with ${String(commitCode)}`))
        })
      })
    })
  })
  return repo
}

export async function cleanupFixtureRepo() {
  if (repo !== '') await rm(repo, { recursive: true, force: true })
  repo = ''
}

export function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra }
  if (!Object.hasOwn(extra, 'DSH_HEAVY_LOCK_HELD')) delete env.DSH_HEAVY_LOCK_HELD
  if (!Object.hasOwn(extra, 'GITHUB_STEP_SUMMARY')) delete env.GITHUB_STEP_SUMMARY
  if (!Object.hasOwn(extra, 'GITHUB_ACTIONS')) delete env.GITHUB_ACTIONS
  return env
}

export function gate(id, spec = {}) {
  return {
    id, label: id, command: node, args: ['-e', ''], env: {}, needs: [], after: [],
    resource: 'host', exclusive: false, reach: [], inputs: [], reuse: 'never',
    requiresBuild: false, shards: 0, allowFailure: false, testGate: false, retries: 0,
    retryReason: null, releaseLane: null, base: 'none', cleanupBudgetMs: 15_000,
    summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
    ...spec,
  }
}

export function graphOf(gates) {
  return { gates, modes: { quick: gates.map((item) => item.id) }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
}

export async function gateFile(dir, name, source) {
  const path = join(dir, name)
  await writeFile(path, source, 'utf8')
  return path
}


export function runModuleFile(file, env, timeoutMs = 10_000) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(node, [file], { cwd: repo, env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      rejectRun(new Error(`module ${file} timed out: ${stderr}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.once('error', (error) => { clearTimeout(timer); rejectRun(error) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolveRun({ code, signal, stdout, stderr })
    })
  })
}

export async function waitFor(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 20))
  }
  assert.fail(typeof message === 'function' ? message() : message)
}

export async function waitForFile(path, timeoutMs = 5_000) {
  await waitFor(() => existsSync(path), timeoutMs, `file ${path} did not appear`)
}

export async function waitForGone(path, timeoutMs = 5_000) {
  await waitFor(() => !existsSync(path), timeoutMs, `path ${path} did not disappear`)
}

export async function waitForLockRecord(path, predicate = () => true, timeoutMs = 5_000) {
  let record
  await waitFor(() => {
    try {
      record = JSON.parse(readFileSync(path, 'utf8'))
      return predicate(record)
    } catch {
      return false
    }
  }, timeoutMs, `lock record at ${path} did not match`)
  return record
}

export function readPidFile(path) {
  return assertSafePid(Number(readFileSync(path, 'utf8').trim()), 'fixture PID')
}

/** Cache events so a fast child can finish before the parent awaits its result. */
export function observeChild(child) {
  const events = []
  const wake = new Set()
  let failure
  let exited
  let closed
  const notify = () => {
    for (const check of wake) check()
  }
  child.on('message', (event) => {
    events.push(event)
    notify()
  })
  child.on('error', (error) => {
    failure = error
    notify()
  })
  child.once('exit', (code, signal) => {
    exited = { code, signal }
    notify()
  })
  child.once('close', (code, signal) => {
    closed = { code, signal }
    notify()
  })
  const wait = (predicate, label, timeoutMs = 5_000) => new Promise((resolveWait, rejectWait) => {
    const finish = (callback, value) => {
      clearTimeout(timer)
      wake.delete(check)
      callback(value)
    }
    const check = () => {
      const value = predicate()
      if (value !== undefined) finish(resolveWait, value)
      else if (failure || closed) finish(rejectWait, failure ?? new Error(`child closed before ${label}`))
    }
    const timer = setTimeout(() => finish(rejectWait, new Error(`timed out waiting for ${label}`)), timeoutMs)
    wake.add(check)
    check()
  })
  return {
    child, events,
    event: (type) => wait(() => events.find((event) => event?.type === type), type),
    exit: (timeoutMs) => wait(() => exited, 'child exit', timeoutMs),
    close: (timeoutMs) => wait(() => closed, 'child close', timeoutMs),
  }
}

function groupOf(pid) {
  const result = spawnSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1_000 })
  return parseTestPgid(result)
}

function ownerAlive(owner) {
  return owner.exitCode === null && owner.signalCode === null && !owner.exited
}

function matchesGroup(member, observed, group) {
  return Boolean(member.start) && !member.exited && observed?.start === member.start && observed.group === group
}

/** A matching PID and start time cannot restore authority after a parent exits. */
function maySignalGroup(owner, target, inspect) {
  if (!ownerAlive(owner) || !target?.start || target.exited || !owner.start) return false
  const parent = inspect(owner.pid)
  const child = inspect(target.pid)
  return ownerAlive(owner) && matchesGroup(owner, parent, owner.pid) && matchesGroup(target, child, owner.pid)
}

export function signalOwnedGroup(owner, target, inspect = inspectProcess, signal = process.kill) {
  if (!maySignalGroup(owner, target, inspect)) return false
  signal(-assertSafePid(owner.pid), 'SIGKILL')
  return true
}

function inspectProcess(pid) {
  return { start: readProcessStart(pid), group: groupOf(pid) }
}

async function recoverOwner(error, wrapper, owner, target) {
  const errors = [error]
  // The inherited stdin is an independent control channel even if the wrapper exits.
  try {
    signalOwnedGroup(owner, target)
  } catch (signalError) {
    errors.push(signalError)
  } finally {
    wrapper.child.stdin.end()
  }
  const exits = await Promise.allSettled([wrapper.exit(), target && waitPidGone(target.pid, 3_000)])
  for (const result of exits) if (result.status === 'rejected') errors.push(result.reason)
  if (errors.length > 1) throw new AggregateError(errors, 'wrapper cleanup failed')
  throw error
}

export function startLockOwner(cwd, lockPath, { refuseSignal = false } = {}) {
  const targetSource = `
process.on('SIGTERM', () => {
  console.log('stopped')
  if (!${refuseSignal}) process.exit(0)
})
process.stdin.on('end', () => process.exit(0))
process.stdin.resume()
console.log('ready', process.pid)
`
  const wrapper = observeChild(spawn(node, [resolve(root, 'scripts/dev/heavy-lock.mjs'), '--wait', '5', '--', node, '-e', targetSource], {
    cwd, env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }), detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  }))
  const { child } = wrapper
  let output = ''
  let target
  let stopping
  child.stdout.on('data', (chunk) => { output += chunk })
  child.stdin.on('error', (error) => { if (error.code !== 'EPIPE') child.emit('error', error) })
  const owner = { pid: assertSafePid(child.pid), start: readProcessStart(child.pid),
    get exitCode() { return child.exitCode }, get signalCode() { return child.signalCode } }
  child.once('exit', () => { owner.exited = true })

  async function ready() {
    await waitFor(() => /^ready \d+\n/u.test(output), 5_000, 'wrapper target did not report readiness')
    const pid = assertSafePid(Number(output.split(/\s+/u)[1]), 'target PID')
    target = { pid, start: readProcessStart(pid) }
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, owner.pid)
    assert.equal(child.exitCode, null)
    return { owner: owner.pid, target: pid }
  }

  async function finish() {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    try {
      assert.deepEqual(await wrapper.close(), { code: 0, signal: null })
      if (target) {
        assert.match(output, /stopped\n/u)
        await waitPidGone(target.pid, 3_000)
        target.exited = true
      }
      await waitForGone(lockPath, 3_000)
    } catch (error) {
      await recoverOwner(error, wrapper, owner, target)
    }
  }
  return { ready, stop: () => { stopping ??= finish(); return stopping } }
}

/** Keep the primary assertion visible even if multiple independent cleanups fail. */
export async function settleFixture(primary, cleanups, remove) {
  const results = await Promise.allSettled(cleanups.map(async (cleanup) => cleanup()))
  const errors = primary ? [primary] : []
  for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
  if (results.every((result) => result.status === 'fulfilled')) {
    try { await remove() } catch (error) { errors.push(error) }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, 'fixture failed during cleanup')
}

export function killSpawned(child) {
  if (child === undefined || child.pid === undefined) return
  if (child.exitCode !== null || child.signalCode !== null) return
  assertSafePid(child.pid, 'spawned child PID')
  child.kill('SIGKILL')
}

export async function killFixture(pid) {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) return
  if (TEST_PGID === undefined) {
    const safePid = assertSafePid(pid, 'fixture PID')
    try { process.kill(safePid, 'SIGKILL') } catch (error) { if (error?.code !== 'ESRCH') throw error }
    return
  }
  await killIfAlive(pid)
}

export async function waitChildClose(child, timeoutMs = 8_000) {
  return withDeadline(new Promise((resolveClose) => {
    child.once('close', (code, signal) => resolveClose({ code, signal }))
  }), timeoutMs, `child ${String(child.pid)} did not close`)
}

export async function waitPidGone(pid, timeoutMs = 5_000) {
  await waitFor(() => {
    try { process.kill(pid, 0); return false } catch { return true }
  }, timeoutMs, `fixture PID ${String(pid)} did not exit`)
}

export function exitedPid() {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(node, ['-e', ''])
    child.once('error', rejectRun)
    child.once('close', () => resolveRun(child.pid))
  })
}

export const EMPTY_TREE = Object.freeze({
  pollMs: 20,
  enumerate: async () => [],
  enumerateSync: () => [],
})

export function takeoverHelperSource() {
  return `
import { existsSync, writeFileSync } from 'node:fs'
import { acquireLock } from ${JSON.stringify(lockUrl)}
const lockPath = process.env.LOCK_PATH
const marker = process.env.MARKER ?? ''
const resumeFile = process.env.RESUME_FILE ?? ''
const holdUntil = process.env.HOLD_UNTIL ?? ''
const pauseAt = (process.env.PAUSE_AT ?? '').split(',').filter(Boolean)
const pauseDepth = Number(process.env.PAUSE_DEPTH ?? '0')
const waitForFile = (file) => new Promise((resolve) => {
  const timer = setInterval(() => {
    if (!existsSync(file)) return
    clearInterval(timer)
    resolve()
  }, 10)
})
const checkpoint = async (name, detail) => {
  if (name === 'busy' && marker !== '') writeFileSync(marker + '.busy', String(process.pid))
  if (!pauseAt.includes(name) || (detail?.depth ?? 0) !== pauseDepth) return
  writeFileSync(marker + '.' + name, String(process.pid))
  await waitForFile(resumeFile + '.' + name)
}
const lock = await acquireLock(lockPath, ['helper', process.env.ROLE ?? 'helper'], {
  waitSeconds: Number(process.env.WAIT_SECONDS ?? '8'),
  checkpoint,
})
if (marker !== '') writeFileSync(marker + '.acquired', String(process.pid))
if (holdUntil !== '') await waitForFile(holdUntil)
await lock.release()
process.exit(0)
`
}

export function contenderSource() {
  return `
import { appendFileSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { acquireLock } from ${JSON.stringify(lockUrl)}
const lockPath = process.env.LOCK_PATH
const out = process.env.OUT
const rounds = Number(process.env.ROUNDS)
const resume = process.env.RESUME
async function pause(event) {
  const barrier = resume + '.' + event
  if (existsSync(barrier)) return
  writeFileSync(out + '.' + event, String(process.pid))
  while (!existsSync(barrier)) await new Promise((resolve) => setTimeout(resolve, 10))
}
let probe
process.on('message', (message) => { probe = message })
for (let round = 0; round < rounds; round += 1) {
  const started = performance.now()
  process.send({ type: 'attempt', round })
  const lock = await acquireLock(lockPath, ['contender', String(process.pid)], {
    waitSeconds: 15,
    checkpoint: async (name, { holderPid }) => {
      if (name === 'claim-acquired') await pause('claim')
      if (name === 'busy' && holderPid !== undefined && probe?.owner === holderPid) {
        // Another waiter can unblock the holder before this callback runs.
        const observation = { type: 'busy', holderPid, ownerRound: probe.ownerRound, sample: probe.sample }
        probe = undefined
        process.send(observation)
      }
    },
  })
  const waitMs = performance.now() - started
  appendFileSync(out, 'ENTER ' + lock.token + ' ' + String(process.pid) + '\\n')
  process.send({ type: 'held', round, waitMs, token: lock.token })
  let lost = false
  for (let sample = 0; sample < 6; sample += 1) {
    while (probe?.sample !== sample || probe.ownerRound !== round) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    probe = undefined
    const token = JSON.parse(readFileSync(lockPath, 'utf8')).token
    if (token !== lock.token) {
      lost = true
      break
    }
    process.send({ type: 'sampled', round, sample })
  }
  appendFileSync(out, (lost ? 'LOST ' : 'HELD ') + lock.token + ' ' + String(process.pid) + '\\n')
  await lock.release()
  process.send({ type: 'released', round, lost })
}
process.exit(0)
`
}

export function stubbornGateSource() {
  return `
import { writeFileSync } from 'node:fs'
writeFileSync(process.env.PID_FILE, String(process.pid))
writeFileSync(process.env.PID_FILE + '.gate', String(process.pid))
console.log('started')
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
`
}

export function residualGateSource() {
  return `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
writeFileSync(process.env.PID_FILE, String(child.pid))
writeFileSync(process.env.PID_FILE + '.gate', String(process.pid))
console.log('started')
setTimeout(() => process.exit(0), 100)
`
}

export function detachedPipeGateSource() {
  return `
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: ['ignore', 'inherit', 'inherit'],
})
child.unref()
writeFileSync(process.env.PID_FILE, String(child.pid))
writeFileSync(process.env.PID_FILE + '.gate', String(process.pid))
console.log('started')
const timer = setInterval(() => {
  if (!existsSync(process.env.SAMPLE_FILE)) return
  clearInterval(timer)
  setTimeout(() => process.exit(0), 20)
}, 10)
`
}

export function runnerSource(observeLock = false) {
  const ready = "() => process.send?.('ready')"
  const observer = observeLock ? `withLockObserver(${ready}, (event) => process.send(event))` : ready
  return `
import { withLockObserver } from ${JSON.stringify(new URL('../../tools/gates/lock.mjs', import.meta.url).href)}
import { runGates } from ${JSON.stringify(schedulerUrl)}
const gate = {
  id: 'g', label: 'g', command: process.execPath, args: [process.env.GATE_SCRIPT],
  env: { PID_FILE: process.env.PID_FILE }, needs: [], after: [], resource: 'host', exclusive: false,
  reach: [], inputs: [], reuse: 'never', requiresBuild: false, shards: 0, allowFailure: false,
  testGate: false, retries: 0, retryReason: null, releaseLane: null, base: 'none',
  cleanupBudgetMs: 15_000, summary: 'gate', prepare: null, hostRole: null, timeoutMs: null,
}
const graph = { gates: [gate], modes: { quick: ['g'] }, resources: { host: 1, live: 1 }, releaseLanes: ['unit'] }
const env = { ...process.env, DSH_HEAVY_LOCK: process.env.LOCK_PATH, PID_FILE: process.env.PID_FILE }
delete env.DSH_HEAVY_LOCK_HELD
delete env.GITHUB_STEP_SUMMARY
delete env.GITHUB_ACTIONS
const noKill = () => {}
const result = await runGates({
  graph, mode: 'quick', cwd: process.env.REPO, base: 'HEAD', ledgerDir: process.env.LEDGER_DIR,
  timeoutKillGraceMs: Number(process.env.GRACE_MS ?? '50'),
  timeoutExitFallbackMs: Number(process.env.FALLBACK_MS ?? '150'),
  killProcess: noKill,
  processTreeOptions: { pollMs: 20, enumerate: async () => [], enumerateSync: () => [], killProcess: noKill },
  env, log: (line) => console.error(line), errorLog: (line) => console.error(line),
  onReady: ${observer},
})
process.exitCode = result.exitCode
`
}

export function rowsFromPidFiles(pidFile, detached = false) {
  try {
    const gatePid = Number(readFileSync(`${pidFile}.gate`, 'utf8').trim())
    const childPid = Number(readFileSync(pidFile, 'utf8').trim())
    if (!Number.isSafeInteger(gatePid) || gatePid <= 1 || !Number.isSafeInteger(childPid) || childPid <= 1) return []
    const rows = [{ pid: process.pid, ppid: process.ppid, pgid: process.pid, stat: 'S', startTime: 'fixture-runner' }]
    try { process.kill(gatePid, 0); rows.push({ pid: gatePid, ppid: process.pid, pgid: gatePid, stat: 'S', startTime: 'fixture-gate' }) } catch { /* leader exited */ }
    try {
      process.kill(childPid, 0)
      rows.push({
        pid: childPid,
        ppid: gatePid,
        pgid: detached ? childPid : gatePid,
        stat: 'S',
        startTime: 'fixture-child',
      })
    } catch { /* child exited */ }
    return rows
  } catch {
    return []
  }
}
