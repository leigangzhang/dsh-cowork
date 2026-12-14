import test from 'node:test'
import assert from 'node:assert/strict'
import '../support/ts-hook.mjs'

const { createHostTicker, createSystemClock } = await import('../../src/platform/plan-ticker.ts')

function tickerFixture(options = {}) {
  const intervals = []
  const schedules = []
  const logs = []
  const deps = {
    interval(callback, delayMs) {
      const entry = { callback, delayMs, disposed: false }
      intervals.push(entry)
      return () => {
        entry.disposed = true
      }
    },
    schedule: options.noSchedule === true
      ? undefined
      : {
          async create(sessionId, request) {
            schedules.push(['create', sessionId, request])
            if (options.emptyId === true) return { id: '' }
            return { id: 'sched-1' }
          },
          async delete(request) {
            schedules.push(['delete', request])
            return { deleted: true }
          },
        },
    resolveMasterSessionId: options.resolveMaster ?? (async () => 'master-1'),
    log: (message) => logs.push(message),
  }
  if (options.noSchedule === true) delete deps.schedule
  return { deps, intervals, schedules, logs, ticker: createHostTicker(deps) }
}

test('the system clock returns an ISO time', () => {
  const now = createSystemClock().now()
  assert.match(now, /^\d{4}-\d{2}-\d{2}T/)
  assert.ok(!Number.isNaN(Date.parse(now)))
})

test('every registers one millisecond interval and rejects too-short periods', () => {
  const { intervals, ticker } = tickerFixture()
  for (const bad of [0, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => ticker.every(bad, () => {}), /at least 1 second/)
  }
  const dispose = ticker.every(30, () => {})
  assert.equal(intervals.length, 1)
  assert.equal(intervals[0].delayMs, 30_000)
  dispose()
  assert.equal(intervals[0].disposed, true)
})

test('a pending tick is skipped and a failing tick is logged', async () => {
  const { intervals, logs, ticker } = tickerFixture()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const runs = []
  ticker.every(1, async () => {
    runs.push('run')
    await gate
  })
  const callback = intervals[0].callback
  callback()
  callback()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(runs.length, 1)
  assert.match(logs[0], /still running/)
  release()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(logs.length, 1)

  ticker.every(1, async () => {
    throw new Error('tick failed')
  })
  intervals[1].callback()
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(logs.at(-1), /plan tick failed: tick failed/)

  ticker.every(1, () => {
    throw 'raw tick failure'
  })
  intervals[2].callback()
  await new Promise((resolve) => setImmediate(resolve))
  assert.match(logs.at(-1), /plan tick failed: raw tick failure/)
})

test('scheduleMasterWake uses the installed schedule shape and cancel addresses the bound master', async () => {
  const { deps, schedules, ticker } = tickerFixture()
  const id = await ticker.scheduleMasterWake('2026-12-14T00:00:00.000Z', 'wake up')
  assert.equal(id, 'sched-1')
  assert.deepEqual(schedules[0], [
    'create',
    'master-1',
    { title: 'dsh-cowork 计划唤醒', prompt: 'wake up', at: '2026-12-14T00:00:00.000Z' },
  ])

  deps.resolveMasterSessionId = async () => 'master-2'
  await ticker.cancelMasterWake('sched-1')
  assert.deepEqual(schedules[1], ['delete', { sessionId: 'master-1', id: 'sched-1' }])
  await ticker.cancelMasterWake('unknown')
  assert.deepEqual(schedules[2], ['delete', { sessionId: 'master-2', id: 'unknown' }])
})

test('wake scheduling refuses a host without schedule, a missing master, and a missing id', async () => {
  const noSchedule = tickerFixture({ noSchedule: true }).ticker
  await assert.rejects(() => noSchedule.scheduleMasterWake('2026-12-14T00:00:00.000Z', 'x'), /no schedule service/)
  await assert.rejects(() => noSchedule.cancelMasterWake('id'), /no schedule service/)

  const noMaster = tickerFixture({ resolveMaster: async () => null }).ticker
  await assert.rejects(() => noMaster.scheduleMasterWake('2026-12-14T00:00:00.000Z', 'x'), /no master session/)

  const emptyId = tickerFixture({ emptyId: true }).ticker
  await assert.rejects(() => emptyId.scheduleMasterWake('2026-12-14T00:00:00.000Z', 'x'), /no schedule id/)

  const blankMaster = tickerFixture({ resolveMaster: async () => '' }).ticker
  await assert.rejects(() => blankMaster.scheduleMasterWake('2026-12-14T00:00:00.000Z', 'x'), /no master session/)
})
