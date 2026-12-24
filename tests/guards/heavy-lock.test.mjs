import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { holderIsAlive, parseLockArgs } from '../../scripts/dev/heavy-lock.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const lockScript = resolve(root, 'scripts/dev/heavy-lock.mjs')

/**
 * Isolate fixtures from the heavy wrapper that may be running this test file.
 * `coverage:layered` itself runs under `heavy-lock`, so its
 * `DSH_HEAVY_LOCK_HELD=1` would otherwise make every fixture wrapper bypass
 * its own lock. The nested test opts back in explicitly.
 */
function childEnvironment(env = {}) {
  const childEnv = { ...process.env, ...env }
  if (!Object.hasOwn(env, 'DSH_HEAVY_LOCK_HELD')) delete childEnv.DSH_HEAVY_LOCK_HELD
  return childEnv
}

function runWrapper(args, env = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [lockScript, ...args], {
      cwd: root,
      env: childEnvironment(env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.once('error', rejectRun)
    child.once('close', (code, signal) => resolveRun({ code, signal, stdout, stderr }))
  })
}

function waitForLine(stream, text, timeoutMs = 5_000) {
  return new Promise((resolveReady, rejectReady) => {
    let output = ''
    const timer = setTimeout(() => {
      cleanup()
      rejectReady(new Error(`timed out waiting for ${text}; output=${output}`))
    }, timeoutMs)
    const onData = (chunk) => {
      output += chunk.toString()
      if (output.includes(text)) {
        cleanup()
        resolveReady(output)
      }
    }
    const cleanup = () => {
      clearTimeout(timer)
      stream.off('data', onData)
    }
    stream.on('data', onData)
  })
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'cowork-heavy-lock-'))
  return { dir, lock: join(dir, 'heavy.lock'), events: join(dir, 'events.log') }
}

test('heavy lock parses a wait bound and a command after --', () => {
  assert.deepEqual(parseLockArgs(['--wait', '3', '--', 'node', '-e', 'process.exit(0)']), {
    waitSeconds: 3,
    command: ['node', '-e', 'process.exit(0)'],
  })
  assert.deepEqual(parseLockArgs(['--wait=0', '--', 'echo']), { waitSeconds: 0, command: ['echo'] })
  assert.throws(() => parseLockArgs(['node']), /expected --/)
  assert.throws(() => parseLockArgs(['--wait', '-1', '--', 'echo']), /non-negative integer/)
  assert.throws(() => parseLockArgs(['--']), /missing command/)
})

test('holder liveness accepts a live pid and rejects a missing pid', () => {
  assert.equal(holderIsAlive({ pid: process.pid }, () => true), true)
  assert.equal(holderIsAlive({ pid: 123 }, () => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' })
  }), false)
  assert.equal(holderIsAlive({ pid: '123' }), false)
})

test('no npm script wraps heavy-lock outside the runner', () => {
  const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
  const wrapped = Object.entries(pkg.scripts)
    .filter(([, command]) => String(command).includes('scripts/dev/heavy-lock.mjs'))
    .map(([name]) => name)
  assert.deepEqual(wrapped, [], `npm scripts must not wrap heavy-lock: ${wrapped.join(', ')}`)
  for (const name of [
    'test:browser',
    'coverage:layered',
    'test:e2e',
    'test:e2e:live',
    'test:e2e:bash',
    'test:budget',
    'test:negative-controls',
    'test:reproductions',
    'check:transcripts',
    'evidence:record',
    'test:mutation',
  ]) {
    assert.equal(typeof pkg.scripts[name], 'string', `${name} is missing`)
  }
})

test('two heavy commands serialize through one lock', async () => {
  const { dir, lock, events } = await fixture()
  try {
    const inner = [
      "const fs=require('fs')",
      "fs.appendFileSync(process.env.EVENTS,'start\\n')",
      "setTimeout(()=>{fs.appendFileSync(process.env.EVENTS,'end\\n')},150)",
    ].join(';')
    const args = ['--wait', '5', '--', process.execPath, '-e', inner]
    const env = { DSH_HEAVY_LOCK: lock, EVENTS: events }
    const results = await Promise.all([runWrapper(args, env), runWrapper(args, env)])
    assert.deepEqual(results.map((result) => result.code), [0, 0])
    assert.deepEqual(readFileSync(events, 'utf8').trim().split('\n'), ['start', 'end', 'start', 'end'])
    assert.equal(existsSync(lock), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a stale holder is reclaimed and removed', async () => {
  const { dir, lock } = await fixture()
  try {
    await writeFile(lock, `${JSON.stringify({ pid: 999_999_999, token: 'stale', command: ['stale'] })}\n`, 'utf8')
    const result = await runWrapper(
      ['--wait', '1', '--', process.execPath, '-e', 'process.exit(0)'],
      { DSH_HEAVY_LOCK: lock },
    )
    assert.equal(result.code, 0, result.stderr)
    assert.equal(existsSync(lock), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('nested runs execute directly without deleting the outer lock', async () => {
  const { dir, lock } = await fixture()
  try {
    const before = `${JSON.stringify({ pid: process.pid, token: 'outer', command: ['outer'] })}\n`
    await writeFile(lock, before, 'utf8')
    const result = await runWrapper(
      ['--wait', '0', '--', process.execPath, '-e', 'process.exit(0)'],
      { DSH_HEAVY_LOCK: lock, DSH_HEAVY_LOCK_HELD: '1' },
    )
    assert.equal(result.code, 0, result.stderr)
    assert.equal(readFileSync(lock, 'utf8'), before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the child exit code is passed through and the lock is released', async () => {
  const { dir, lock } = await fixture()
  try {
    const result = await runWrapper(
      ['--wait', '1', '--', process.execPath, '-e', 'process.exit(7)'],
      { DSH_HEAVY_LOCK: lock },
    )
    assert.equal(result.code, 7, result.stderr)
    assert.equal(existsSync(lock), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a termination signal reaches the child and releases the lock', async () => {
  const { dir, lock } = await fixture()
  // Install the listener before announcing `ready`: the test signals the wrapper
  // as soon as it reads that line, and a child that has not reached the listener
  // dies from the default SIGTERM disposition (wrapper exit 143, not 0).
  const inner = [
    "process.on('SIGTERM',()=>process.exit(0))",
    "process.stdout.write('ready\\n')",
    'setInterval(()=>{},1000)',
  ].join(';')
  const child = spawn(
    process.execPath,
    [lockScript, '--wait', '2', '--', process.execPath, '-e', inner],
    {
      cwd: root,
      env: childEnvironment({ DSH_HEAVY_LOCK: lock }),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  try {
    await waitForLine(child.stdout, 'ready')
    child.kill('SIGTERM')
    const result = await new Promise((resolveExit, rejectExit) => {
      child.once('error', rejectExit)
      child.once('close', (code, signal) => resolveExit({ code, signal }))
    })
    assert.equal(result.code, 0)
    assert.equal(existsSync(lock), false)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})
