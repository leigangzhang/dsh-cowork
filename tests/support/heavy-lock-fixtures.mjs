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
  assert.fail(message)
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

export function killSpawned(child) {
  if (child === undefined || child.pid === undefined) return
  const pid = assertSafePid(child.pid, 'spawned child PID')
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  try { process.kill(pid, 'SIGKILL') } catch { /* process already exited */ }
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
import { appendFileSync, readFileSync } from 'node:fs'
import { acquireLock } from ${JSON.stringify(lockUrl)}
const lockPath = process.env.LOCK_PATH
const out = process.env.OUT
const rounds = Number(process.env.ROUNDS)
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
for (let round = 0; round < rounds; round += 1) {
  const lock = await acquireLock(lockPath, ['contender', String(process.pid)], {
    waitSeconds: 15,
    checkpoint: async (name) => {
      if (name === 'claim-acquired') await delay(Number(process.env.CLAIM_HOLD_MS ?? '0'))
    },
  })
  appendFileSync(out, 'ENTER ' + lock.token + ' ' + String(process.pid) + '\\n')
  let lost = false
  const started = Date.now()
  while (Date.now() - started < 30) {
    await delay(5)
    let token = null
    try {
      token = JSON.parse(readFileSync(lockPath, 'utf8')).token
    } catch {
      token = null
    }
    if (token !== lock.token) {
      lost = true
      break
    }
  }
  appendFileSync(out, (lost ? 'LOST ' : 'HELD ') + lock.token + ' ' + String(process.pid) + '\\n')
  await lock.release()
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

export function runnerSource() {
  return `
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
  onReady: () => process.send?.('ready'),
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
