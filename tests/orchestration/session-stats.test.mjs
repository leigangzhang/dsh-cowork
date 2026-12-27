import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import {
  decodeSessionLog,
  formatJson,
  formatTable,
  isPeakTime,
  loadPricing,
  main,
  parseCli,
  parseSessionEvents,
  priceOf,
  projectKey,
  scanZstdFrames,
  sessionLogPath,
  summarizeEvents,
  summarizeTotals,
} from '../../.agents/skills/dispatcher-sessions/scripts/session-stats.mjs'

const PRICING = {
  currency: 'USD',
  perMillionTokens: true,
  source: 'https://example.test/pricing',
  checkedAt: '2026-12-14',
  peakWindows: [
    { timeZone: 'UTC', days: [1, 2, 3, 4, 5], startHour: 1, endHour: 4 },
    { timeZone: 'UTC', days: [1, 2, 3, 4, 5], startHour: 6, endHour: 10 },
  ],
  models: {
    'deepseek-flash': {
      peak: { cacheHit: 0.006, cacheMiss: 0.3, output: 1.2 },
      offPeak: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
    },
  },
}

/** Monday 2026-12-14 02:00 UTC. */
const PEAK_MS = Date.UTC(2026, 11, 14, 2, 0, 0)
/** Monday 2026-12-14 12:00 UTC. */
const OFF_PEAK_MS = Date.UTC(2026, 11, 14, 12, 0, 0)
/** Saturday 2026-12-12 02:00 UTC. */
const WEEKEND_PEAK_MS = Date.UTC(2026, 11, 12, 2, 0, 0)

const STEP_USAGES = [
  ...Array.from({ length: 18 }, () => ({ inputTokens: 100, cacheReadTokens: 1000, cacheWriteTokens: 0, outputTokens: 10 })),
  { inputTokens: 200, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 10 },
  { inputTokens: 300, cacheReadTokens: 3000, cacheWriteTokens: 0, outputTokens: 10 },
  { inputTokens: 5000, cacheReadTokens: 4000, cacheWriteTokens: 100, outputTokens: 10 },
]

/** A scratch directory removed after the test. */
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'session-stats-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Compress each event as its own zstd frame, like a real session log. */
function encodeFrames(events) {
  return Buffer.concat(events.map((event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8'))))
}

/** One synthetic session log with the given per-step usage. */
function sessionEvents(id, usages, atFor) {
  const events = [{ type: 'session', version: 4, id, createdAt: atFor(1) }]
  usages.forEach((usage, index) => {
    const step = index + 1
    const message = { role: 'assistant', content: [], source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' } }
    events.push({ type: 'step/start', time: atFor(step), data: { turn: 1, step } })
    events.push({ type: 'assistant/message', seq: step * 2, time: atFor(step), data: { turn: 1, step, message, usage } })
    events.push({ type: 'step/end', time: atFor(step), data: { turn: 1, step } })
  })
  return events
}

/** Write one synthetic session directory under the project key. */
function writeSession(sessionsRoot, projectRoot, dirName, events) {
  const dir = join(sessionsRoot, projectKey(projectRoot), dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), encodeFrames(events))
  return join(dir, 'session.v4.jsonl.zstd')
}

/** Capture stdout and stderr writes for the duration of one test. */
function captureIO(t) {
  const stdout = []
  const stderr = []
  const writeOut = process.stdout.write
  const writeErr = process.stderr.write
  process.stdout.write = (chunk) => {
    stdout.push(String(chunk))
    return true
  }
  process.stderr.write = (chunk) => {
    stderr.push(String(chunk))
    return true
  }
  t.after(() => {
    process.stdout.write = writeOut
    process.stderr.write = writeErr
  })
  return { stdout, stderr }
}

test('projectKey follows the DSH project directory convention', () => {
  assert.equal(projectKey('/Users/demo/Workspace/dsh-cowork'), '--Users-demo-Workspace-dsh-cowork--')
  assert.equal(projectKey('/tmp/a b'), '--tmp-a~0020b--')
})

test('decodeSessionLog reads every zstd frame in a concatenated log', () => {
  const events = sessionEvents('session-demo', STEP_USAGES.slice(0, 2), (step) => PEAK_MS + step)
  const buffer = encodeFrames(events)
  assert.equal(scanZstdFrames(buffer).length, events.length)
  assert.deepEqual(parseSessionEvents(decodeSessionLog(buffer)), events)
})

test('prices one response in the peak or off-peak window by its timestamp', () => {
  const usage = { inputTokens: 1000, cacheReadTokens: 10000, cacheWriteTokens: 200, outputTokens: 500 }
  const rates = PRICING.models['deepseek-flash']
  const miss = 1200
  const peak = priceOf('deepseek-flash', new Date(PEAK_MS), usage, PRICING)
  const offPeak = priceOf('deepseek-flash', new Date(OFF_PEAK_MS), usage, PRICING)
  const expectedPeak = (10000 * rates.peak.cacheHit + miss * rates.peak.cacheMiss + 500 * rates.peak.output) / 1_000_000
  const expectedOffPeak =
    (10000 * rates.offPeak.cacheHit + miss * rates.offPeak.cacheMiss + 500 * rates.offPeak.output) / 1_000_000
  assert.ok(Math.abs(peak - expectedPeak) < 1e-12)
  assert.ok(Math.abs(offPeak - expectedOffPeak) < 1e-12)
  assert.ok(offPeak < peak)
  assert.equal(priceOf('deepseek-unknown', new Date(PEAK_MS), usage, PRICING), null)
  assert.equal(isPeakTime(new Date(PEAK_MS), PRICING), true)
  assert.equal(isPeakTime(new Date(OFF_PEAK_MS), PRICING), false)
  assert.equal(isPeakTime(new Date(WEEKEND_PEAK_MS), PRICING), false)
})

test('summarizeEvents reports steps, step-20 context, peak context, tokens, and cost', () => {
  const atFor = (step) => (step <= 10 ? PEAK_MS + step * 1000 : OFF_PEAK_MS + step * 1000)
  const events = sessionEvents('session-demo', STEP_USAGES, atFor)
  const row = summarizeEvents('session-demo', events, PRICING)
  assert.equal(row.steps, 21)
  assert.equal(row.step20Context, 3300)
  assert.equal(row.peakContext, 9100)
  assert.equal(row.cacheHitTokens, 27000)
  assert.equal(row.cacheMissTokens, 7400)
  assert.equal(row.outputTokens, 210)
  let expectedCost = 0
  STEP_USAGES.forEach((usage, index) => {
    expectedCost += priceOf('deepseek-flash', new Date(atFor(index + 1)), usage, PRICING)
  })
  assert.ok(Math.abs(row.costUsd - expectedCost) < 1e-12)
  assert.equal(row.unpricedModels, undefined)
})

test('a session shorter than 20 steps has no step-20 context and an unknown model is unpriced', () => {
  const events = sessionEvents('short', STEP_USAGES.slice(0, 2), (step) => OFF_PEAK_MS + step)
  const short = summarizeEvents('short', events, PRICING)
  assert.equal(short.steps, 2)
  assert.equal(short.step20Context, null)
  assert.equal(short.peakContext, 1100)
  const unknown = sessionEvents('unknown', STEP_USAGES.slice(0, 1), (step) => OFF_PEAK_MS + step)
  unknown[2].data.message.source.model = 'deepseek-unlisted'
  const unpriced = summarizeEvents('unknown', unknown, PRICING)
  assert.equal(unpriced.costUsd, null)
  assert.deepEqual(unpriced.unpricedModels, ['deepseek-unlisted'])
  assert.equal(formatTable([unpriced], summarizeTotals([unpriced])).includes('unpriced'), true)
})

test('summarizeTotals sums tokens and steps and takes the maximum peak context', () => {
  const first = summarizeEvents('a', sessionEvents('a', STEP_USAGES, (step) => OFF_PEAK_MS + step), PRICING)
  const second = summarizeEvents('b', sessionEvents('b', STEP_USAGES.slice(0, 2), (step) => PEAK_MS + step), PRICING)
  const totals = summarizeTotals([first, second])
  assert.equal(totals.sessions, 2)
  assert.equal(totals.steps, 23)
  assert.equal(totals.cacheHitTokens, first.cacheHitTokens + second.cacheHitTokens)
  assert.equal(totals.cacheMissTokens, first.cacheMissTokens + second.cacheMissTokens)
  assert.equal(totals.outputTokens, first.outputTokens + second.outputTokens)
  assert.equal(totals.peakContext, first.peakContext)
  assert.ok(Math.abs(totals.costUsd - (first.costUsd + second.costUsd)) < 1e-12)
  const payload = JSON.parse(formatJson([first, second], totals, PRICING))
  assert.deepEqual(payload.totals, { ...totals, costUsd: Number(totals.costUsd.toFixed(6)) })
})

test('main reports multiple sessions, table rows, and totals from compressed fixtures', (t) => {
  const root = scratch(t)
  const sessionsRoot = join(root, 'sessions')
  const projectRoot = join(root, 'project')
  const atFor = (step) => (step <= 10 ? PEAK_MS + step * 1000 : OFF_PEAK_MS + step * 1000)
  writeSession(sessionsRoot, projectRoot, 'session-a', sessionEvents('session-a', STEP_USAGES, atFor))
  writeSession(sessionsRoot, projectRoot, 'session-b', sessionEvents('session-b', STEP_USAGES.slice(0, 2), atFor))
  const { stdout, stderr } = captureIO(t)

  assert.equal(
    main(['--root', projectRoot, '--sessions-root', sessionsRoot, '--json', 'session-a', 'session-b']),
    0,
  )
  const payload = JSON.parse(stdout.join(''))
  assert.deepEqual(payload.sessions.map((row) => row.id), ['session-a', 'session-b'])
  assert.equal(payload.totals.sessions, 2)
  assert.equal(payload.totals.steps, 23)
  assert.equal(payload.totals.cacheHitTokens, 29000)
  assert.equal(payload.totals.cacheMissTokens, 7600)
  assert.equal(payload.totals.outputTokens, 230)
  assert.equal(payload.sessions[0].step20Context, 3300)
  assert.equal(payload.sessions[1].step20Context, null)
  assert.equal(payload.pricing.source, 'https://api-docs.deepseek.com/quick_start/pricing')
  assert.equal(payload.pricing.checkedAt, '2026-12-14')
  assert.ok(payload.totals.costUsd > 0)
  assert.equal(stderr.join(''), '')

  stdout.length = 0
  assert.equal(main(['--sessions-root', sessionsRoot, '--root', projectRoot, '--session', 'session-a', 'session-b']), 0)
  const table = stdout.join('')
  assert.match(table, /^session\tsteps\tstep20\tpeak\tcacheHit\tcacheMiss\toutput\tcostUSD\n/u)
  assert.match(table, /session-a\t21\t3300\t9100\t27000\t7400\t210\t\$\d+\.\d{6}\n/u)
  assert.match(table, /session-b\t2\t-\t1100\t2000\t200\t20\t\$\d+\.\d{6}\n/u)
  assert.match(table, /TOTAL\t23\t-\t9100\t29000\t7600\t230\t\$\d+\.\d{6}\n$/u)
})

test('main exits 3 for a missing session log and 2 for invalid usage', (t) => {
  const root = scratch(t)
  const { stderr } = captureIO(t)
  assert.equal(main(['--sessions-root', join(root, 'none'), '--root', join(root, 'project'), 'missing-id']), 3)
  assert.match(stderr.join(''), /session missing-id: session log not found/u)
  assert.equal(main([]), 2)
  assert.equal(main(['../escape']), 2)
  assert.match(stderr.join(''), /name at least one session id/u)
  assert.match(stderr.join(''), /invalid session id/u)
})

test('loadPricing loads the shipped table with its source and checked date', () => {
  const pricing = loadPricing()
  assert.equal(pricing.source, 'https://api-docs.deepseek.com/quick_start/pricing')
  assert.match(pricing.checkedAt, /^\d{4}-\d{2}-\d{2}$/u)
  assert.equal(pricing.currency, 'USD')
  assert.equal(pricing.models['deepseek-flash'].peak.cacheHit, 0.006)
  assert.equal(pricing.models['deepseek-flash'].offPeak.cacheMiss, 0.15)
})

test('sessionLogPath resolves both session-prefixed and bare id directories', (t) => {
  const root = scratch(t)
  const sessionsRoot = join(root, 'sessions')
  const projectRoot = join(root, 'project')
  const events = sessionEvents('demo', STEP_USAGES.slice(0, 1), (step) => PEAK_MS + step)
  const prefixed = writeSession(sessionsRoot, projectRoot, 'session-demo', events)
  const bare = writeSession(sessionsRoot, projectRoot, 'bare', events)
  assert.equal(sessionLogPath(sessionsRoot, projectRoot, 'demo'), prefixed)
  assert.equal(sessionLogPath(sessionsRoot, projectRoot, 'session-demo'), prefixed)
  assert.equal(sessionLogPath(sessionsRoot, projectRoot, 'bare'), bare)
  assert.equal(sessionLogPath(sessionsRoot, projectRoot, 'session-bare'), bare)
  assert.equal(sessionLogPath(sessionsRoot, projectRoot, 'absent'), null)
})

test('parseCli validates ids and defaults to the current project and sessions root', () => {
  assert.match(parseCli([]).message, /at least one session id/u)
  assert.match(parseCli(['..']).message, /invalid session id/u)
  const cli = parseCli(['--json', '--root', '/r', '--sessions-root', '/s', '--session', 'a', 'b'])
  assert.deepEqual(cli, { root: '/r', sessionsRoot: '/s', json: true, ids: ['a', 'b'] })
})
