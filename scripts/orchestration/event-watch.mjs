#!/usr/bin/env node
/**
 * Wake a dispatcher session only when a watched execution session is abnormal.
 *
 * The host currently exposes no session event subscription, so this is a
 * one-shot, bounded polling process (with backoff) rather than a long-lived
 * subscriber. It uses only verified `sessionController` calls: `list`,
 * `inspect`, and `prompt`. Context pressure is read from the same read-only
 * projection cache that `scripts/dev/session-cost.mjs` uses; it is not a new
 * controller API.
 *
 * Normal polls print nothing and prompt nobody. An anomaly is buffered into
 * one bounded message and sent to the dispatcher with `sc.prompt`; the process
 * then exits so the dispatcher decides what happens next.
 *
 * Anomalies: a new `turn/end`, a pending approval, 20 minutes without a new
 * event while the session is still running, context at 450k, context at 500k.
 * The watched sessions are dispatcher-mode execution sessions, which carry the
 * larger cap pair; the dispatcher's own 300k/400k pair is not watched here.
 *
 * Usage:
 *   node event-watch.mjs --ws <WS> --session <id> [--session <id>] --dispatcher <id>
 *                        [--poll-ms 30000] [--max-poll-ms 300000]
 *                        [--stall-minutes 20] [--timeout-minutes 240]
 *                        [--projcache-dir <dir>] [--once] [--dry-run]
 *
 * Exit codes: 0 anomaly reported (or one clean `--once` poll), 2 usage,
 * 3 connection or call failure, 4 watch timeout without an anomaly.
 *
 * Reassess this design when the host offers a session event subscription: that
 * replaces the polling loop and the projection-cache read, and the anomaly
 * rules here stay the same.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { OrchestrationError, buildPromptRequest, callController } from './dsh-orch.mjs'

/** Context pressure that asks the stage to hand over. */
export const CONTEXT_WARN = 450_000

/** Context pressure that stops push, PR, and review dispatch. */
export const CONTEXT_STOP = 500_000

/** Process exit codes: 0 reported, 2 usage, 3 failure, 4 watch timeout. */
export const WATCH_EXIT = Object.freeze({ ok: 0, usage: 2, failed: 3, timeout: 4 })

/** First wait between polls. */
export const POLL_MIN_MS = 30_000

/** Ceiling for the exponential backoff. */
export const POLL_MAX_MS = 300_000

/** Silence that counts as a stall while the session is running. */
export const STALL_MS = 20 * 60_000

/** Default bounded lifetime of one watch process. */
const DEFAULT_TIMEOUT_MINUTES = 240

/** A session without a projection file has unknown pressure, never zero. */
const DEFAULT_PROJCACHE_DIR = join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions')

/** The next poll delay, doubling from the previous one and capped. */
export function nextPollDelay(previous, max = POLL_MAX_MS) {
  const floor = Math.min(POLL_MIN_MS, max)
  return Math.min(Math.max(floor, previous * 2), max)
}

/** Fresh per-session watch state. */
export function createWatchState() {
  return { sessions: new Map() }
}

/** Read one session's context pressure from the projection cache, or null. */
export function readContextPressure(sessionId, directory = process.env.DSH_PROJCACHE_DIR ?? DEFAULT_PROJCACHE_DIR) {
  const bare = sessionId.replace(/^session-/u, '')
  for (const name of [`${sessionId}.json`, `${bare}.json`]) {
    const path = join(directory, name)
    if (!existsSync(path)) continue
    try {
      const rows = JSON.parse(readFileSync(path, 'utf8'))?.record?.rows
      const pressure = rows?.contextPressure?.val?.pressureTokens
      return typeof pressure === 'number' && Number.isFinite(pressure) && pressure >= 0 ? pressure : null
    } catch {
      return null
    }
  }
  return null
}

/** State for one session on first sight. */
function initialState(now) {
  return {
    baseline: false,
    lastSeq: 0,
    lastEventAt: now,
    lastTurnEndSeq: 0,
    alertedApprovals: new Set(),
    contextLevel: null,
    stalled: false,
  }
}

/** One alert in the shape the dispatcher message consumes. */
function alertOf(kind, severity, sessionId, detail) {
  return { kind, severity, sessionId, detail }
}

/** The last event time, or the poll clock when a snapshot has no event. */
function lastEventTime(snapshot, now) {
  return typeof snapshot.last?.time === 'number' ? snapshot.last.time : now
}

/** Adopt a session on its first poll; report a session already idle after turn/end. */
function baselineAlerts(snapshot, previous, now) {
  if (previous.baseline) return []
  previous.baseline = true
  previous.lastSeq = snapshot.last?.seq ?? 0
  previous.lastEventAt = lastEventTime(snapshot, now)
  previous.lastTurnEndSeq = snapshot.lastTurnEnd?.seq ?? 0
  if (snapshot.running === false && snapshot.last?.type === 'turn/end') {
    return [alertOf('turn-end', 'high', snapshot.sessionId, 'session is idle after turn/end')]
  }
  return []
}

/** Note a new event and clear the stall latch. */
function noteActivity(snapshot, previous, now) {
  const lastSeq = snapshot.last?.seq ?? 0
  if (lastSeq === previous.lastSeq) return
  previous.lastSeq = lastSeq
  previous.lastEventAt = lastEventTime(snapshot, now)
  previous.stalled = false
}

/** Report a new turn/end after the baseline. */
function turnEndAlerts(snapshot, previous, now) {
  noteActivity(snapshot, previous, now)
  const turnEndSeq = snapshot.lastTurnEnd?.seq ?? 0
  if (turnEndSeq <= previous.lastTurnEndSeq) return []
  previous.lastTurnEndSeq = turnEndSeq
  return [alertOf('turn-end', 'high', snapshot.sessionId, `turn ${String(snapshot.lastTurnEnd?.turn ?? '?')} ended`)]
}

/** Report each approval id once. */
function approvalAlerts(snapshot, previous) {
  const alerts = []
  for (const approval of snapshot.pendingApprovals ?? []) {
    if (previous.alertedApprovals.has(approval.id)) continue
    previous.alertedApprovals.add(approval.id)
    alerts.push(alertOf(
      'approval',
      'high',
      snapshot.sessionId,
      `approval ${String(approval.id)} pending for ${String(approval.toolName ?? 'a tool')}`,
    ))
  }
  return alerts
}

/** Report each context level once, and reset the level after compaction. */
function contextAlerts(snapshot, previous) {
  const pressure = snapshot.pressureTokens
  if (typeof pressure !== 'number') return []
  const level = pressure >= CONTEXT_STOP ? 'stop' : pressure >= CONTEXT_WARN ? 'warn' : null
  if (level === null) {
    previous.contextLevel = null
    return []
  }
  if (level === previous.contextLevel) return []
  previous.contextLevel = level
  const stop = level === 'stop'
  return [alertOf(stop ? 'context-500k' : 'context-450k', stop ? 'blocker' : 'warning', snapshot.sessionId, `context pressure ${String(pressure)} tokens`)]
}

/** Report one stall per silent running stretch. */
function stallAlerts(snapshot, previous, now, stallMs) {
  if (snapshot.running !== true || previous.stalled) return []
  if (now - previous.lastEventAt < stallMs) return []
  previous.stalled = true
  return [alertOf('stalled', 'high', snapshot.sessionId, `no new event for ${String(Math.round((now - previous.lastEventAt) / 60_000))} minutes`)]
}

/**
 * Apply the anomaly rules to one poll of snapshots.
 *
 * Mutates `state` so a second poll sees the same baseline, approvals, and
 * context level. Returns only alerts that are new for this state.
 *
 * @param {Array<any>} snapshots Bounded session snapshots.
 * @param {{sessions: Map<string, any>}} state Watch state.
 * @param {{now: number, stallMs?: number}} options Clock and stall threshold.
 * @returns {Array<{kind: string, severity: 'high'|'blocker'|'warning', sessionId: string, detail: string}>} New alerts.
 */
export function evaluateSnapshots(snapshots, state, { now, stallMs = STALL_MS }) {
  const alerts = []
  for (const snapshot of snapshots) {
    const previous = state.sessions.get(snapshot.sessionId) ?? initialState(now)
    state.sessions.set(snapshot.sessionId, previous)
    alerts.push(...baselineAlerts(snapshot, previous, now))
    alerts.push(...turnEndAlerts(snapshot, previous, now))
    alerts.push(...approvalAlerts(snapshot, previous))
    alerts.push(...contextAlerts(snapshot, previous))
    alerts.push(...stallAlerts(snapshot, previous, now, stallMs))
  }
  return alerts
}

/** Build one bounded dispatcher message from this poll's alerts. */
export function formatAlertMessage(alerts, now = new Date()) {
  const shown = alerts.slice(0, 5)
  const lines = [`[event-watch] ${now.toISOString()}`, 'An execution session needs the dispatcher:']
  for (const alert of shown) {
    const detail = alert.detail.length <= 160 ? alert.detail : `${alert.detail.slice(0, 157)}…`
    lines.push(`- ${alert.sessionId} ${alert.kind}: ${detail}`)
  }
  if (alerts.length > shown.length) lines.push(`- ${String(alerts.length - shown.length)} more alerts not shown`)
  lines.push('Open the session in the Web GUI to approve or inspect; then verify the report and decide the next stage.')
  const text = lines.join('\n')
  return text.length <= 2000 ? text : `${text.slice(0, 1990)}\n…`
}

/**
 * Run one bounded inspection of all watched sessions and prompt on anomalies.
 *
 * @param {{wsUrl: string, sessionIds: string[], dispatcherId: string, projcacheDir?: string, state: object, now?: number, stallMs?: number, dryRun?: boolean}} input Watch input.
 * @returns {Promise<{alerts: Array<any>, prompted: boolean, text: string|null}>} Poll result.
 */
export async function watchOnce(input) {
  const snapshots = await inspectSessions(input.wsUrl, input.sessionIds)
  for (const snapshot of snapshots) snapshot.pressureTokens = readContextPressure(snapshot.sessionId, input.projcacheDir)
  const alerts = evaluateSnapshots(snapshots, input.state, { now: input.now ?? Date.now(), stallMs: input.stallMs })
  if (alerts.length === 0) return { alerts, prompted: false, text: null }
  const text = formatAlertMessage(alerts, new Date(input.now ?? Date.now()))
  if (input.dryRun === true) return { alerts, prompted: false, text }
  const request = buildPromptRequest({ sessionId: input.dispatcherId, text })
  await callController(input.wsUrl, `return await sc.prompt(${JSON.stringify(request)}, signal)`)
  return { alerts, prompted: true, text }
}

/**
 * Inspect every watched session host-side and return bounded summaries only.
 *
 * The full event list never crosses the inspector connection.
 */
export async function inspectSessions(wsUrl, sessionIds) {
  if (sessionIds.length === 0) throw new OrchestrationError('at least one --session is required', WATCH_EXIT.usage)
  return callController(wsUrl, `
    const ids = ${JSON.stringify(sessionIds)}
    const listed = await sc.list({}, signal)
    const byId = new Map((listed?.items ?? []).map((item) => [item.sessionId, item]))
    const sessions = []
    for (const sessionId of ids) {
      const inspection = await sc.inspect(sessionId, signal)
      const events = Array.isArray(inspection?.events) ? inspection.events : []
      const decided = new Set()
      for (const event of events) {
        if (event.type === 'approval/decided') decided.add(event.data?.id)
      }
      const pendingApprovals = []
      for (const event of events) {
        if (event.type !== 'approval/asked') continue
        const id = event.data?.id
        if (id !== undefined && !decided.has(id)) {
          pendingApprovals.push({ id, toolName: event.data?.toolName ?? null, time: event.time })
        }
      }
      const lastEvent = events.length === 0 ? null : events[events.length - 1]
      let lastTurnEnd = null
      for (let index = events.length - 1; index >= 0; index -= 1) {
        if (events[index].type === 'turn/end') {
          lastTurnEnd = { seq: events[index].seq, time: events[index].time, turn: events[index].data?.turn ?? null }
          break
        }
      }
      const summary = byId.get(sessionId)
      sessions.push({
        sessionId,
        meta: inspection?.meta ?? null,
        running: summary?.running === true,
        eventCount: events.length,
        last: lastEvent === null ? null : { seq: lastEvent.seq, type: lastEvent.type, time: lastEvent.time },
        lastTurnEnd,
        pendingApprovals,
      })
    }
    return sessions`)
}

/** Sleep one bounded delay. */
function sleep(milliseconds) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, Math.max(0, milliseconds)))
}

/** Parse CLI options once. */
function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      ws: { type: 'string' },
      session: { type: 'string', multiple: true },
      dispatcher: { type: 'string' },
      'poll-ms': { type: 'string' },
      'max-poll-ms': { type: 'string' },
      'stall-minutes': { type: 'string' },
      'timeout-minutes': { type: 'string' },
      'projcache-dir': { type: 'string' },
      once: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
    },
  })
  const sessions = values.session ?? []
  if (values.ws === undefined || sessions.length === 0 || values.dispatcher === undefined) {
    throw new OrchestrationError(
      'usage: event-watch.mjs --ws <WS> --session <id> [--session <id>] --dispatcher <id>',
      WATCH_EXIT.usage,
    )
  }
  return {
    wsUrl: values.ws,
    sessionIds: sessions,
    dispatcherId: values.dispatcher,
    pollMs: positiveInteger(values['poll-ms'], POLL_MIN_MS),
    maxPollMs: positiveInteger(values['max-poll-ms'], POLL_MAX_MS),
    stallMs: positiveInteger(values['stall-minutes'], 20) * 60_000,
    timeoutMs: positiveInteger(values['timeout-minutes'], DEFAULT_TIMEOUT_MINUTES) * 60_000,
    projcacheDir: values['projcache-dir'],
    once: values.once,
    dryRun: values['dry-run'],
  }
}

/** Parse one positive integer option. */
function positiveInteger(raw, fallback) {
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) throw new OrchestrationError(`invalid positive integer: ${raw}`, WATCH_EXIT.usage)
  return value
}

/** CLI entry. */
async function main() {
  const options = parseOptions(process.argv.slice(2))
  const state = createWatchState()
  const deadline = Date.now() + options.timeoutMs
  let delay = Math.min(options.pollMs, options.maxPollMs)
  for (;;) {
    const result = await watchOnce({
      wsUrl: options.wsUrl,
      sessionIds: options.sessionIds,
      dispatcherId: options.dispatcherId,
      projcacheDir: options.projcacheDir,
      state,
      stallMs: options.stallMs,
      dryRun: options.dryRun,
    })
    if (result.alerts.length > 0) {
      console.log(result.text)
      return WATCH_EXIT.ok
    }
    if (options.once) return WATCH_EXIT.ok
    if (Date.now() >= deadline) {
      console.log(JSON.stringify({ status: 'timeout', watched: options.sessionIds }))
      return WATCH_EXIT.timeout
    }
    await sleep(Math.min(delay, Math.max(0, deadline - Date.now())))
    delay = nextPollDelay(delay, options.maxPollMs)
  }
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(`event-watch: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = error instanceof OrchestrationError ? error.exitCode : WATCH_EXIT.failed
    },
  )
}
