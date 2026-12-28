import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONTEXT_STOP,
  CONTEXT_WARN,
  POLL_MAX_MS,
  POLL_MIN_MS,
  STALL_MS,
  STATE_VERSION,
  WATCH_EXIT,
  acquireSessionLock,
  acquireStateMutex,
  ackSession,
  alertKey,
  discoverInspector,
  evaluateSnapshots,
  formatAlertMessage,
  hydrateWatchRecord,
  listWatchStatus,
  nextPollDelay,
  pickInspectorTarget,
  readContextPressure,
  readStateFile,
  readSessionState,
  releaseSessionLock,
  runWatcher,
  sessionLockPath,
  sessionStatePath,
  statusEntry,
  updateSessionState,
  writeJsonAtomic,
} from '../../.agents/skills/dispatcher-sessions/scripts/event-watch.mjs'

const NOW = 1_800_000_000_000

/** Fresh in-memory watch state for pure evaluations. */
function freshWatchState() {
  return { sessions: new Map() }
}

/** Run a test body with a fresh temporary directory removed afterwards. */
async function withTempDir(body) {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-event-watch-'))
  try {
    return await body(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Wait for a child-process marker file without blocking the event loop. */
function waitForFile(path, timeoutMs = 5_000) {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now()
    const timer = setInterval(() => {
      if (existsSync(path)) {
        clearInterval(timer)
        resolvePromise()
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer)
        reject(new Error(`timeout waiting for ${path}`))
      }
    }, 5)
  })
}

/** One bounded snapshot shaped like `inspectSessions` output. */
function snapshot(overrides = {}) {
  return {
    sessionId: 'session-a',
    running: true,
    last: { seq: 10, type: 'tool/call', time: NOW - 60_000 },
    lastTurnEnd: null,
    pendingApprovals: [],
    pressureTokens: null,
    ...overrides,
  }
}

/** A turn/end snapshot at `seq`. */
function turnEndSnapshot(seq, overrides = {}) {
  return snapshot({
    last: { seq, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq, time: NOW, turn: 2 },
    ...overrides,
  })
}

/** One persisted state document for fixtures. */
function stateDocument(overrides = {}) {
  return {
    version: STATE_VERSION,
    sessionId: 'session-a',
    dispatcherId: 'session-d',
    watcher: {
      pid: 111,
      startedAt: new Date(NOW - 30_000).toISOString(),
      startedAtMs: NOW - 30_000,
      heartbeatAt: new Date(NOW - 10_000).toISOString(),
      heartbeatAtMs: NOW - 10_000,
      lastPollAt: new Date(NOW - 10_000).toISOString(),
      lastPollAtMs: NOW - 10_000,
      pollMs: 30_000,
      ws: 'ws://host',
      lastPollOk: true,
    },
    lastSeq: 10,
    lastEventAt: NOW - 60_000,
    lastTurnEnd: null,
    lastTurnEndSeq: 0,
    ackedSeq: 0,
    contextLevel: null,
    alertedApprovals: [],
    stalled: false,
    pendingApprovals: [],
    lastAlert: null,
    lastError: null,
    exit: null,
    corruptRecovery: null,
    updatedAt: new Date(NOW).toISOString(),
    ...overrides,
  }
}

/** Parsed options for `runWatcher` with fast deterministic defaults. */
function watchOptions(stateDir, overrides = {}) {
  return {
    mode: 'watch',
    sessionIds: ['session-a'],
    dispatcherId: 'session-dispatcher',
    stateDir,
    guiPort: 3080,
    repoRoot: '/repo',
    pollMs: 1,
    maxPollMs: 1,
    stallMs: STALL_MS,
    timeoutMs: 60 * 60_000,
    maxFailures: 3,
    retryMs: 1,
    lockStaleMs: undefined,
    projcacheDir: join(stateDir, 'projcache'),
    wsUrl: undefined,
    once: false,
    dryRun: false,
    ...overrides,
  }
}

/** Prompt transport that records every wake text. */
function promptRecorder() {
  const calls = []
  return {
    calls,
    send: async (ws, dispatcherId, text) => {
      calls.push({ ws, dispatcherId, text })
    },
  }
}

test('a normal running session never wakes the dispatcher', () => {
  const state = freshWatchState()
  assert.deepEqual(evaluateSnapshots([snapshot()], state, { now: NOW }), [])
  assert.deepEqual(evaluateSnapshots([snapshot({ last: { seq: 11, type: 'tool/result', time: NOW } })], state, { now: NOW }), [])
})

test('a new unacknowledged turn/end wakes the dispatcher once with a dedupe key and observation time', () => {
  const state = freshWatchState()
  evaluateSnapshots([snapshot()], state, { now: NOW })
  const alerts = evaluateSnapshots([turnEndSnapshot(12)], state, { now: NOW })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'turn-end')
  assert.equal(alerts[0].key, 'session-a:turn-end:12')
  assert.equal(alerts[0].observedAt, new Date(NOW).toISOString())
  assert.deepEqual(evaluateSnapshots([turnEndSnapshot(12)], state, { now: NOW }), [])
})

test('a baseline idle turn/end is reported only while its seq is above ackedSeq', () => {
  const idle = turnEndSnapshot(9, { running: false })
  const unacked = evaluateSnapshots([idle], freshWatchState(), { now: NOW })
  assert.equal(unacked.length, 1)
  assert.equal(unacked[0].kind, 'turn-end')
  assert.equal(unacked[0].key, 'session-a:turn-end:9')
  const ackedState = freshWatchState()
  ackedState.sessions.set('session-a', hydrateWatchRecord(
    stateDocument({ ackedSeq: 9, lastTurnEndSeq: 9, lastEventAt: NOW }),
    { now: NOW, baseline: false },
  ))
  assert.deepEqual(evaluateSnapshots([idle], ackedState, { now: NOW }), [])
  const behindState = freshWatchState()
  behindState.sessions.set('session-a', hydrateWatchRecord(
    stateDocument({ ackedSeq: 8, lastTurnEndSeq: 8, lastEventAt: NOW }),
    { now: NOW, baseline: false },
  ))
  const behind = evaluateSnapshots([idle], behindState, { now: NOW })
  assert.equal(behind.length, 1)
  assert.equal(behind[0].key, 'session-a:turn-end:9')
})

test('a pending approval wakes the dispatcher once, and a decided one does not', () => {
  const state = freshWatchState()
  const pending = [{ id: 'approval-1', toolName: 'bash', time: NOW, seq: 11 }]
  const first = evaluateSnapshots([snapshot({ pendingApprovals: pending })], state, { now: NOW })
  assert.equal(first.length, 1)
  assert.equal(first[0].kind, 'approval')
  assert.equal(first[0].key, 'session-a:approval:11')
  assert.deepEqual(evaluateSnapshots([snapshot({ pendingApprovals: pending })], state, { now: NOW }), [])
  assert.deepEqual(evaluateSnapshots([snapshot()], freshWatchState(), { now: NOW }), [])
})

test('a running session with no new event for the stall window wakes the dispatcher once', () => {
  const stale = snapshot({ last: { seq: 10, type: 'tool/call', time: NOW - STALL_MS - 1 } })
  const state = freshWatchState()
  const alerts = evaluateSnapshots([stale], state, { now: NOW })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'stalled')
  assert.equal(alerts[0].key, 'session-a:stalled:10')
  assert.deepEqual(evaluateSnapshots([stale], state, { now: NOW }), [])
  assert.deepEqual(evaluateSnapshots([snapshot({
    running: false,
    last: { seq: 10, type: 'tool/call', time: NOW - STALL_MS - 1 },
  })], freshWatchState(), { now: NOW }), [])
})

test('context thresholds warn at 450k and block at 500k with stable keys', () => {
  const state = freshWatchState()
  const warn = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN + 1 })], state, { now: NOW })
  assert.equal(warn.length, 1)
  assert.equal(warn[0].kind, 'context-450k')
  assert.equal(warn[0].key, 'session-a:context-450k:10')
  const stop = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_STOP + 1 })], state, { now: NOW })
  assert.equal(stop.length, 1)
  assert.equal(stop[0].kind, 'context-500k')
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_STOP + 1 })], state, { now: NOW }), [])
  evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN - 1 })], state, { now: NOW })
  const again = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN + 1 })], state, { now: NOW })
  assert.equal(again.length, 1)
  assert.equal(again[0].kind, 'context-450k')
})

test('a reported context level does not re-fire across a watcher restart until compaction', () => {
  const record = hydrateWatchRecord(
    stateDocument({ contextLevel: 'context-500k', lastEventAt: NOW }),
    { now: NOW, baseline: false },
  )
  const state = freshWatchState()
  state.sessions.set('session-a', record)
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_STOP + 1 })], state, { now: NOW }), [])
  const compacted = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN - 1 })], state, { now: NOW })
  assert.deepEqual(compacted, [])
  const crossing = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN + 1 })], state, { now: NOW })
  assert.equal(crossing.length, 1)
  assert.equal(crossing[0].kind, 'context-450k')
})

test('unknown context pressure keeps the persisted level and only a numeric drop clears it', () => {
  const record = hydrateWatchRecord(
    stateDocument({ contextLevel: 'context-500k', lastEventAt: NOW }),
    { now: NOW, baseline: false },
  )
  const state = freshWatchState()
  state.sessions.set('session-a', record)
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: null })], state, { now: NOW }), [])
  assert.equal(record.contextLevel, 'context-500k')
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_STOP + 1 })], state, { now: NOW }), [])
  assert.equal(record.contextLevel, 'context-500k')
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN - 1 })], state, { now: NOW }), [])
  assert.equal(record.contextLevel, null)
  const again = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_STOP + 1 })], state, { now: NOW })
  assert.equal(again.length, 1)
  assert.equal(again[0].kind, 'context-500k')
})

test('an acked turn/end is not re-reported after a watcher restart', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      lastTurnEndSeq: 12,
      lastTurnEnd: { seq: 12, time: NOW, turn: 2 },
      ackedSeq: 12,
    }))
    const read = readSessionState(directory, 'session-a')
    assert.equal(read.error, null)
    const record = hydrateWatchRecord(read.state, { now: NOW, baseline: false })
    const state = freshWatchState()
    state.sessions.set('session-a', record)
    assert.deepEqual(evaluateSnapshots([turnEndSnapshot(12)], state, { now: NOW + 1_000 }), [])

    const unacked = stateDocument({ lastTurnEndSeq: 12, ackedSeq: 9 })
    const unackedState = freshWatchState()
    unackedState.sessions.set('session-a', hydrateWatchRecord(unacked, { now: NOW, baseline: false }))
    const repeated = evaluateSnapshots([turnEndSnapshot(12)], unackedState, { now: NOW + 1_000 })
    assert.equal(repeated.length, 1)
    assert.equal(repeated[0].key, 'session-a:turn-end:12')
  })
})

test('ack advances ackedSeq, clears the exit flag, and clears corrupt recovery', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      lastTurnEndSeq: 12,
      ackedSeq: 9,
      corruptRecovery: { at: new Date(NOW).toISOString(), backup: 'session-a.json.corrupt-1' },
      exit: { code: 4, reason: 'timeout', at: new Date(NOW).toISOString(), lastSeq: 12, acknowledged: false },
    }))
    const result = await ackSession(directory, 'session-a', { now: () => NOW + 1_000, sleep: async () => {} })
    assert.equal(result.previousAckedSeq, 9)
    assert.equal(result.ackedSeq, 12)
    assert.equal(result.lastTurnEndSeq, 12)
    assert.equal(result.acknowledgedExit, true)
    assert.equal(result.acknowledgedAt, new Date(NOW + 1_000).toISOString())
    const state = readSessionState(directory, 'session-a').state
    assert.equal(state.ackedSeq, 12)
    assert.equal(state.exit.acknowledged, true)
    assert.equal(state.corruptRecovery, null)
    await assert.rejects(ackSession(directory, 'session-missing', { now: () => NOW }), (error) => {
      assert.equal(error.exitCode, WATCH_EXIT.failed)
      return true
    })
  })
})

test('unknown context pressure is not reported as zero or over the cap', () => {
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: null })], freshWatchState(), { now: NOW }), [])
})

test('backoff doubles from the floor and stops at the ceiling', () => {
  assert.equal(nextPollDelay(POLL_MIN_MS), POLL_MIN_MS * 2)
  assert.equal(nextPollDelay(10_000), POLL_MIN_MS)
  assert.equal(nextPollDelay(POLL_MAX_MS), POLL_MAX_MS)
  assert.equal(nextPollDelay(200_000), POLL_MAX_MS)
})

test('the dispatcher message carries keys and observation times and stays bounded', () => {
  const alerts = Array.from({ length: 50 }, (_, index) => ({
    kind: 'stalled',
    severity: 'high',
    sessionId: `session-${String(index)}`,
    detail: 'x'.repeat(200),
    seq: index,
  }))
  const text = formatAlertMessage(alerts, new Date(NOW))
  assert.ok(text.length <= 2000, `message is ${String(text.length)} characters`)
  assert.match(text, /^\[event-watch\]/u)
  assert.match(text, /more alerts not shown/u)
  assert.match(text, /session-1:stalled:1 observedAt=/u)
  assert.match(text, new RegExp(new Date(NOW).toISOString().replace(/[.]/gu, '\\.'), 'u'))
})

test('context pressure is read from the projection cache and a missing session is unknown', () => {
  const directory = mkdtempSync(join(tmpdir(), 'cowork-event-watch-'))
  try {
    writeFileSync(join(directory, 'session-a.json'), JSON.stringify({
      record: { rows: { contextPressure: { val: { pressureTokens: 123_456 } } } },
    }))
    assert.equal(readContextPressure('session-a', directory), 123_456)
    assert.equal(readContextPressure('session-missing', directory), null)
    writeFileSync(join(directory, 'session-b.json'), '{"record":{}}')
    assert.equal(readContextPressure('session-b', directory), null)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('state writes are atomic JSON files and unreadable files report an error', async () => {
  await withTempDir(async (directory) => {
    const path = sessionStatePath(directory, 'session-a')
    writeJsonAtomic(path, stateDocument({ ackedSeq: 3 }))
    assert.equal(readStateFile(path).state.ackedSeq, 3)
    assert.deepEqual(readStateFile(sessionStatePath(directory, 'session-missing')), { state: null, error: null })
    writeFileSync(path, '{"version":1')
    const broken = readStateFile(path)
    assert.equal(broken.state, null)
    assert.match(broken.error, /JSON/u)
    writeFileSync(path, JSON.stringify({ version: 99 }))
    assert.match(readStateFile(path).error, /unsupported state version/u)
  })
})

test('concurrent state updates serialize without losing either increment', async () => {
  await withTempDir(async (directory) => {
    const path = sessionStatePath(directory, 'session-a')
    writeJsonAtomic(path, stateDocument({ count: 0 }))
    const bump = () => updateSessionState(directory, 'session-a', (raw) => {
      raw.count = (raw.count ?? 0) + 1
      return {}
    }, { now: () => NOW })
    await Promise.all([bump(), bump()])
    assert.equal(readSessionState(directory, 'session-a').state.count, 2)
  })
})

test('state mutex release only removes its own token and dead holders are taken over immediately', async () => {
  await withTempDir(async (directory) => {
    const mutexPath = join(directory, 'session-a.mutex')
    const release = await acquireStateMutex(directory, 'session-a')
    const token = JSON.parse(readFileSync(mutexPath, 'utf8'))
    assert.equal(token.pid, process.pid)
    assert.equal(typeof token.nonce, 'string')
    assert.ok(token.nonce.length > 0)
    assert.equal(typeof token.startedAt, 'string')
    const replacement = { pid: process.pid + 1, nonce: 'replacement', startedAt: new Date().toISOString() }
    writeFileSync(mutexPath, `${JSON.stringify(replacement)}\n`)
    release()
    assert.equal(JSON.parse(readFileSync(mutexPath, 'utf8')).nonce, 'replacement')
    rmSync(mutexPath)
    writeFileSync(mutexPath, `${JSON.stringify({ pid: 999_999, nonce: 'dead', startedAt: new Date().toISOString() })}\n`)
    let waits = 0
    const releaseDead = await acquireStateMutex(directory, 'session-a', {
      isAlive: () => false,
      sleep: async () => { waits += 1 },
      timeoutMs: 100,
    })
    assert.equal(waits, 0)
    assert.equal(JSON.parse(readFileSync(mutexPath, 'utf8')).pid, process.pid)
    releaseDead()
    assert.equal(existsSync(mutexPath), false)
  })
})

test('a stale live-pid state mutex is taken over only after the stale threshold', async () => {
  await withTempDir(async (directory) => {
    const mutexPath = join(directory, 'session-a.mutex')
    writeFileSync(mutexPath, `${JSON.stringify({ pid: 999_999, nonce: 'old', startedAtMs: NOW })}\n`)
    let clock = NOW
    let waits = 0
    const release = await acquireStateMutex(directory, 'session-a', {
      isAlive: () => true,
      now: () => clock,
      staleMs: 1_000,
      timeoutMs: 5_000,
      sleep: async () => {
        waits += 1
        clock += 200
      },
    })
    assert.ok(waits > 0)
    assert.equal(JSON.parse(readFileSync(mutexPath, 'utf8')).pid, process.pid)
    release()
    assert.equal(existsSync(mutexPath), false)
  })
})

test('a live watcher pid lock refuses a second watcher and names the holder', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({ watcher: { pid: 111, heartbeatAtMs: NOW, pollMs: 30_000 } }))
    const first = acquireSessionLock(directory, 'session-a', { pid: 111, now: NOW, isAlive: (pid) => pid === 111 })
    assert.equal(first.acquired, true)
    const second = acquireSessionLock(directory, 'session-a', { pid: 222, now: NOW, isAlive: (pid) => pid === 111 })
    assert.equal(second.acquired, false)
    assert.equal(second.holderPid, 111)
    assert.equal(releaseSessionLock(directory, 'session-a', 222), false)
    assert.equal(releaseSessionLock(directory, 'session-a', 111), true)
    const third = acquireSessionLock(directory, 'session-a', { pid: 222, now: NOW, isAlive: (pid) => pid === 222 })
    assert.equal(third.acquired, true)
  })
})

test('a dead or heartbeated-stale lock is taken over', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionLockPath(directory, 'session-a'), {
      pid: 111,
      startedAt: new Date(NOW - 1_000).toISOString(),
      startedAtMs: NOW - 1_000,
      sessionId: 'session-a',
    })
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      watcher: { pid: 111, heartbeatAtMs: NOW - 200_000, pollMs: 30_000 },
    }))
    const staleHeartbeat = acquireSessionLock(directory, 'session-a', {
      pid: 222,
      now: NOW,
      isAlive: (pid) => pid === 111 || pid === 222,
      pollMs: 30_000,
      lockStaleMs: 90_000,
    })
    assert.equal(staleHeartbeat.acquired, true)
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      watcher: { pid: 222, heartbeatAtMs: NOW, pollMs: 30_000 },
    }))
    const deadPid = acquireSessionLock(directory, 'session-a', {
      pid: 333,
      now: NOW,
      isAlive: (pid) => pid === 222,
      pollMs: 30_000,
    })
    assert.equal(deadPid.acquired, false)
    assert.equal(deadPid.holderPid, 222)
  })
})

test('a fresh unreadable lock is not preempted until it ages past the threshold', async () => {
  await withTempDir(async (directory) => {
    const lockPath = sessionLockPath(directory, 'session-a')
    const now = Date.now()
    writeFileSync(lockPath, '')
    const fresh = acquireSessionLock(directory, 'session-a', {
      pid: 222, now, isAlive: () => true, pollMs: 30_000,
    })
    assert.equal(fresh.acquired, false)
    assert.equal(fresh.holderPid, null)
    assert.equal(existsSync(lockPath), true)
    utimesSync(lockPath, new Date(now - 200_000), new Date(now - 200_000))
    const stale = acquireSessionLock(directory, 'session-a', {
      pid: 222, now, isAlive: () => true, pollMs: 30_000,
    })
    assert.equal(stale.acquired, true)
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, 222)
  })
})

test('two concurrent watcher processes acquire a pid lock at most once', async () => {
  await withTempDir(async (directory) => {
    const moduleUrl = new URL('../../.agents/skills/dispatcher-sessions/scripts/event-watch.mjs', import.meta.url).href
    const gate = join(directory, 'gate')
    const release = join(directory, 'release')
    const script = `
      import { existsSync, writeFileSync } from 'node:fs'
      import { setTimeout as delay } from 'node:timers/promises'
      const waitFor = async (path) => { while (!existsSync(path)) await delay(2) }
      const { acquireSessionLock } = await import(process.env.LOCK_MODULE_URL)
      await waitFor(process.env.LOCK_GATE)
      const result = acquireSessionLock(process.env.LOCK_DIR, 'session-a', { pollMs: 30000 })
      writeFileSync(process.env.LOCK_OUT, JSON.stringify(result))
      await waitFor(process.env.LOCK_RELEASE)
    `
    const children = ['a', 'b'].map((name) => spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: {
        ...process.env,
        LOCK_MODULE_URL: moduleUrl,
        LOCK_DIR: directory,
        LOCK_GATE: gate,
        LOCK_RELEASE: release,
        LOCK_OUT: join(directory, `out-${name}.json`),
      },
      stdio: 'ignore',
    }))
    writeFileSync(gate, 'go')
    await Promise.all(['a', 'b'].map((name) => waitForFile(join(directory, `out-${name}.json`))))
    const results = ['a', 'b'].map((name) => JSON.parse(readFileSync(join(directory, `out-${name}.json`), 'utf8')))
    writeFileSync(release, 'done')
    await Promise.all(children.map((child) => new Promise((resolvePromise, reject) => {
      child.on('exit', (code) => {
        if (code === 0) resolvePromise()
        else reject(new Error(`child exited ${String(code)}`))
      })
      child.on('error', reject)
    })))
    assert.equal(results.filter((result) => result.acquired === true).length, 1)
    assert.equal(results.filter((result) => result.acquired === false).length, 1)
  })
})

test('runWatcher refuses to start while another live watcher holds the lock', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      watcher: { pid: 999, heartbeatAtMs: NOW, pollMs: 30_000 },
    }))
    writeJsonAtomic(sessionLockPath(directory, 'session-a'), {
      pid: 999,
      startedAt: new Date(NOW).toISOString(),
      startedAtMs: NOW,
      sessionId: 'session-a',
    })
    const recorder = promptRecorder()
    const code = await runWatcher(watchOptions(directory), {
      now: () => NOW,
      sleep: async () => {},
      isProcessAlive: (pid) => pid === 999,
      discover: async () => 'ws://host',
      inspect: async () => [snapshot()],
      prompt: recorder.send,
      log: () => {},
    }).then(
      (value) => ({ value }),
      (error) => ({ error }),
    )
    assert.ok(code.error instanceof Error)
    assert.equal(code.error.exitCode, WATCH_EXIT.locked)
    assert.match(code.error.message, /watcher pid 999/u)
    assert.equal(recorder.calls.length, 0)
  })
})

test('runWatcher writes exit 4 and notifies the dispatcher on watch timeout', async () => {
  await withTempDir(async (directory) => {
    let clock = NOW
    const recorder = promptRecorder()
    const logs = []
    const code = await runWatcher(watchOptions(directory, {
      timeoutMs: 10,
      pollMs: 1,
      maxPollMs: 1,
      retryMs: 1,
    }), {
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += Math.max(1, milliseconds)
      },
      discover: async () => 'ws://host',
      inspect: async () => [snapshot({ last: { seq: 10, type: 'tool/call', time: clock } })],
      prompt: recorder.send,
      log: (line) => logs.push(line),
    })
    assert.equal(code, WATCH_EXIT.timeout)
    assert.equal(recorder.calls.length, 1)
    assert.match(recorder.calls[0].text, /session-a:watch-exit:10 observedAt=/u)
    assert.match(recorder.calls[0].text, /watcher exited 4: timeout/u)
    const state = readSessionState(directory, 'session-a').state
    assert.equal(state.exit.code, 4)
    assert.equal(state.exit.reason, 'timeout')
    assert.equal(state.exit.notified, true)
    assert.equal(state.exit.acknowledged, false)
    assert.equal(existsSync(sessionLockPath(directory, 'session-a')), false)
  })
})

test('runWatcher writes exit 3 and notifies on repeated poll failures', async () => {
  await withTempDir(async (directory) => {
    let clock = NOW
    const recorder = promptRecorder()
    const code = await runWatcher(watchOptions(directory, {
      maxFailures: 2,
      retryMs: 1,
      timeoutMs: 60_000,
    }), {
      now: () => clock,
      sleep: async (milliseconds) => {
        clock += Math.max(1, milliseconds)
      },
      discover: async () => 'ws://host',
      inspect: async () => {
        throw new Error('boom')
      },
      prompt: recorder.send,
      log: () => {},
    })
    assert.equal(code, WATCH_EXIT.failed)
    assert.equal(recorder.calls.length, 1)
    assert.match(recorder.calls[0].text, /session-a:watch-exit:0 observedAt=/u)
    assert.match(recorder.calls[0].text, /watcher exited 3: failed \(boom\)/u)
    const state = readSessionState(directory, 'session-a').state
    assert.equal(state.exit.code, 3)
    assert.equal(state.exit.notified, true)
  })
})

test('runWatcher rediscovers a changed WebSocket URL on the next poll', async () => {
  await withTempDir(async (directory) => {
    let discoveries = 0
    const inspected = []
    const recorder = promptRecorder()
    let sleeps = 0
    const code = await runWatcher(watchOptions(directory, { maxFailures: 3, retryMs: 1 }), {
      sleep: async () => {
        sleeps += 1
        if (sleeps >= 2) throw new Error('stop-test')
      },
      discover: async () => {
        discoveries += 1
        return discoveries === 1 ? 'ws://old' : 'ws://new'
      },
      inspect: async (ws) => {
        inspected.push(ws)
        if (ws === 'ws://old') throw new Error('websocket closed')
        return [turnEndSnapshot(11)]
      },
      prompt: recorder.send,
      log: () => {},
    })
    assert.equal(code, WATCH_EXIT.failed)
    assert.deepEqual(inspected, ['ws://old', 'ws://new'])
    assert.equal(recorder.calls.length, 2)
    assert.match(recorder.calls[0].text, /session-a:turn-end:11 observedAt=/u)
    assert.match(recorder.calls[1].text, /session-a:watch-exit:11 observedAt=/u)
    assert.match(recorder.calls[1].text, /stop-test/u)
    const state = readSessionState(directory, 'session-a').state
    assert.equal(state.lastTurnEndSeq, 11)
    assert.equal(state.exit.code, WATCH_EXIT.failed)
    assert.equal(state.exit.reason, 'unexpected-error')
    assert.equal(existsSync(sessionLockPath(directory, 'session-a')), false)
  })
})

test('discovery follows the GUI port to the inspector pid and matches the project root', async () => {
  const targetsCalls = []
  const ws = await discoverInspector({ guiPort: 3080, projectRoot: '/repo' }, {
    targets: async (ports) => {
      targetsCalls.push(ports)
      if (ports.includes('3080')) throw new Error('no inspector target answered on 3080')
      return [
        { port: '9230', targets: [] },
        { port: 9230, id: 't1', title: 'node', type: 'node', ws: 'ws://host-9230' },
      ]
    },
    where: async (url) => {
      assert.equal(url, 'ws://host-9230')
      return { pid: 4242, cwd: '/repo' }
    },
    lsof: (args) => {
      if (args.includes('-t')) return '4242\n'
      if (args.includes('-Fn')) return 'p4242\nf19\nn127.0.0.1:3080\nf25\nn127.0.0.1:9230\n'
      return ''
    },
  })
  assert.equal(ws, 'ws://host-9230')
  assert.deepEqual(targetsCalls[0], ['3080'])
  assert.deepEqual(targetsCalls[1], ['9230'])
})

test('picker prefers the target whose pid and project root match', () => {
  const candidates = [{ ws: 'ws://a' }, { ws: 'ws://b' }, { ws: 'ws://c' }]
  const whereByWs = new Map([
    ['ws://a', { pid: 100, cwd: '/other' }],
    ['ws://b', { pid: 200, cwd: '/repo' }],
    ['ws://c', { pid: 100, cwd: '/repo' }],
  ])
  assert.equal(pickInspectorTarget({ candidates, whereByWs, hostPid: 100, projectRoot: '/repo' }).ws, 'ws://c')
  assert.equal(pickInspectorTarget({ candidates, whereByWs, hostPid: 999, projectRoot: '/repo' }).ws, 'ws://b')
  assert.equal(pickInspectorTarget({ candidates, whereByWs, hostPid: 100, projectRoot: '/missing' }), null)
})

test('runWatcher recovers a corrupt state file without a duplicate turn/end alert', async () => {
  await withTempDir(async (directory) => {
    const statePath = sessionStatePath(directory, 'session-a')
    writeFileSync(statePath, '{"version":1,"sessionId":')
    const recorder = promptRecorder()
    const code = await runWatcher(watchOptions(directory, { once: true }), {
      discover: async () => 'ws://host',
      inspect: async () => [turnEndSnapshot(9, { running: false })],
      prompt: recorder.send,
      log: () => {},
    })
    assert.equal(code, WATCH_EXIT.ok)
    assert.equal(recorder.calls.length, 1)
    assert.match(recorder.calls[0].text, /session-a:state-corrupt:9 observedAt=/u)
    assert.doesNotMatch(recorder.calls[0].text, /session-a:turn-end/u)
    const state = readSessionState(directory, 'session-a')
    assert.equal(state.error, null)
    assert.equal(state.state.corruptRecovery !== null, true)
    const backups = readdirSync(directory).filter((name) => name.startsWith('session-a.json.corrupt-'))
    assert.equal(backups.length, 1)
  })
})

test('status reports turn/end, ack, heartbeat age, pid liveness, and unhandled items', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      lastTurnEnd: { seq: 12, time: NOW - 1_000, turn: 2 },
      lastTurnEndSeq: 12,
      ackedSeq: 9,
      pendingApprovals: [{ id: 'approval-1', toolName: 'bash', time: NOW, seq: 11 }],
      watcher: { pid: 111, heartbeatAtMs: NOW - 10_000, pollMs: 30_000 },
    }))
    writeJsonAtomic(sessionLockPath(directory, 'session-a'), {
      pid: 111,
      startedAt: new Date(NOW - 30_000).toISOString(),
      startedAtMs: NOW - 30_000,
      sessionId: 'session-a',
    })
    writeJsonAtomic(sessionStatePath(directory, 'session-b'), stateDocument({
      sessionId: 'session-b',
      lastTurnEnd: { seq: 15, time: NOW - 5_000, turn: 3 },
      lastTurnEndSeq: 15,
      ackedSeq: 15,
      watcher: { pid: 222, heartbeatAtMs: NOW - 200_000, pollMs: 30_000 },
      exit: { code: 4, reason: 'timeout', at: new Date(NOW - 100_000).toISOString(), lastSeq: 15, acknowledged: false },
    }))
    writeJsonAtomic(sessionStatePath(directory, 'session-c'), stateDocument({
      sessionId: 'session-c',
      lastTurnEndSeq: 5,
      ackedSeq: 5,
      corruptRecovery: { at: new Date(NOW - 1_000).toISOString(), backup: 'session-c.json.corrupt-1' },
    }))
    writeFileSync(sessionStatePath(directory, 'session-d'), '{not-json')

    const report = listWatchStatus(directory, { now: NOW, isAlive: (pid) => pid === 111 })
    assert.equal(report.total, 4)
    assert.equal(report.truncated, false)
    assert.equal(report.generatedAt, new Date(NOW).toISOString())
    const a = report.sessions.find((session) => session.sessionId === 'session-a')
    assert.equal(a.lastTurnEnd.seq, 12)
    assert.equal(a.lastTurnEndSeq, 12)
    assert.equal(a.ackedSeq, 9)
    assert.equal(a.watcherPid, 111)
    assert.equal(a.watcherAlive, true)
    assert.equal(a.heartbeatAgeMs, 10_000)
    assert.equal(a.heartbeatStale, false)
    assert.equal(a.pendingApprovals[0].id, 'approval-1')
    assert.deepEqual(a.unhandled.map((item) => item.kind), ['turn-end'])
    assert.equal(a.unhandled[0].key, ['session-a', 'turn-end', 12].join(':'))
    const b = report.sessions.find((session) => session.sessionId === 'session-b')
    assert.equal(b.watcherAlive, false)
    assert.equal(b.heartbeatStale, true)
    assert.deepEqual(b.unhandled.map((item) => item.kind), ['watch-exit'])
    assert.equal(b.unhandled[0].code, 4)
    const c = report.sessions.find((session) => session.sessionId === 'session-c')
    assert.deepEqual(c.unhandled.map((item) => item.kind), ['state-corrupt'])
    const d = report.sessions.find((session) => session.sessionId === 'session-d')
    assert.match(d.stateError, /JSON/u)
    assert.deepEqual(d.unhandled.map((item) => item.kind), ['state-error'])
    assert.equal(report.unhandledCount, 4)
    const bounded = listWatchStatus(directory, { now: NOW, isAlive: () => false, maxSessions: 2 })
    assert.equal(bounded.sessions.length, 2)
    assert.equal(bounded.total, 4)
    assert.equal(bounded.truncated, true)
  })
})

test('status turns an acknowledged session back to nothing unhandled', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      lastTurnEnd: { seq: 12, time: NOW, turn: 2 },
      lastTurnEndSeq: 12,
      ackedSeq: 9,
    }))
    let report = listWatchStatus(directory, { now: NOW, isAlive: () => false })
    assert.equal(report.unhandledCount, 1)
    await ackSession(directory, 'session-a', { now: () => NOW + 1_000, sleep: async () => {} })
    report = listWatchStatus(directory, { now: NOW + 1_000, isAlive: () => false })
    assert.equal(report.unhandledCount, 0)
    const session = report.sessions[0]
    assert.equal(session.ackedSeq, 12)
    assert.deepEqual(session.unhandled, [])
  })
})

test('session id validation rejects path-like names', () => {
  assert.throws(() => sessionStatePath('/tmp', '../escape'), (error) => error.exitCode === WATCH_EXIT.usage)
  assert.equal(alertKey('session-a', 'turn-end', 3), 'session-a:turn-end:3')
})

test('status exposes an unacknowledged last alert and ack clears it', async () => {
  await withTempDir(async (directory) => {
    writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
      lastTurnEndSeq: 12,
      ackedSeq: 12,
      lastAlert: {
        kind: 'context-450k',
        key: 'session-a:context-450k:10',
        seq: 10,
        observedAt: new Date(NOW - 5_000).toISOString(),
        at: new Date(NOW - 5_000).toISOString(),
        acknowledged: false,
      },
    }))
    let report = listWatchStatus(directory, { now: NOW, isAlive: () => false })
    assert.equal(report.unhandledCount, 1)
    assert.equal(report.sessions[0].unhandled[0].kind, 'context-450k')
    assert.equal(report.sessions[0].unhandled[0].key, 'session-a:context-450k:10')
    assert.equal(report.sessions[0].lastAlert.kind, 'context-450k')
    await ackSession(directory, 'session-a', { now: () => NOW + 1_000, sleep: async () => {} })
    report = listWatchStatus(directory, { now: NOW + 1_000, isAlive: () => false })
    assert.equal(report.unhandledCount, 0)
    assert.equal(report.sessions[0].lastAlert.acknowledged, true)
  })
})

test('runWatcher reads context pressure from the projection cache', async () => {
  await withTempDir(async (directory) => {
    const projcache = join(directory, 'projcache')
    writeJsonAtomic(join(projcache, 'session-a.json'), {
      record: { rows: { contextPressure: { val: { pressureTokens: CONTEXT_WARN + 1 } } } },
    })
    const recorder = promptRecorder()
    const code = await runWatcher(watchOptions(directory, { once: true, projcacheDir: projcache }), {
      discover: async () => 'ws://host',
      inspect: async () => [snapshot({ pressureTokens: null })],
      prompt: recorder.send,
      log: () => {},
    })
    assert.equal(code, WATCH_EXIT.ok)
    assert.equal(recorder.calls.length, 1)
    assert.match(recorder.calls[0].text, /session-a:context-450k:10 observedAt=/u)
    assert.equal(readSessionState(directory, 'session-a').state.contextLevel, 'context-450k')
  })
})

test('a watcher that loses its lock mid-poll does not prompt, rewrite state, or remove the new lock', async () => {
  await withTempDir(async (directory) => {
    let clock = NOW
    const recorder = promptRecorder()
    const code = await runWatcher(watchOptions(directory, { once: true, pollMs: 30_000, maxPollMs: 30_000 }), {
      now: () => clock,
      pid: 100,
      isProcessAlive: (pid) => pid === 100 || pid === 200,
      discover: async () => 'ws://host',
      inspect: async () => {
        clock = NOW + 200_000
        const takeover = acquireSessionLock(directory, 'session-a', {
          pid: 200, now: clock, isAlive: () => true, pollMs: 30_000,
        })
        assert.equal(takeover.acquired, true)
        writeJsonAtomic(sessionStatePath(directory, 'session-a'), stateDocument({
          lastTurnEnd: { seq: 12, time: clock, turn: 2 },
          lastTurnEndSeq: 12,
          watcher: { pid: 200, heartbeatAtMs: clock, pollMs: 30_000 },
        }))
        return [turnEndSnapshot(12)]
      },
      prompt: recorder.send,
      log: () => {},
    })
    assert.equal(code, WATCH_EXIT.ok)
    assert.equal(recorder.calls.length, 0)
    const state = readSessionState(directory, 'session-a').state
    assert.equal(state.watcher.pid, 200)
    assert.equal(state.lastTurnEndSeq, 12)
    assert.equal(state.exit, null)
    assert.equal(JSON.parse(readFileSync(sessionLockPath(directory, 'session-a'), 'utf8')).pid, 200)
  })
})

test('runWatcher releases state mutexes while prompting the dispatcher', async () => {
  await withTempDir(async (directory) => {
    const mutexPath = join(directory, 'session-a.mutex')
    const seen = []
    const code = await runWatcher(watchOptions(directory, { once: true }), {
      discover: async () => 'ws://host',
      inspect: async () => [turnEndSnapshot(11)],
      prompt: async (_ws, _dispatcherId, text) => {
        seen.push({ text, mutexExists: existsSync(mutexPath) })
      },
      log: () => {},
    })
    assert.equal(code, WATCH_EXIT.ok)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].mutexExists, false)
    assert.match(seen[0].text, /session-a:turn-end:11/u)
    assert.equal(existsSync(mutexPath), false)
  })
})

test('runWatcher records exit state and notifies on an unexpected runtime error', async () => {
  await withTempDir(async (directory) => {
    const recorder = promptRecorder()
    const code = await runWatcher(watchOptions(directory, { timeoutMs: 60_000 }), {
      now: () => NOW,
      sleep: async () => { throw new Error('injected-runtime-failure') },
      discover: async () => 'ws://host',
      inspect: async () => [snapshot({ last: { seq: 10, type: 'tool/call', time: NOW } })],
      prompt: recorder.send,
      log: () => {},
    })
    assert.equal(code, WATCH_EXIT.failed)
    assert.equal(recorder.calls.length, 1)
    assert.match(recorder.calls[0].text, /session-a:watch-exit:10 observedAt=/u)
    assert.match(recorder.calls[0].text, /watcher exited 3: unexpected-error \(injected-runtime-failure\)/u)
    const state = readSessionState(directory, 'session-a').state
    assert.equal(state.exit.code, WATCH_EXIT.failed)
    assert.equal(state.exit.reason, 'unexpected-error')
    assert.equal(state.exit.notified, true)
    assert.equal(existsSync(sessionLockPath(directory, 'session-a')), false)
  })
})

test('status skips a state file that vanished between listing and reading', async () => {
  await withTempDir(async (directory) => {
    assert.equal(statusEntry(directory, 'session-gone.json', { now: NOW, isAlive: () => false }), null)
    const report = listWatchStatus(directory, { now: NOW, isAlive: () => false })
    assert.equal(report.total, 0)
    assert.deepEqual(report.sessions, [])
    assert.equal(report.unhandledCount, 0)
  })
})

test('watch state directory and files are owner-only', async () => {
  await withTempDir(async (directory) => {
    const stateDir = join(directory, 'state')
    const lock = acquireSessionLock(stateDir, 'session-a', { pid: 111, now: NOW, isAlive: () => true })
    assert.equal(lock.acquired, true)
    assert.equal(statSync(stateDir).mode & 0o777, 0o700)
    assert.equal(statSync(sessionLockPath(stateDir, 'session-a')).mode & 0o777, 0o600)
    const release = await acquireStateMutex(stateDir, 'session-a')
    assert.equal(statSync(join(stateDir, 'session-a.mutex')).mode & 0o777, 0o600)
    release()
    writeJsonAtomic(sessionStatePath(stateDir, 'session-a'), stateDocument())
    assert.equal(statSync(sessionStatePath(stateDir, 'session-a')).mode & 0o777, 0o600)
    releaseSessionLock(stateDir, 'session-a', 111)
  })
})
