import test, { after, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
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
import { formatResidualTargets, writeTargetRegistration, withLockObserver } from '../../tools/gates/lock.mjs'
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
  waitChildClose, waitPidGone, exitedPid, takeoverHelperSource, contenderSource, observeChild,
  startLockOwner, signalOwnedGroup, settleFixture,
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

async function spawnContenders(t, dir, lockPath, script, count, rounds) {
  const children = []
  for (let index = 0; index < count; index += 1) {
    const out = join(dir, `out-${String(index)}.txt`)
    writeFileSync(out, '')
    const child = spawn(node, [script], {
      env: cleanEnv({ LOCK_PATH: lockPath, OUT: out, ROUNDS: String(rounds), RESUME: join(dir, 'resume') }),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    const contender = { ...observeChild(child), out, stderr: '' }
    child.stderr.on('data', (chunk) => { contender.stderr += String(chunk) })
    child.on('message', (event) => { event.at = performance.now() })
    child.on('close', (code, signal) => {
      if ((code !== null && code !== 0) || contender.stderr !== '') {
        t.diagnostic(`contender ${String(child.pid)} close code=${String(code)} signal=${String(signal)} stderr=${contender.stderr}`)
      }
    })
    children.push(contender)
  }
  return children
}

async function killClaimHolders(dir, children, killed) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let pick
    await waitFor(() => {
      const live = liveContenders(children, killed)
      const claims = readdirSync(dir).filter((name) => name.includes('.takeover-'))
      pick = live.find(({ child, out }) => existsSync(out + '.claim') && claims.some((name) =>
        JSON.parse(readFileSync(join(dir, name), 'utf8')).pid === child.pid))
      return pick !== undefined
    }, 5_000, () => `no live contender entered claim takeover; ${JSON.stringify(contenderStates(children))}`)
    killSpawned(pick.child)
    killed.add(pick)
    assert.equal((await pick.close()).signal, 'SIGKILL')
  }
}

function isLiveContender({ child }) {
  return child.exitCode === null && child.signalCode === null
}

function contenderStates(children) {
  return children.map((item) => ({
    pid: item.child.pid, exitCode: item.child.exitCode, signalCode: item.child.signalCode,
    events: item.events.map((event) => event.type), stderr: item.stderr,
  }))
}

function liveContenders(children, killed) {
  return children.filter((item) => isLiveContender(item) && !killed.has(item))
}

async function killRandomContender(children, killed, nextRandom) {
  const alive = liveContenders(children, killed)
  const pick = alive[Math.floor(nextRandom() * alive.length)]
  killSpawned(pick.child)
  killed.add(pick)
  assert.equal((await pick.close()).signal, 'SIGKILL')
  return pick
}

async function nextWindow(children, killed, finished) {
  let holder
  let held
  await waitFor(() => {
    for (const item of liveContenders(children, killed)) {
      const next = item.events.find((event) => event.type === 'held' && !finished.has(event))
      if (next) {
        holder = item
        held = next
        return true
      }
    }
    return false
  }, 5_000, () => `no new entrant acquired the contested lock; ${JSON.stringify(contenderStates(children))}`)
  finished.add(held)
  return { holder, held }
}

function confirmsAttempt(event, request) {
  return event.type === 'busy' && event.holderPid === request.owner
    && event.ownerRound === request.ownerRound && event.sample === request.sample
}

function hasFreshBusy(peer, start, request) {
  return isLiveContender(peer) && peer.events.slice(start).some((event) => confirmsAttempt(event, request))
}

function assertSamplingOwner(holder, held, record) {
  assert.ok(isLiveContender(holder), 'holder exited before sampling')
  assert.ok(holder.events.includes(held), 'missing held event')
  assert.ok(!holder.events.some((event) => event.type === 'released' && event.round === held.round),
    'holder already released this window')
  assert.equal(record.pid, holder.child.pid, 'lock belongs to another holder')
  assert.equal(record.token, held.token, 'lock token changed before sampling')
}

test('busy evidence must belong to the current holder, round and sample', () => {
  const request = { owner: 31, ownerRound: 1, sample: 3 }
  const valid = { type: 'busy', holderPid: 31, ownerRound: 1, sample: 3 }
  const peer = { child: { exitCode: null, signalCode: null }, events: [valid] }
  assert.equal(hasFreshBusy(peer, 0, request), true)
  assert.equal(hasFreshBusy(peer, 1, request), false)
  for (const change of [{ holderPid: 32 }, { holderPid: undefined }, { ownerRound: 0 }, { sample: 2 }, { type: 'held' }]) {
    assert.equal(confirmsAttempt({ ...valid, ...change }, request), false)
  }
  const held = { type: 'held', round: 1, token: 'fixture' }
  const holder = { child: { ...peer.child, pid: 31 }, events: [held] }
  const record = { pid: 31, token: 'fixture' }
  assertSamplingOwner(holder, held, record)
  assert.throws(() => assertSamplingOwner(holder, held, { ...record, token: 'old' }), /token changed/u)
  assert.throws(() => assertSamplingOwner(holder, held, { ...record, pid: 32 }), /another holder/u)
  peer.child.signalCode = 'SIGKILL'
  assert.equal(hasFreshBusy(peer, 0, request), false)
  holder.child.exitCode = 0
  assert.throws(() => assertSamplingOwner(holder, held, record), /holder exited/u)
  holder.child.exitCode = null
  holder.events.push({ type: 'released', round: 1 })
  assert.throws(() => assertSamplingOwner(holder, held, record), /already released/u)
})

async function sampleWindow({ holder, held, lockPath }, peers, sample, localBusy) {
  const request = { owner: holder.child.pid, ownerRound: held.round, sample }
  const starts = peers.map((peer) => peer.events.length)
  for (const peer of peers) peer.child.send(request)
  if (peers.length) {
    await waitFor(() => peers.some((peer, index) => hasFreshBusy(peer, starts[index], request)),
      5_000, 'no fresh busy checkpoint')
  } else {
    await waitFor(() => localBusy(request), 5_000, 'last holder had no competing waiter')
  }
  // The holder waits for our sampling request, so both reads refer to its original lock.
  assertSamplingOwner(holder, held, JSON.parse(readFileSync(lockPath, 'utf8')))
  holder.child.send(request)
  await waitFor(() => holder.events.some((event) => event.type === 'sampled'
    && event.round === held.round && event.sample === sample), 5_000, 'holder did not verify token')
}

async function checkWindow({ holder, held }, peers, lockPath, onFirstSample) {
  const controller = new AbortController()
  const busy = new Set()
  const auxiliaryStart = performance.now()
  const noPeers = peers.length === 0
  const lastWait = noPeers ? acquireLock(lockPath, ['last competitor'], {
    signal: controller.signal, waitSeconds: 15,
    checkpoint: (name, { holderPid }) => {
      if (name === 'busy' && holderPid === holder.child.pid) busy.add(performance.now())
    },
  }).then(async (lock) => {
    await lock.release()
    return new Error('auxiliary waiter acquired the lock')
  }, (error) => error) : undefined
  let previous = performance.now()
  let count = 0
  try {
    for (let sample = 0; sample < 6; sample += 1) {
      const live = peers.filter(isLiveContender)
      await sampleWindow({ holder, held, lockPath }, live, sample, () => [...busy].some((at) => at > previous))
      previous = performance.now()
      count += 1
      if (sample === 0 && await onFirstSample() === holder) break
    }
  } finally {
    if (lastWait) {
      controller.abort()
      assert.match((await lastWait).message, /acquisition cancelled/u)
    }
  }
  const auxiliaryMs = lastWait ? performance.now() - auxiliaryStart : 0
  assert.ok(auxiliaryMs < 15_000)
  return { count, auxiliaryMs }
}

async function collectContenderExits(children, killed) {
  for (const item of children) {
    const exit = await item.close(10_000)
    if (!killed.has(item)) {
      assert.equal(exit.code, 0,
        `survivor ${String(item.child.pid)} exited with ${String(exit.code)} signal=${String(exit.signal)} stderr=${item.stderr}`)
    }
  }
}

function assertContenderOutcomes(children, killed, rounds) {
  for (const item of children) {
    const lines = readFileSync(item.out, 'utf8').trim().split('\n').filter(Boolean)
    assert.equal(lines.some((line) => line.startsWith('LOST ')), false, `holder lost its lock: ${lines.join(', ')}`)
    if (!killed.has(item)) {
      assert.equal(lines.filter((line) => line.startsWith('HELD ')).length, rounds,
        `survivor missed a round: ${lines.join(', ')} stderr=${item.stderr}`)
    }
  }
}

test('random contention and claim or holder kills never lose the lock or leave stale claims', { timeout: 25_000 }, async (t) => {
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
    children.push(...await spawnContenders(t, dir, lockPath, script, 7, rounds))
    await killClaimHolders(dir, children, killed)
    assert.ok(killed.size > 0, 'test did not kill a claim holder')
    writeFileSync(join(dir, 'resume.claim'), 'go')
    const finished = new Set()
    let selections = 0
    const completed = (item) => item.events.filter((event) => event.type === 'released').length
    while (liveContenders(children, killed).some((item) => completed(item) < rounds)) {
      const window = await nextWindow(children, killed, finished)
      const { holder, held } = window
      const peers = liveContenders(children, killed).filter((item) => item !== holder && completed(item) < rounds)
      const { count: samples, auxiliaryMs } = await checkWindow(window, peers, lockPath, async () => {
        if (selections === 2) return undefined
        selections += 1
        const pick = await killRandomContender(children, killed, nextRandom)
        t.diagnostic(`random selection ${selections} ${pick.child.pid} ${pick === holder ? 'holder' : 'peer'}`)
        return pick
      })
      const interrupted = killed.has(holder)
      if (!interrupted) {
        assert.equal(samples, 6)
        await waitFor(() => completed(holder) > held.round, 5_000, 'holder did not release its lock')
      }
      assert.ok(held.waitMs < 15_000)
      t.diagnostic(`contention window ${JSON.stringify({ pid: holder.child.pid, round: held.round,
        waitMs: held.waitMs, durationMs: performance.now() - held.at, samples, interrupted, auxiliaryMs, last: peers.length === 0 })}`)
    }
    assert.equal(selections, 2)
    await collectContenderExits(children, killed)
    for (const item of liveContenders(children, killed)) assert.equal(completed(item), rounds)
    assertContenderOutcomes(children, killed, rounds)
    const cleanup = await acquireLock(lockPath, ['cleanup'], { waitSeconds: 5 })
    await cleanup.release()
    assert.equal(existsSync(lockPath), false)
    // SIGKILL may interrupt a contender's temp write; claims must still be gone.
    assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.takeover-')), [])
  } finally {
    for (const item of children) killSpawned(item.child)
    await Promise.all(children.map((item) => item.close()))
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

function spawnHolder(lockPath, waitSeconds = '5') {
  const child = spawn(node, [holderScript, '--wait', waitSeconds], {
    cwd: repo,
    env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }),
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  })
  const holder = observeChild(child)
  let stdout = ''
  child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
  return { ...holder, stdout: () => stdout }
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
        await waitForFile(`${bMarker}.busy`)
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

test('lost ownership never authorizes a signal against a matching PID and start time', () => {
  for (const role of ['target', 'waiter']) {
    const group = 100_001
    const start = 'darwin:Mon Dec 28 00:00:00 2026'
    for (const fault of ['reuse', 'missing', 'exit', 'group', 'parent-exit', 'query']) {
      const owner = { pid: group, start, exitCode: null, signalCode: null }
      const target = { pid: group + 1, start }
      if (fault === 'reuse' || fault === 'parent-exit') owner.exited = true
      if (fault === 'missing') target.start = null
      const signals = []
      const inspect = (pid) => {
        if (fault === 'exit') owner.exited = true
        if (fault === 'query') return undefined
        return { start, group: fault === 'group' && pid === target.pid ? group + 2 : group }
      }
      assert.equal(signalOwnedGroup(owner, target, inspect, (...args) => signals.push(args)), false, role + ':' + fault)
      assert.deepEqual(signals, [])
    }
  }
})

test('unconfirmed cleanup retains the fixture and preserves the initial error', async () => {
  const original = new Error('first assertion')
  const uncertain = new Error('waiter ownership unavailable')
  const cleaned = []
  await assert.rejects(settleFixture(original, [
    () => { throw uncertain },
    () => cleaned.push('holder'),
  ], () => cleaned.push('removed')), (error) => {
    assert.deepEqual(error.errors, [original, uncertain])
    return true
  })
  assert.deepEqual(cleaned, ['holder'])
})

test('a signal-resistant target triggers owned group cleanup and retains its stale lock', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-owner-refuses-'))
  const lockPath = join(dir, 'heavy.lock')
  const holder = startLockOwner(repo, lockPath, { refuseSignal: true })
  const { owner, target } = await holder.ready()
  await assert.rejects(holder.stop(), /timed out waiting for child close/u)
  await waitPidGone(owner)
  await waitPidGone(target)
  assert.equal(existsSync(lockPath), true)
  // The deliberately abandoned fixture is only removed after both exits are verified.
  await rm(dir, { recursive: true, force: true })
})

function spawnTarget() {
  return observeChild(spawn(node, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
    stdio: 'ignore',
  }))
}

async function stopObserved(...children) {
  for (const child of children) killSpawned(child.child)
  await Promise.all(children.map((child) => child.close()))
}

async function registerTarget(holder, target) {
  const id = assertSafePid(target.child.pid)
  holder.child.stdin.write(`pid ${String(id)}\n`)
  assert.deepEqual((await holder.event('registered')).target, { kind: 'pid', id })
}

async function assertRetained(holder, target, lockPath, reason) {
  assert.equal((await holder.event('retained')).reason, reason)
  assert.equal(existsSync(lockPath), true, 'holder released the lock while its target was alive')
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, holder.child.pid)
  assert.equal(holder.child.exitCode, null)
  assert.equal(target.child.exitCode, null)
  await stopObserved(target)
  assert.deepEqual(await holder.close(), { code: 0, signal: null })
  assert.equal(existsSync(lockPath), false)
}

function assertNoClaims(dir) {
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.takeover-')), [])
}

test('an observed holder outlives its runner while a registered target survives', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-observed-retained-'))
  const lockPath = join(dir, 'heavy.lock')
  const pidFile = join(dir, 'gate.pid')
  const runnerPath = await gateFile(dir, 'runner.mjs', runnerSource(true))
  const gateScript = await gateFile(dir, 'gate.mjs', stubbornGateSource())
  const runner = observeChild(spawn(node, [runnerPath], {
    cwd: repo,
    env: cleanEnv({ REPO: repo, PID_FILE: pidFile, LOCK_PATH: lockPath, GATE_SCRIPT: gateScript, LEDGER_DIR: join(dir, 'ledgers') }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  }))
  let stderr = ''
  runner.child.stderr.on('data', (chunk) => { stderr += chunk })
  let gatePid
  try {
    const holder = await runner.event('spawn')
    const registered = await runner.event('registered')
    assert.equal(registered.pid, holder.pid)
    await waitForFile(pidFile)
    gatePid = readPidFile(pidFile)
    assert.equal(registered.target.id, gatePid)
    runner.child.kill('SIGTERM')
    assert.deepEqual(await runner.close(), { code: 1, signal: null })
    assert.match(stderr, /WARN machine lock retained/u)
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, holder.pid)
    assert.equal(probeTargetAlive({ kind: 'pid', id: gatePid }), true)
    await killFixture(gatePid)
    await waitPidGone(gatePid)
    gatePid = undefined
    await waitForGone(lockPath)
    await waitPidGone(holder.pid)
  } finally {
    await stopObserved(runner)
    if (gatePid !== undefined) await killFixture(gatePid)
    await rm(dir, { recursive: true, force: true })
  }
})

test('observer failure cancels and joins a waiting holder without releasing its peer', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-observer-failure-'))
  const lockPath = join(dir, 'heavy.lock')
  const pre = await acquireLock(lockPath, ['pre'])
  try {
    for (const fault of ['disconnect', 'throw']) {
      const events = []
      const result = await runGates({
        graph: graphOf([gate('waiting')]), mode: 'quick', cwd: repo, base: 'HEAD',
        env: cleanEnv({ DSH_HEAVY_LOCK: lockPath }), ledgerDir: join(dir, fault),
        lockWaitSeconds: 5,
        onReady: withLockObserver(() => {}, (event, disconnect) => {
          events.push(event)
          if (event.type !== 'waiting') return
          if (fault === 'disconnect') disconnect()
          else throw new Error('observer fault')
        }),
      })
      assert.equal(result.exitCode, 1)
      assert.equal(result.aborted, true)
      assert.match(result.ledger.abortReason, fault === 'disconnect' ? /observation disconnected/u : /observer fault/u)
      const { pid } = events.find((event) => event.type === 'spawn')
      assert.deepEqual(events.find((event) => event.type === 'exit'), { type: 'exit', pid, code: 143, signal: null })
      assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
      await waitPidGone(pid)
    }
  } finally {
    await pre.release()
    await rm(dir, { recursive: true, force: true })
  }
})

test('disconnecting observation leaves stdin and target protection intact', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-disconnect-'))
  const lockPath = join(dir, 'heavy.lock')
  const holder = spawnHolder(lockPath)
  const target = spawnTarget()
  try {
    await waitFor(() => holder.stdout().includes('LOCKED\n'), 5_000, 'holder did not print LOCKED')
    await registerTarget(holder, target)
    const streamsClosed = [holder.child.stdout, holder.child.stderr].map((stream) => once(stream, 'close'))
    const disconnected = once(holder.child, 'disconnect')
    holder.child.disconnect()
    await disconnected
    assert.equal(holder.child.stdin.writable, true)
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, holder.child.pid)
    holder.child.stdin.end()
    await stopObserved(target)
    // Node 22 may omit ChildProcess close after an explicit IPC disconnect.
    assert.deepEqual(await holder.exit(), { code: 0, signal: null })
    await withDeadline(Promise.all(streamsClosed), 5_000, 'holder output pipes did not close')
    assert.equal(existsSync(lockPath), false)
  } finally {
    killSpawned(holder.child)
    await holder.exit()
    await stopObserved(target)
    await rm(dir, { recursive: true, force: true })
  }
})

test('the holder script owns the lock record, guards targets, and releases after EOF and target exit', { timeout: 15_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-direct-holder-'))
  const lockPath = join(dir, 'heavy.lock')
  const holder = spawnHolder(lockPath)
  const target = spawnTarget()
  try {
    await waitFor(() => holder.stdout().includes('LOCKED\n'), 5_000, 'holder did not print LOCKED')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, holder.child.pid)
    await registerTarget(holder, target)
    holder.child.stdin.end()
    await assertRetained(holder, target, lockPath, 'eof')
    assertNoClaims(dir)
  } finally {
    await stopObserved(holder, target)
    await rm(dir, { recursive: true, force: true })
  }
})

test('holder signals exit while waiting and act like EOF while holding', { timeout: 25_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-holder-signals-'))
  const lockPath = join(dir, 'heavy.lock')
  const pre = await acquireLock(lockPath, ['pre'])
  const children = []
  const signals = [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129]]
  try {
    for (const [signal, expectedCode] of signals) {
      const waiting = spawnHolder(lockPath)
      children.push(waiting)
      assert.equal((await waiting.event('waiting')).holderPid, process.pid)
      waiting.child.kill(signal)
      assert.equal((await waiting.event('cancelled')).code, expectedCode)
      assert.deepEqual(await waiting.close(), { code: expectedCode, signal: null })
      assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
      assertNoClaims(dir)
    }
    await pre.release()
    for (const [signal] of signals) {
      const target = spawnTarget()
      const holding = spawnHolder(lockPath)
      children.push(target, holding)
      await waitFor(() => holding.stdout().includes('LOCKED\n'), 5_000, 'holding holder did not print LOCKED')
      await registerTarget(holding, target)
      holding.child.kill(signal)
      await assertRetained(holding, target, lockPath, signal)
    }
    const empty = spawnHolder(lockPath)
    children.push(empty)
    await waitFor(() => empty.stdout().includes('LOCKED\n'), 5_000, 'empty holder did not print LOCKED')
    empty.child.kill('SIGTERM')
    assert.deepEqual(await empty.close(), { code: 0, signal: null })
    assert.equal(existsSync(lockPath), false)
  } finally {
    await stopObserved(...children)
    await pre.release()
    await rm(dir, { recursive: true, force: true })
  }
})

test('waiting holder cancels on stdin EOF and leaves the current holder untouched', { timeout: 12_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'heavy-lock-eof-wait-'))
  const lockPath = join(dir, 'heavy.lock')
  const pre = await acquireLock(lockPath, ['pre'])
  const waiting = spawnHolder(lockPath, '30')
  try {
    assert.equal((await waiting.event('waiting')).holderPid, process.pid)
    assert.equal(waiting.child.exitCode, null, 'waiter exited before stdin closed')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
    waiting.child.stdin.end()
    assert.equal((await waiting.event('cancelled')).code, 0)
    assert.deepEqual(await waiting.close(3_000), { code: 0, signal: null })
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
    assertNoClaims(dir)
  } finally {
    await stopObserved(waiting)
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
        assert.equal((await waiting.event('waiting')).holderPid, process.pid)
        if (index % 3 === 0) {
          waiting.child.stdin.end()
          await waiting.event('cancelled')
          await pre.release()
        } else if (index % 3 === 1) {
          await pre.release()
          await waitFor(() => waiting.stdout().includes('LOCKED\n'), 5_000, 'waiter did not acquire lock')
          assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, waiting.child.pid)
          waiting.child.stdin.end()
        } else {
          const release = pre.release()
          waiting.child.stdin.end()
          await release
        }
        assert.deepEqual(await waiting.close(), { code: 0, signal: null })
        assert.equal(existsSync(lockPath), false, `EOF/acquire race left a stale lock record (round ${String(index)})`)
        assertNoClaims(dir)
      } finally {
        await stopObserved(waiting)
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
  try {
    for (const withTarget of [false, true]) {
      pre = await acquireLock(lockPath, ['pre'])
      const holder = spawnHolder(lockPath)
      children.push(holder)
      let stderr = ''
      holder.child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
      assert.equal((await holder.event('waiting')).holderPid, process.pid)
      const target = withTarget ? spawnTarget() : undefined
      if (target) {
        children.push(target)
        await registerTarget(holder, target)
      }
      const closed = once(holder.child.stdout, 'close')
      holder.child.stdout.destroy()
      await closed
      assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).token, pre.token)
      await pre.release()
      await holder.event('stdout-error')
      if (target) await assertRetained(holder, target, lockPath, 'stdout')
      else assert.deepEqual(await holder.close(), { code: 0, signal: null }, stderr)
      assert.equal(existsSync(lockPath), false)
      assert.doesNotMatch(stderr, /EPIPE|Unhandled|Uncaught|Error/u)
      assertNoClaims(dir)
    }
  } finally {
    await stopObserved(...children)
    if (pre !== undefined) await pre.release()
    await rm(dir, { recursive: true, force: true })
  }
})
})
