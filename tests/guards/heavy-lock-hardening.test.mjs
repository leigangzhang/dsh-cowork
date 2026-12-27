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

/** Atomic heavy-lock lock acquisition, claims, and takeover guards. */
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

describe('heavy lock hardening', { concurrency: 4 }, () => {
test('holder liveness handles pid reuse, EPERM, missing start identity, and malformed targets', () => {
  const perms = () => { const error = new Error('operation not permitted'); error.code = 'EPERM'; throw error }
  assert.equal(holderIsAlive({ pid: 123, processStart: 'a' }, () => true, () => 'b'), false)
  assert.equal(holderIsAlive({ pid: 123, processStart: 'a' }, () => true, () => null), true)
  assert.equal(holderIsAlive({ pid: 123 }, perms, () => 'b'), true)
  assert.equal(holderIsAlive({ pid: 123, processStart: 'a' }, perms, () => 'b'), false)
  assert.equal(holderIsAlive({ pid: 0 }, () => true), false)
  assert.equal(holderIsAlive(null, () => true), false)
  assert.equal(probeTargetAlive({ kind: 'group', id: 7 }, () => true), true)
  assert.equal(probeTargetAlive({ kind: 'group', id: 7 }, () => { throw Object.assign(new Error(), { code: 'ESRCH' }) }), false)
  assert.equal(probeTargetAlive({ kind: 'group', id: 7 }, perms), false)
  assert.equal(probeTargetAlive({ kind: 'pid', id: 7 }, perms), true)
  assert.equal(probeTargetAlive({ kind: 'pid', id: 7 }, () => { throw Object.assign(new Error(), { code: 'ESRCH' }) }), false)
})

test('lock records are atomically published, carry the contract fields, and only release their own token', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-record-'))
  const lockPath = join(dir, 'heavy.lock')
  try {
    const held = await acquireLock(lockPath, ['echo', 'ok'])
    const record = JSON.parse(await readFile(lockPath, 'utf8'))
    assert.equal(record.pid, process.pid)
    assert.equal(record.token, held.token)
    assert.deepEqual(record.command, ['echo', 'ok'])
    assert.equal(Number.isNaN(Date.parse(record.startedAt)), false)
    assert.equal(Object.hasOwn(record, 'processStart'), true)
    assert.deepEqual(readdirSync(dir), ['heavy.lock'])
    const foreign = { ...record, token: 'foreign-token' }
    await writeFile(lockPath, `${JSON.stringify(foreign)}\n`)
    await held.release()
    assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).token, 'foreign-token')
    await writeFile(lockPath, `${JSON.stringify(record)}\n`)
    await held.release()
    assert.equal(existsSync(lockPath), false)
    await held.release()
    assert.equal(existsSync(lockPath), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('abnormal lock paths are refused or timed out without deletion or following links', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-abnormal-'))
  try {
    const target = join(dir, 'target.txt')
    await writeFile(target, 'keep')
    const link = join(dir, 'link.lock')
    symlinkSync(target, link)
    await assert.rejects(acquireLock(link, ['x'], { waitSeconds: 1 }), /symbolic link/u)
    assert.equal(readFileSync(target, 'utf8'), 'keep')
    assert.equal(lstatSync(link).isSymbolicLink(), true)

    const dirLock = join(dir, 'dir.lock')
    mkdirSync(dirLock)
    await assert.rejects(acquireLock(dirLock, ['x'], { waitSeconds: 1 }), /directory/u)
    assert.equal(lstatSync(dirLock).isDirectory(), true)

    const badInputs = [
      ['malformed', '{not json'],
      ['no-pid', '{"pid":0}\n'],
      ['string-pid', '{"pid":"123"}\n'],
      ['large', 'x'.repeat(LOCK_MAX_BYTES + 1)],
    ]
    for (const [name, raw] of badInputs) {
      const path = join(dir, `${name}.lock`)
      await writeFile(path, raw)
      const started = Date.now()
      await assert.rejects(acquireLock(path, ['x'], { waitSeconds: 0.25 }), /timed out after 0\.25s/u)
      assert.ok(Date.now() - started < 1_000, `${name} did not respect the total wait bound`)
      assert.equal(readFileSync(path, 'utf8'), raw)
    }

    const livePath = join(dir, 'live-old.lock')
    await writeFile(livePath, `${JSON.stringify({ pid: process.pid, token: 'old' })}\n`)
    await assert.rejects(acquireLock(livePath, ['x'], { waitSeconds: 0.2 }), new RegExp(`held by pid ${String(process.pid)}`, 'u'))
    assert.equal(JSON.parse(readFileSync(livePath, 'utf8')).token, 'old')

    const stalePath = join(dir, 'stale-old.lock')
    const deadPid = await exitedPid()
    await writeFile(stalePath, `${JSON.stringify({ pid: deadPid, token: 'dead' })}\n`)
    const recovered = await acquireLock(stalePath, ['recover'], { waitSeconds: 2 })
    const recoveredRecord = JSON.parse(readFileSync(stalePath, 'utf8'))
    assert.notEqual(recoveredRecord.token, 'dead')
    assert.equal(recoveredRecord.token, recovered.token)
    await recovered.release()
    assert.equal(existsSync(stalePath), false)
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('malformed record grace and all wait branches use monotonic deadlines and refuse unreadable paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-grace-'))
  try {
    const future = join(dir, 'future.lock')
    await writeFile(future, '{not json')
    const futureTime = new Date(Date.now() + 60_000)
    await utimes(future, futureTime, futureTime)
    const futureStarted = Date.now()
    const futureHeld = await withDeadline(acquireLock(future, ['future'], { waitSeconds: 2 }), 5_000, 'future mtime grace did not expire')
    const futureElapsed = Date.now() - futureStarted
    assert.ok(futureElapsed < 1_800, `future mtime grace took ${String(futureElapsed)}ms instead of the monotonic grace`)
    assert.equal(JSON.parse(readFileSync(future, 'utf8')).pid, process.pid)
    await futureHeld.release()
    assert.equal(existsSync(future), false)

    const rollback = join(dir, 'rollback.lock')
    await writeFile(rollback, '{still not json')
    const rollbackOut = join(dir, 'rollback.json')
    const rollbackRelease = join(dir, 'rollback.release')
    const rollbackHelper = await gateFile(dir, 'clock-rollback.mjs', `
import { existsSync, writeFileSync } from 'node:fs'
import { acquireLock } from ${JSON.stringify(lockUrl)}
const realNow = Date.now
Date.now = () => realNow() - 3_600_000
const started = realNow()
const held = await acquireLock(process.env.LOCK_PATH, ['rollback'], { waitSeconds: 2 })
writeFileSync(process.env.OUT_FILE, JSON.stringify({ pid: process.pid, token: held.token, elapsed: realNow() - started }))
while (!existsSync(process.env.RELEASE_FILE)) await new Promise((resolveWait) => setTimeout(resolveWait, 10))
await held.release()
`)
    const rollbackStarted = Date.now()
    const rollbackChild = spawn(node, [rollbackHelper], {
      env: cleanEnv({ LOCK_PATH: rollback, OUT_FILE: rollbackOut, RELEASE_FILE: rollbackRelease }),
      stdio: 'ignore',
    })
    try {
      await withDeadline(waitForFile(rollbackOut), 5_000, 'clock rollback blocked stale takeover')
      const elapsed = Date.now() - rollbackStarted
      assert.ok(elapsed < 1_800, `clock rollback grace took ${String(elapsed)}ms instead of the monotonic grace`)
      assert.equal(JSON.parse(readFileSync(rollback, 'utf8')).pid, rollbackChild.pid)
      writeFileSync(rollbackRelease, 'release')
      const rollbackExit = await waitChildClose(rollbackChild, 5_000)
      assert.equal(rollbackExit.code, 0)
    } finally {
      killSpawned(rollbackChild)
    }
    assert.equal(existsSync(rollback), false)

    const zero = join(dir, 'zero.lock')
    await writeFile(zero, '{bad')
    const zeroStarted = Date.now()
    await assert.rejects(acquireLock(zero, ['zero'], { waitSeconds: 0 }), /timed out after 0s/u)
    assert.ok(Date.now() - zeroStarted < 500, 'a zero wait did not enforce its deadline immediately')
    assert.equal(readFileSync(zero, 'utf8'), '{bad')

    const liveZero = join(dir, 'live-zero.lock')
    await writeFile(liveZero, `${JSON.stringify({ pid: process.pid, token: 'live' })}\n`)
    await assert.rejects(acquireLock(liveZero, ['live'], { waitSeconds: 0 }), new RegExp(`held by pid ${String(process.pid)}`, 'u'))

    const readonlyDir = join(dir, 'readonly')
    mkdirSync(readonlyDir)
    await chmod(readonlyDir, 0o500)
    try {
      await assert.rejects(acquireLock(join(readonlyDir, 'x.lock'), ['x'], { waitSeconds: 0.2 }), /EACCES|permission denied/iu)
    } finally {
      await chmod(readonlyDir, 0o700)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a paused contender cannot delete a lock taken over after its claim was released', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-race-'))
  const lockPath = join(dir, 'heavy.lock')
  const markerA = join(dir, 'a')
  const resumeA = join(dir, 'resume-a')
  const holdB = join(dir, 'hold-b')
  const helper = await gateFile(dir, 'helper.mjs', takeoverHelperSource())
  try {
    const stalePid = await exitedPid()
    await writeFile(lockPath, `${JSON.stringify({ pid: stalePid, token: 'stale' })}\n`)
    const paused = spawn(node, [helper], {
      env: cleanEnv({
        LOCK_PATH: lockPath, MARKER: markerA, RESUME_FILE: resumeA, PAUSE_AT: 'before-claim,claim-acquired',
        ROLE: 'A', WAIT_SECONDS: '10',
      }),
      stdio: 'ignore',
    })
    try {
      await waitForFile(`${markerA}.before-claim`)
      const b = spawn(node, [helper], {
        env: cleanEnv({ LOCK_PATH: lockPath, ROLE: 'B', HOLD_UNTIL: holdB, WAIT_SECONDS: '10' }),
        stdio: 'ignore',
      })
      try {
        const bRecord = await waitForLockRecord(lockPath, (record) => record.pid === b.pid)
        writeFileSync(`${resumeA}.before-claim`, 'go')
        await waitForFile(`${markerA}.claim-acquired`)
        const whileClaimed = JSON.parse(readFileSync(lockPath, 'utf8'))
        assert.equal(whileClaimed.token, bRecord.token)
        writeFileSync(`${resumeA}.claim-acquired`, 'go')
        await waitFor(
          () => !readdirSync(dir).some((name) => name.includes('.takeover-')),
          2_000,
          'A did not release its claim after seeing B live',
        )
        const afterRace = JSON.parse(readFileSync(lockPath, 'utf8'))
        assert.equal(afterRace.token, bRecord.token, 'A removed or replaced the live holder lock')
        assert.equal(paused.exitCode, null)
        writeFileSync(holdB, 'release')
        const bExit = await waitChildClose(b)
        assert.equal(bExit.code, 0)
        const aExit = await waitChildClose(paused)
        assert.equal(aExit.code, 0)
        assert.equal(existsSync(lockPath), false)
      } finally {
        killSpawned(b)
      }
    } finally {
      killSpawned(paused)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a killed claim holder is recovered without touching the stale lock twice', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-claim-kill-'))
  const lockPath = join(dir, 'heavy.lock')
  const marker = join(dir, 'claim')
  const helper = await gateFile(dir, 'helper.mjs', takeoverHelperSource())
  let holder
  try {
    const stalePid = await exitedPid()
    await writeFile(lockPath, `${JSON.stringify({ pid: stalePid, token: 'stale' })}\n`)
    holder = spawn(node, [helper], {
      env: cleanEnv({
        LOCK_PATH: lockPath, MARKER: marker, RESUME_FILE: join(dir, 'resume'),
        PAUSE_AT: 'claim-acquired', ROLE: 'claim-holder', WAIT_SECONDS: '10',
      }),
      stdio: 'ignore',
    })
    await waitForFile(`${marker}.claim-acquired`)
    const claims = readdirSync(dir).filter((name) => name.includes('.takeover-'))
    assert.equal(claims.length, 1)
    holder.kill('SIGKILL')
    await waitChildClose(holder)
    assert.equal(existsSync(join(dir, claims[0])), true)
    const recovered = await acquireLock(lockPath, ['recover'], { waitSeconds: 3 })
    assert.equal(existsSync(join(dir, claims[0])), false)
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, recovered.token)
    await recovered.release()
    assert.equal(existsSync(lockPath), false)
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
  } finally {
    killSpawned(holder)
    await rm(dir, { recursive: true, force: true })
  }
})

function randomGenerator(seed) {
  let state = seed
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x100000000
  }
}

async function spawnContenders(dir, lockPath, script, count, rounds) {
  const children = []
  for (let index = 0; index < count; index += 1) {
    const out = join(dir, `out-${String(index)}.txt`)
    writeFileSync(out, '')
    const child = spawn(node, [script], {
      env: cleanEnv({ LOCK_PATH: lockPath, OUT: out, ROUNDS: String(rounds), CLAIM_HOLD_MS: '80' }),
      stdio: 'ignore',
    })
    children.push({ child, out })
  }
  return children
}

async function killClaimHolders(dir, children, killed) {
  let claimKills = 0
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const claimName = readdirSync(dir).find((name) => name.includes('.takeover-'))
    if (claimName === undefined) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 15))
      continue
    }
    let claimPid
    try { claimPid = JSON.parse(readFileSync(join(dir, claimName), 'utf8')).pid } catch { claimPid = undefined }
    const pick = children.find(({ child }) =>
      child.pid === claimPid && child.exitCode === null && child.signalCode === null)
    if (pick !== undefined) {
      pick.child.kill('SIGKILL')
      killed.add(pick)
      claimKills += 1
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  return claimKills
}

function liveContenders(children, killed) {
  return children.filter((item) =>
    item.child.exitCode === null && item.child.signalCode === null && !killed.has(item))
}

async function killRandomContenders(children, killed, nextRandom) {
  for (const delayMs of [60, 140]) {
    await new Promise((resolveWait) => setTimeout(resolveWait, delayMs))
    const alive = liveContenders(children, killed)
    if (alive.length <= 2) continue
    const pick = alive[Math.floor(nextRandom() * alive.length) % alive.length]
    pick.child.kill('SIGKILL')
    killed.add(pick)
  }
}

async function collectContenderExits(children, killed) {
  for (const item of children) {
    if (item.child.exitCode === null && item.child.signalCode === null) {
      const exit = await waitChildClose(item.child, 10_000)
      if (!killed.has(item)) assert.equal(exit.code, 0, `survivor exited with ${String(exit.code)}`)
    }
  }
}

function assertContenderOutcomes(children, killed, rounds) {
  for (const item of children) {
    const lines = readFileSync(item.out, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(lines.some((line) => line.startsWith('LOST ')), false, `holder lost its lock: ${lines.join(', ')}`)
    if (!killed.has(item)) {
      assert.equal(lines.filter((line) => line.startsWith('HELD ')).length, rounds, `survivor missed a round: ${lines.join(', ')}`)
    }
  }
}

test('random contention and claim or holder kills never lose the lock or leave stale claims', { timeout: 25_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-random-'))
  const lockPath = join(dir, 'heavy.lock')
  const script = await gateFile(dir, 'contender.mjs', contenderSource())
  const rounds = 3
  const children = []
  const killed = new Set()
  const nextRandom = randomGenerator(0x5eed1234)
  try {
    const deadPid = await exitedPid()
    writeFileSync(lockPath, `${JSON.stringify({
      pid: deadPid, startedAt: new Date().toISOString(), token: 'stale-token',
      command: ['stale'], processStart: 'gone',
    })}\n`)
    children.push(...await spawnContenders(dir, lockPath, script, 7, rounds))
    await waitFor(() => readdirSync(dir).some((name) => name.includes('.takeover-')), 5_000, 'no contender entered claim takeover')
    assert.ok(await killClaimHolders(dir, children, killed) > 0, 'test did not kill a claim holder')
    await waitFor(() => {
      try {
        return JSON.parse(readFileSync(lockPath, 'utf8')).token !== undefined
      } catch {
        return false
      }
    }, 5_000, 'no contender acquired the lock after claim kills')
    await killRandomContenders(children, killed, nextRandom)
    await collectContenderExits(children, killed)
    assertContenderOutcomes(children, killed, rounds)
    const cleanup = await acquireLock(lockPath, ['cleanup'], { waitSeconds: 5 })
    await cleanup.release()
    assert.equal(existsSync(lockPath), false)
    // SIGKILL may interrupt a contender's temp write; claims must still be gone.
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.takeover-')), [])
  } finally {
    for (const item of children) killSpawned(item.child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('six layers of dead claim holders are recovered with fixed-length claim names', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-claim-depth-'))
  const lockPath = join(dir, 'dsh-cowork-heavy.lock')
  const helper = await gateFile(dir, 'helper.mjs', takeoverHelperSource())
  const children = []
  try {
    const deadPid = await exitedPid()
    await writeFile(lockPath, `${JSON.stringify({
      pid: deadPid, startedAt: new Date().toISOString(), token: 'stale-token',
      command: ['stale'], processStart: 'gone',
    })}\n`)
    const expectedClaimLength = 'dsh-cowork-heavy.lock.takeover-'.length + 32
    for (let level = 0; level < 6; level += 1) {
      const marker = join(dir, `claim-${String(level)}`)
      const child = spawn(node, [helper], {
        cwd: repo,
        env: cleanEnv({
          LOCK_PATH: lockPath, MARKER: marker, PAUSE_AT: 'claim-acquired',
          PAUSE_DEPTH: String(level), ROLE: `claim-${String(level)}`, WAIT_SECONDS: '10',
        }),
        stdio: 'ignore',
      })
      children.push(child)
      await withDeadline(waitForFile(`${marker}.claim-acquired`), 5_000, `claim level ${String(level)} did not start`)
      const claims = readdirSync(dir).filter((name) => name.includes('.takeover-'))
      assert.equal(claims.length, level + 1)
      for (const name of claims) {
        assert.ok(name.startsWith('dsh-cowork-heavy.lock.takeover-'), name)
        assert.equal(name.length, expectedClaimLength, `claim filename grew at level ${String(level)}: ${name}`)
      }
      child.kill('SIGKILL')
      await waitChildClose(child, 5_000)
    }
    assert.equal(readdirSync(dir).filter((name) => name.includes('.takeover-')).length, 6)
    const finalMarker = join(dir, 'final')
    const finalChild = spawn(node, [helper], {
      cwd: repo,
      env: cleanEnv({ LOCK_PATH: lockPath, MARKER: finalMarker, ROLE: 'final', WAIT_SECONDS: '10' }),
      stdio: 'ignore',
    })
    children.push(finalChild)
    const exit = await waitChildClose(finalChild, 8_000)
    assert.equal(exit.code, 0)
    assert.equal(existsSync(`${finalMarker}.acquired`), true)
    assert.equal(existsSync(lockPath), false)
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.takeover-') || name.includes('.tmp')), [])
  } finally {
    for (const child of children) killSpawned(child)
    await rm(dir, { recursive: true, force: true })
  }
})


const holderScript = resolve(root, 'scripts/dev/heavy-lock-holder.mjs')
const delayMs = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

function spawnHolder(lockPath, waitSeconds = '5') {
  const child = spawn(node, [holderScript, '--wait', waitSeconds], {
    cwd: repo,
    env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
  return { child, stdout: () => stdout }
}

test('relative, absolute, and symlink-parent paths share one claim and keep takeover exclusive', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-canonical-'))
  const realDir = join(dir, 'real')
  const aliasDir = join(dir, 'alias')
  mkdirSync(realDir)
  symlinkSync(realDir, aliasDir)
  const lockPath = join(realDir, 'heavy.lock')
  const helper = await gateFile(dir, 'helper.mjs', takeoverHelperSource())
  const spellings = [
    { name: 'relative', lockPath: 'heavy.lock', cwd: realDir },
    { name: 'absolute', lockPath, cwd: dir },
    { name: 'symlink', lockPath: join(aliasDir, 'heavy.lock'), cwd: dir },
  ]
  try {
    for (let index = 0; index < spellings.length; index += 1) {
      const pausedBy = spellings[index]
      const contenderBy = spellings[(index + 1) % spellings.length]
      const deadPid = await exitedPid()
      const staleToken = `stale-${String(index)}`
      await writeFile(lockPath, `${JSON.stringify({ pid: deadPid, token: staleToken })}\n`)
      const marker = join(dir, `a-${String(index)}`)
      const resume = join(dir, `resume-a-${String(index)}`)
      const hold = join(dir, `hold-b-${String(index)}`)
      const bMarker = join(dir, `b-${String(index)}`)
      const a = spawn(node, [helper], {
        cwd: pausedBy.cwd,
        env: cleanEnv({
          LOCK_PATH: pausedBy.lockPath, MARKER: marker, RESUME_FILE: resume,
          PAUSE_AT: 'before-remove', ROLE: 'A', WAIT_SECONDS: '10',
        }),
        stdio: 'ignore',
      })
      const aClosed = waitChildClose(a)
      let b
      let bClosed
      try {
        await withDeadline(waitForFile(`${marker}.before-remove`), 5_000, `A did not pause before remove via ${pausedBy.name}`)
        b = spawn(node, [helper], {
          cwd: contenderBy.cwd,
          env: cleanEnv({
            LOCK_PATH: contenderBy.lockPath, MARKER: bMarker, HOLD_UNTIL: hold,
            ROLE: 'B', WAIT_SECONDS: '10',
          }),
          stdio: 'ignore',
        })
        bClosed = waitChildClose(b)
        await delayMs(350)
        assert.equal(existsSync(`${bMarker}.acquired`), false, `${contenderBy.name} contender took over while A held the claim`)
        assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, staleToken)
        writeFileSync(`${resume}.before-remove`, 'go')
        await waitForFile(`${bMarker}.acquired`)
        assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, b.pid)
        writeFileSync(hold, 'release')
        const bExit = await bClosed
        const aExit = await aClosed
        assert.equal(bExit.code, 0)
        assert.equal(aExit.code, 0)
        assert.equal(existsSync(lockPath), false)
      } finally {
        killSpawned(a)
        killSpawned(b)
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('new long commands are truncated and marked without splitting multibyte characters', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-long-command-'))
  const lockPath = join(dir, 'heavy.lock')
  try {
    const command = ['node', '中'.repeat(200_000), '😀'.repeat(100_000)]
    const held = await acquireLock(lockPath, command)
    const raw = await readFile(lockPath, 'utf8')
    assert.ok(Buffer.byteLength(raw, 'utf8') < LOCK_MAX_BYTES / 2, `long record is ${String(Buffer.byteLength(raw, 'utf8'))} bytes`)
    const record = JSON.parse(raw)
    assert.equal(record.commandTruncated, true)
    assert.ok(record.command.length >= 1)
    assert.notDeepEqual(record.command, command)
    assert.equal(raw.includes('\uFFFD'), false)
    await assert.rejects(
      acquireLock(lockPath, ['probe'], { waitSeconds: 0.25 }),
      new RegExp(`held by pid ${String(process.pid)}`, 'u'),
    )
    await held.release()
    assert.equal(existsSync(lockPath), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('oversized legacy records keep a live leading pid and treat dead or unreadable ones as bad', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-legacy-large-'))
  try {
    const body = 'x'.repeat(LOCK_MAX_BYTES * 2)
    const live = join(dir, 'live.lock')
    const liveRaw = `{"pid":${String(process.pid)},"token":"old","command":["${body}"]}\n`
    await writeFile(live, liveRaw)
    await assert.rejects(
      acquireLock(live, ['probe'], { waitSeconds: 0.25 }),
      new RegExp(`held by pid ${String(process.pid)}`, 'u'),
    )
    assert.equal(existsSync(live), true)
    assert.equal(readFileSync(live, 'utf8'), liveRaw)

    const deadPid = await exitedPid()
    const dead = join(dir, 'dead.lock')
    const deadRaw = `{"pid":${String(deadPid)},"token":"dead","command":["${body}"]}\n`
    await writeFile(dead, deadRaw)
    await assert.rejects(
      acquireLock(dead, ['probe'], { waitSeconds: 0.25 }),
      /timed out after 0\.25s waiting for/u,
    )
    assert.equal(readFileSync(dead, 'utf8'), deadRaw)

    const noPid = join(dir, 'no-pid.lock')
    const noPidRaw = `{"token":"none","command":["${body}"]}\n`
    await writeFile(noPid, noPidRaw)
    await assert.rejects(
      acquireLock(noPid, ['probe'], { waitSeconds: 0.25 }),
      /timed out after 0\.25s waiting for/u,
    )
    assert.equal(readFileSync(noPid, 'utf8'), noPidRaw)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the holder script owns the lock record, guards targets, and releases after EOF and target exit', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-direct-holder-'))
  const lockPath = join(dir, 'heavy.lock')
  const holder = spawnHolder(lockPath)
  const target = spawn(node, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
  try {
    await waitFor(() => holder.stdout().includes('LOCKED\n'), 5_000, 'holder did not print LOCKED')
    const record = JSON.parse(readFileSync(lockPath, 'utf8'))
    assert.equal(record.pid, holder.child.pid)
    holder.child.stdin.write(`pid ${String(target.pid)}\n`)
    holder.child.stdin.end()
    await delayMs(400)
    assert.equal(existsSync(lockPath), true, 'holder released the lock while its target was alive')
    assert.equal(holder.child.exitCode, null)
    await killFixture(target.pid)
    const exit = await waitChildClose(holder.child, 5_000)
    assert.equal(exit.code, 0)
    assert.equal(existsSync(lockPath), false)
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
  } finally {
    killSpawned(holder.child)
    killSpawned(target)
    await killFixture(target.pid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('holder signals exit while waiting and act like EOF while holding', { timeout: 25_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-holder-signals-'))
  const lockPath = join(dir, 'heavy.lock')
  const pre = await acquireLock(lockPath, ['pre'])
  const spawned = []
  const targets = []
  const signals = [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]
  try {
    for (const [signal, expectedCode] of signals) {
      const waiting = spawnHolder(lockPath)
      spawned.push(waiting)
      await delayMs(250)
      waiting.child.kill(signal)
      const waitingExit = await waitChildClose(waiting.child, 5_000)
      assert.equal(waitingExit.code, expectedCode, `${signal} while waiting must exit ${String(expectedCode)}`)
      assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
      assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
    }
    await pre.release()

    for (const [signal] of signals) {
      const target = spawn(node, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' })
      targets.push(target)
      const holding = spawnHolder(lockPath)
      spawned.push(holding)
      await waitFor(() => holding.stdout().includes('LOCKED\n'), 5_000, 'holding holder did not print LOCKED')
      holding.child.stdin.write(`pid ${String(target.pid)}\n`)
      holding.child.kill(signal)
      await delayMs(300)
      assert.equal(existsSync(lockPath), true, `${signal} released the lock while its target was alive`)
      assert.equal(holding.child.exitCode, null)
      holding.child.stdin.end()
      await killFixture(target.pid)
      const holdingExit = await waitChildClose(holding.child, 5_000)
      assert.equal(holdingExit.code, 0)
      assert.equal(existsSync(lockPath), false)
    }

    const empty = spawnHolder(lockPath)
    spawned.push(empty)
    await waitFor(() => empty.stdout().includes('LOCKED\n'), 5_000, 'empty holder did not print LOCKED')
    empty.child.kill('SIGTERM')
    const emptyExit = await waitChildClose(empty.child, 5_000)
    assert.equal(emptyExit.code, 0, 'a holding holder with no targets must release immediately on a signal')
    assert.equal(existsSync(lockPath), false)
  } finally {
    for (const holder of spawned) killSpawned(holder.child)
    for (const target of targets) killSpawned(target)
    for (const target of targets) await killFixture(target.pid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('waiting holder cancels on stdin EOF and leaves the current holder untouched', { timeout: 12_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-eof-wait-'))
  const lockPath = join(dir, 'heavy.lock')
  const pre = await acquireLock(lockPath, ['pre'])
  let waiting
  try {
    waiting = spawnHolder(lockPath, '30')
    await delayMs(300)
    assert.equal(waiting.child.exitCode, null, 'waiter exited before stdin closed')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
    waiting.child.stdin.end()
    const exit = await waitChildClose(waiting.child, 3_000)
    assert.equal(exit.code, 0, 'EOF while waiting must exit cleanly')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
  } finally {
    if (waiting !== undefined) killSpawned(waiting.child)
    await pre.release()
    await rm(dir, { recursive: true, force: true })
  }
})

test('waiting holder does not leave a lock when stdin closes just before the lock frees', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-eof-race-'))
  try {
    for (let index = 0; index < 6; index += 1) {
      const lockPath = join(dir, `race-${String(index)}.lock`)
      const pre = await acquireLock(lockPath, ['pre'])
      const waiting = spawnHolder(lockPath, '10')
      try {
        await delayMs(200)
        if (index % 2 === 0) {
          waiting.child.stdin.end()
          await delayMs(100)
          await pre.release()
        } else {
          await pre.release()
          waiting.child.stdin.end()
          await delayMs(100)
        }
        const exit = waiting.child.exitCode !== null
          ? { code: waiting.child.exitCode, signal: waiting.child.signalCode }
          : await waitChildClose(waiting.child, 5_000)
        assert.equal(exit.code, 0)
        assert.equal(existsSync(lockPath), false, `EOF/acquire race left a stale lock record (round ${String(index)})`)
        assert.deepEqual(readdirSync(dir).filter((name) => name.includes(`race-${String(index)}`) && (name.includes('.tmp') || name.includes('.takeover-'))), [])
      } finally {
        killSpawned(waiting.child)
        await pre.release()
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('holder exits on acquireLock failure even with stdin left open', { timeout: 8_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-acquire-error-'))
  const missingDir = join(dir, 'missing')
  const child = spawn(node, [holderScript, '--wait', '5'], {
    cwd: repo,
    env: cleanEnv({ DSH_HEAVY_LOCK: join(missingDir, 'heavy.lock') }),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
  try {
    const exit = await waitChildClose(child, 5_000)
    assert.equal(exit.code, 1)
    assert.match(stderr, /FAIL heavy-lock-holder: heavy lock directory/u)
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    killSpawned(child)
    await rm(dir, { recursive: true, force: true })
  }
})

test('holder tolerates a closed stdout before LOCKED and releases or guards as EOF', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-stdout-'))
  const lockPath = join(dir, 'heavy.lock')
  const children = []
  let pre
  let target
  try {
    // No live target: closing the stdout read end before LOCKED must behave like EOF and release the lock.
    pre = await acquireLock(lockPath, ['pre'])
    const noTarget = spawn(node, [holderScript, '--wait', '5'], {
      cwd: repo,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.push(noTarget)
    let noTargetStderr = ''
    noTarget.stderr.on('data', (chunk) => { noTargetStderr += chunk.toString() })
    noTarget.stdout.destroy()
    await delayMs(250)
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
    await pre.release()
    const noTargetExit = await waitChildClose(noTarget, 5_000)
    assert.equal(noTargetExit.code, 0, `holder crashed on closed stdout: ${noTargetStderr}`)
    assert.equal(noTargetExit.signal, null)
    assert.equal(existsSync(lockPath), false)
    assert.doesNotMatch(noTargetStderr, /EPIPE|Unhandled|Uncaught|Error/u)
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
    pre = undefined

    // Live target: a failed LOCKED write acts like EOF, keeping the lock until the target exits.
    target = spawn(node, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    pre = await acquireLock(lockPath, ['pre'])
    const guarding = spawn(node, [holderScript, '--wait', '5'], {
      cwd: repo,
      env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    children.push(guarding)
    let guardingStderr = ''
    guarding.stderr.on('data', (chunk) => { guardingStderr += chunk.toString() })
    guarding.stdout.destroy()
    guarding.stdin.write(`pid ${String(target.pid)}\n`)
    await delayMs(250)
    await pre.release()
    pre = undefined
    const record = await waitForLockRecord(lockPath, (value) => value.pid === guarding.pid, 5_000)
    assert.equal(record.pid, guarding.pid)
    await delayMs(250)
    assert.equal(existsSync(lockPath), true, 'holder dropped the lock while its registered target was alive')
    assert.equal(guarding.exitCode, null)
    await killFixture(target.pid)
    const guardingExit = await waitChildClose(guarding, 5_000)
    assert.equal(guardingExit.code, 0, `holder crashed on closed stdout: ${guardingStderr}`)
    assert.equal(existsSync(lockPath), false)
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
  } finally {
    for (const child of children) killSpawned(child)
    if (target !== undefined) await killFixture(target.pid)
    if (pre !== undefined) await pre.release()
    await rm(dir, { recursive: true, force: true })
  }
})
})
