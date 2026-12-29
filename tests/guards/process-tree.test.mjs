import { EventEmitter } from 'node:events'
import { createLiveOwnership } from '../../scripts/lib/live-host-ownership.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createProcessTree } from '../../tools/gates/process-tree.mjs'
import { withDeadline } from '../support/deadline.mjs'

/** Process-tree enumeration, group ownership, identity checks, and warning rules. */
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

test('only the first post-exit sample may establish group identity from a continuous group', async () => {
  const signals = []
  const warnings = []
  let rows = [
    runnerRow,
    { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'leader' },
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
  rows = [runnerRow, { pid: 900_003, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'first-after-exit' }]
  await tree.refresh()
  assert.equal(tree.signalGateGroup('g', 'SIGTERM'), true)
  assert.deepEqual(signals, [[-900_001, 'SIGTERM']])
  signals.length = 0
  rows = [runnerRow, { pid: 900_004, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'second-only-member' }]
  await tree.refresh()
  assert.equal(tree.signalGateGroup('g', 'SIGKILL'), false)
  assert.deepEqual(signals, [])
  assert.match(warnings.join('\n'), /WARN g: .*process group 900001.*fresh enumeration has no registered member identity/u)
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

test('detached descendant notifications deduplicate by identity and detachedTargets lists live targets', async () => {
  const notified = []
  const leader = { pid: 900_001, ppid: process.pid, pgid: 900_001, stat: 'S', startTime: 'leader' }
  const inside = { pid: 900_003, ppid: 900_001, pgid: 900_001, stat: 'S', startTime: 'inside' }
  let rows = [
    runnerRow,
    leader,
    inside,
    { pid: 900_002, ppid: 900_001, pgid: 900_002, stat: 'S', startTime: 'detached-a' },
  ]
  const tree = createProcessTree({
    enumerate: async () => rows,
    enumerateSync: () => rows,
    onDetachedDescendant: (target) => { notified.push(target) },
    killProcess: () => {},
    pollMs: 50,
  })
  tree.registerGate('g', 900_001)
  await tree.refresh()
  await tree.refresh()
  assert.deepEqual(notified, [{ kind: 'group', id: 900_002 }])
  assert.deepEqual(tree.detachedTargets(), [{ kind: 'group', id: 900_002 }])
  rows = [
    runnerRow,
    leader,
    inside,
    { pid: 900_004, ppid: 900_001, pgid: 900_004, stat: 'S', startTime: 'detached-b' },
  ]
  await tree.refresh()
  assert.deepEqual(notified, [{ kind: 'group', id: 900_002 }, { kind: 'group', id: 900_004 }])
  assert.deepEqual(tree.detachedTargets(), [{ kind: 'group', id: 900_004 }])
  rows = [runnerRow]
  await tree.refresh()
  assert.deepEqual(tree.detachedTargets(), [])
})

test('live ownership requires a registered member and rejects a leader reused outside the group', async () => {
  for (const reused of [false, true]) {
    const leader = { pid: 42001, ppid: process.pid, pgid: 42001, stat: 'S', startTime: 'one' }
    const member = { ...leader, pid: 42002, ppid: leader.pid }
    const child = Object.assign(new EventEmitter(), { pid: leader.pid })
    const sent = []
    let rows = [leader, member]
    const stop = createLiveOwnership(child, {
      refresh: async () => rows,
      kill: pid => { sent.push(pid); rows = [] },
    })
    await Promise.resolve()
    child.emit('exit')
    rows = reused ? [member, { ...leader, pgid: 42009, startTime: 'two' }] : [member]
    if (reused) await assert.rejects(stop(1), /ownership lost/)
    else await stop(100)
    assert.deepEqual(sent, reused ? [] : [-leader.pid])
  }
})

test('live ownership revokes a leader whose PID is reused in the same second during enumeration', async () => {
  const leader = { pid: 42001, ppid: process.pid, pgid: 42001, stat: 'S', startTime: 'one' }
  const child = Object.assign(new EventEmitter(), { pid: leader.pid })
  const sent = []
  const pending = Promise.withResolvers()
  let sampling = false
  const stop = createLiveOwnership(child, {
    refresh: () => sampling ? pending.promise : sent.length ? [] : [leader],
    kill: pid => { sent.push(pid); sampling = false },
  })
  await Promise.resolve()
  sampling = true
  const stopping = stop(100)
  child.emit('exit')
  pending.resolve([{ ...leader, pgid: 42009 }, { ...leader, pid: 42010, ppid: leader.pid, pgid: 42009 }])
  await stopping
  assert.deepEqual(sent, [])
})
