import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { runGates, TIMEOUT_KILL_GRACE_MS } from '../../tools/gates/runner.mjs'
import { CLEANUP_FORCE_EXIT_MS, SHUTDOWN_TIMEOUT_MS } from '../../scripts/evidence/dsh-host-session.mjs'

/**
 * Per-gate timeout behavior of `tools/gates/runner.mjs`.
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
    shards: 0,
    allowFailure: false,
    testGate: false,
    retries: 0,
    retryReason: null,
    releaseLane: null,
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

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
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
  if (pid !== undefined && isAlive(pid)) {
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // The fixture process already exited.
      }
    }
  }
}

const SPAWNING_GATE = `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
console.log('hung-before-timeout')
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
writeFileSync(process.env.PID_FILE, String(child.pid))
setInterval(() => {}, 1000)
`

const STUBBORN_GATE = `
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
console.log('stubborn-before-timeout')
process.on('SIGTERM', () => {})
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
writeFileSync(process.env.PID_FILE, String(child.pid))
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
  assertTimeoutGraceCoversCleanup(TIMEOUT_KILL_GRACE_MS)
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
      killGraceMs: 100,
      commandsFile: commandsPath,
      env: cleanEnv({ GITHUB_STEP_SUMMARY: summaryPath, PID_FILE: pidFile }),
      log: (line) => logs.push(line),
    })
    grandchildPid = Number(await readFile(pidFile, 'utf8'))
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
    await killIfAlive(grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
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
      killGraceMs: 120,
      env: cleanEnv({ PID_FILE: pidFile }),
      log: (line) => logs.push(line),
    })
    grandchildPid = Number(await readFile(pidFile, 'utf8'))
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
    await killIfAlive(grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a timed-out heavy-lock wrapped gate still releases the machine lock', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'gate-timeout-lock-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'grandchild.pid')
  const script = await fixture('locked-gate.mjs', SPAWNING_GATE)
  let grandchildPid
  try {
    const graph = graphOf([
      gate('locked', {
        args: [lockScript, '--', node, script],
        resource: 'host',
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
      killGraceMs: 100,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath, PID_FILE: pidFile }),
    })
    grandchildPid = Number(await readFile(pidFile, 'utf8'))
    assert.equal(result.exitCode, 1)
    const locked = result.ledger.gates.find((entry) => entry.id === 'locked')
    assert.equal(locked.state, 'failed')
    assert.equal(locked.skipReason, 'timeout after 400ms')
    assert.equal(await waitUntilGone(grandchildPid), true, `grandchild ${String(grandchildPid)} survived the timeout`)
    assert.equal(existsSync(lockPath), false, 'the machine lock outlived the timed-out host gate')
  } finally {
    await killIfAlive(grandchildPid)
    await rm(dir, { recursive: true, force: true })
  }
})
