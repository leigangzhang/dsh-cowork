import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CONTEXT_STOP,
  CONTEXT_WARN,
  POLL_MAX_MS,
  POLL_MIN_MS,
  STALL_MS,
  createWatchState,
  evaluateSnapshots,
  formatAlertMessage,
  nextPollDelay,
  readContextPressure,
} from '../../scripts/orchestration/event-watch.mjs'

const NOW = 1_800_000_000_000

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

test('a normal running session never wakes the dispatcher', () => {
  const state = createWatchState()
  assert.deepEqual(evaluateSnapshots([snapshot()], state, { now: NOW }), [])
  assert.deepEqual(evaluateSnapshots([snapshot({ last: { seq: 11, type: 'tool/result', time: NOW } })], state, { now: NOW }), [])
})

test('a new turn/end wakes the dispatcher once', () => {
  const state = createWatchState()
  evaluateSnapshots([snapshot()], state, { now: NOW })
  const alerts = evaluateSnapshots([snapshot({
    last: { seq: 12, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 12, time: NOW, turn: 2 },
  })], state, { now: NOW })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'turn-end')
  assert.deepEqual(evaluateSnapshots([snapshot({
    last: { seq: 12, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 12, time: NOW, turn: 2 },
  })], state, { now: NOW }), [])
})

test('a session already idle after turn/end is reported on the baseline poll', () => {
  const alerts = evaluateSnapshots([snapshot({
    running: false,
    last: { seq: 9, type: 'turn/end', time: NOW },
    lastTurnEnd: { seq: 9, time: NOW, turn: 1 },
  })], createWatchState(), { now: NOW })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'turn-end')
})

test('a pending approval wakes the dispatcher once, and a decided one does not', () => {
  const state = createWatchState()
  const pending = [{ id: 'approval-1', toolName: 'bash', time: NOW }]
  const first = evaluateSnapshots([snapshot({ pendingApprovals: pending })], state, { now: NOW })
  assert.equal(first.length, 1)
  assert.equal(first[0].kind, 'approval')
  assert.deepEqual(evaluateSnapshots([snapshot({ pendingApprovals: pending })], state, { now: NOW }), [])
  assert.deepEqual(evaluateSnapshots([snapshot()], createWatchState(), { now: NOW }), [])
})

test('a running session with no new event for the stall window wakes the dispatcher', () => {
  const stale = snapshot({ last: { seq: 10, type: 'tool/call', time: NOW - STALL_MS - 1 } })
  const alerts = evaluateSnapshots([stale], createWatchState(), { now: NOW })
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].kind, 'stalled')
  assert.deepEqual(evaluateSnapshots([snapshot({
    running: false,
    last: { seq: 10, type: 'tool/call', time: NOW - STALL_MS - 1 },
  })], createWatchState(), { now: NOW }), [])
})

test('context thresholds warn at 300k and block at 400k', () => {
  const state = createWatchState()
  const warn = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN + 1 })], state, { now: NOW })
  assert.equal(warn.length, 1)
  assert.equal(warn[0].kind, 'context-300k')
  const stop = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_STOP + 1 })], state, { now: NOW })
  assert.equal(stop.length, 1)
  assert.equal(stop[0].kind, 'context-400k')
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_STOP + 1 })], state, { now: NOW }), [])
  evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN - 1 })], state, { now: NOW })
  const again = evaluateSnapshots([snapshot({ pressureTokens: CONTEXT_WARN + 1 })], state, { now: NOW })
  assert.equal(again.length, 1)
  assert.equal(again[0].kind, 'context-300k')
})

test('unknown context pressure is not reported as zero or over the cap', () => {
  assert.deepEqual(evaluateSnapshots([snapshot({ pressureTokens: null })], createWatchState(), { now: NOW }), [])
})

test('backoff doubles from the floor and stops at the ceiling', () => {
  assert.equal(nextPollDelay(POLL_MIN_MS), POLL_MIN_MS * 2)
  assert.equal(nextPollDelay(10_000), POLL_MIN_MS)
  assert.equal(nextPollDelay(POLL_MAX_MS), POLL_MAX_MS)
  assert.equal(nextPollDelay(200_000), POLL_MAX_MS)
})

test('the dispatcher message stays bounded with many alerts', () => {
  const alerts = Array.from({ length: 50 }, (_, index) => ({
    kind: 'stalled',
    severity: 'high',
    sessionId: `session-${String(index)}`,
    detail: 'x'.repeat(200),
  }))
  const text = formatAlertMessage(alerts, new Date(NOW))
  assert.ok(text.length <= 2000, `message is ${String(text.length)} characters`)
  assert.match(text, /^\[event-watch\]/u)
  assert.match(text, /more alerts not shown/u)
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
