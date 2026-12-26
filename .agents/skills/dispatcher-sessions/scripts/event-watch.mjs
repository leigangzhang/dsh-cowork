#!/usr/bin/env node
/**
 * Watch execution sessions; wake the dispatcher only on anomalies via sc.prompt.
 * State: watch-state/<sessionId>.json (+ .lock), atomic writes, pid lock,
 * heartbeat, inspector rediscovery on port 3080. Exit 0/2/3/4/5 = ok/usage/
 * failure/timeout/already watched; CLI args and state schema in README.
 * Usage: --session <id>... --dispatcher <id> [--port 3080] [--ws <WS>]
 *   [--state-dir <dir>] [--poll-ms n] [--max-poll-ms n] [--stall-minutes n]
 *   [--timeout-minutes n] [--projcache-dir <dir>] [--once] [--dry-run]
 *   | --status [--state-dir <dir>] | --ack <sessionId> [--state-dir <dir>]
 *   | --help
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { OrchestrationError, buildPromptRequest, callController, queueCollectorSource, runCommand } from './dsh-orch.mjs'
export const CONTEXT_WARN = 450_000
export const CONTEXT_STOP = 500_000
export const WATCH_EXIT = Object.freeze({ ok: 0, usage: 2, failed: 3, timeout: 4, locked: 5 })
export const POLL_MIN_MS = 30_000
export const POLL_MAX_MS = 300_000
export const STALL_MS = 20 * 60_000
export const STATE_VERSION = 1
export const DEFAULT_GUI_PORT = 3080
export const DEFAULT_MAX_FAILURES = 10
export const DEFAULT_RETRY_MS = 20_000
const STATE_SUBDIR = join('.dsh-cowork', 'orchestration', 'watch-state')
const MAX_ALERTED_APPROVALS = 100
const MAX_PENDING_APPROVALS = 20
const MAX_STATUS_SESSIONS = 50
const MAX_DETAIL = 160
const MAX_MESSAGE = 2000
const DEFAULT_TIMEOUT_MINUTES = 240
export const DEFAULT_WAIT_IDLE_TIMEOUT_MINUTES = 90
const DEFAULT_PROJCACHE_DIR = join(homedir(), '.dsh', 'storages', 'session_projcache', 'sessions')
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u
const DEFAULT_MUTEX_STALE_MS = 120_000
const MUTEX_TIMEOUT_MARGIN_MS = 10_000
const MUTEX_WAIT_MS = 25
const MUTEX_MAX_ATTEMPTS = 20_000
const STATE_DIR_MODE = 0o700
const STATE_FILE_MODE = 0o600
let tempCounter = 0
function messageOf(error) {
	return error instanceof Error ? error.message : String(error)
}
function iso(now) {
	return new Date(now).toISOString()
}
function asNumber(value, fallback) {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
function isObject(value) { return value !== null && typeof value === 'object' }
function orElse(value, fallback) { return value === undefined || value === null ? fallback : value }
function asStringArray(value) {
	return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}
function ensureStateDir(stateDir) {
	mkdirSync(stateDir, { recursive: true, mode: STATE_DIR_MODE })
	chmodSync(stateDir, STATE_DIR_MODE)
}
function isFiniteNumber(value) {
	return typeof value === 'number' && Number.isFinite(value)
}
export function assertSessionId(sessionId) {
	if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId) || sessionId.includes('..')) {
		throw new OrchestrationError(`invalid session id: ${String(sessionId)}`, WATCH_EXIT.usage)
	}
	return sessionId
}
export function stateDirFor(cwd = process.cwd()) {
	const override = process.env.DSH_WATCH_STATE_DIR
	if (typeof override === 'string' && override !== '') return resolve(override)
	return resolve(cwd, STATE_SUBDIR)
}
export function sessionStatePath(stateDir, sessionId) {
	return join(stateDir, `${assertSessionId(sessionId)}.json`)
}
export function sessionLockPath(stateDir, sessionId) {
	return join(stateDir, `${assertSessionId(sessionId)}.lock`)
}
export function nextPollDelay(previous, max = POLL_MAX_MS) {
	const floor = Math.min(POLL_MIN_MS, max)
	return Math.min(Math.max(floor, previous * 2), max)
}
export function readContextPressure(sessionId, directory = process.env.DSH_PROJCACHE_DIR ?? DEFAULT_PROJCACHE_DIR) {
	const bare = sessionId.replace(/^session-/u, '')
	for (const name of [`${sessionId}.json`, `${bare}.json`]) {
		const path = join(directory, name)
		if (!existsSync(path)) continue
		try {
			const pressure = JSON.parse(readFileSync(path, 'utf8'))?.record?.rows?.contextPressure?.val?.pressureTokens
			return typeof pressure === 'number' && Number.isFinite(pressure) && pressure >= 0 ? pressure : null
		} catch { return null }
	}
	return null
}
export function alertKey(sessionId, kind, seq) {
	return `${sessionId}:${kind}:${String(seq)}`
}
function alertOf(kind, severity, sessionId, detail, seq, now) {
	return {
		kind,
		severity,
		sessionId,
		detail,
		seq,
		key: alertKey(sessionId, kind, seq),
		observedAt: iso(now),
	}
}
function initialState(now) {
	return {
		baseline: false,
		lastSeq: 0,
		lastEventAt: now,
		lastTurnEnd: null,
		lastTurnEndSeq: 0,
		ackedSeq: 0,
		alertedApprovals: new Set(),
		contextLevel: null,
		stalled: false,
		pendingApprovals: [],
		corruptRecovery: null,
	}
}
function lastEventTime(snapshot, now) {
	return typeof snapshot.last?.time === 'number' ? snapshot.last.time : now
}
function lastTurnEndSeqOf(snapshot) {
	if (typeof snapshot.lastTurnEnd?.seq === 'number') return snapshot.lastTurnEnd.seq
	return snapshot.last?.type === 'turn/end' ? asNumber(snapshot.last.seq, 0) : 0
}
function contextLevelOf(pressure) {
	if (typeof pressure !== 'number') return null
	if (pressure >= CONTEXT_STOP) return 'context-500k'
	if (pressure >= CONTEXT_WARN) return 'context-450k'
	return null
}
function baselineDetail(snapshot) {
	const idle = snapshot.running === false && snapshot.last?.type === 'turn/end'
	return idle ? 'session is idle after an unacknowledged turn/end'
		: `turn ${String(snapshot.lastTurnEnd?.turn ?? '?')} ended before this watcher observed it`
}
function baselineAlerts(snapshot, previous, now) {
	if (previous.baseline) return []
	previous.baseline = true
	previous.lastSeq = asNumber(snapshot.last?.seq, previous.lastSeq)
	previous.lastEventAt = lastEventTime(snapshot, now)
	const turnEndSeq = lastTurnEndSeqOf(snapshot)
	previous.lastTurnEndSeq = turnEndSeq
	previous.lastTurnEnd = snapshot.lastTurnEnd ?? (turnEndSeq > 0 ? { seq: turnEndSeq, time: snapshot.last?.time ?? now, turn: null } : previous.lastTurnEnd)
	if (turnEndSeq <= previous.ackedSeq) return []
	return [alertOf('turn-end', 'high', snapshot.sessionId, baselineDetail(snapshot), turnEndSeq, now)]
}
function noteActivity(snapshot, previous, now) {
	const lastSeq = asNumber(snapshot.last?.seq, previous.lastSeq)
	if (lastSeq === previous.lastSeq) return
	previous.lastSeq = lastSeq
	previous.lastEventAt = lastEventTime(snapshot, now)
	previous.stalled = false
}
function turnEndAlerts(snapshot, previous, now) {
	noteActivity(snapshot, previous, now)
	const turnEnd = snapshot.lastTurnEnd ?? null
	if (turnEnd !== null) previous.lastTurnEnd = turnEnd
	const turnEndSeq = lastTurnEndSeqOf(snapshot)
	if (turnEndSeq <= previous.lastTurnEndSeq) return []
	previous.lastTurnEndSeq = turnEndSeq
	if (turnEndSeq <= previous.ackedSeq) return []
	return [alertOf('turn-end', 'high', snapshot.sessionId, `turn ${String(snapshot.lastTurnEnd?.turn ?? '?')} ended`, turnEndSeq, now)]
}
function approvalAlerts(snapshot, previous, now) {
	const alerts = []
	for (const approval of snapshot.pendingApprovals ?? []) {
		if (previous.alertedApprovals.has(approval.id)) continue
		previous.alertedApprovals.add(approval.id)
		const seq = asNumber(approval.seq, asNumber(snapshot.last?.seq, 0))
		alerts.push(alertOf(
			'approval',
			'high',
			snapshot.sessionId,
			`approval ${String(approval.id)} pending for ${String(approval.toolName ?? 'a tool')}`,
			seq,
			now,
		))
	}
	return alerts
}
function contextAlerts(snapshot, previous, now) {
	if (!isFiniteNumber(snapshot.pressureTokens)) return []
	const level = contextLevelOf(snapshot.pressureTokens)
	if (level === null) {
		previous.contextLevel = null
		return []
	}
	if (level === previous.contextLevel) return []
	previous.contextLevel = level
	const stop = level === 'context-500k'
	const seq = asNumber(snapshot.last?.seq, asNumber(snapshot.lastTurnEnd?.seq, 0))
	return [alertOf(level, stop ? 'blocker' : 'warning', snapshot.sessionId, `context pressure ${String(snapshot.pressureTokens)} tokens`, seq, now)]
}
function stallAlerts(snapshot, previous, now, stallMs) {
	if (snapshot.running !== true || previous.stalled) return []
	if (now - previous.lastEventAt < stallMs) return []
	previous.stalled = true
	const seq = asNumber(snapshot.last?.seq, 0)
	const minutes = Math.round((now - previous.lastEventAt) / 60_000)
	return [alertOf('stalled', 'high', snapshot.sessionId, `no new event for ${String(minutes)} minutes`, seq, now)]
}
export function evaluateSnapshots(snapshots, state, { now, stallMs = STALL_MS }) {
	const alerts = []
	for (const snapshot of snapshots) {
		const previous = state.sessions.get(snapshot.sessionId) ?? initialState(now)
		state.sessions.set(snapshot.sessionId, previous)
		alerts.push(...baselineAlerts(snapshot, previous, now))
		alerts.push(...turnEndAlerts(snapshot, previous, now))
		alerts.push(...approvalAlerts(snapshot, previous, now))
		alerts.push(...contextAlerts(snapshot, previous, now))
		alerts.push(...stallAlerts(snapshot, previous, now, stallMs))
	}
	return alerts
}
export function formatAlertMessage(alerts, now = new Date()) {
	const observed = now instanceof Date ? now : new Date(now)
	const fallbackObservedAt = observed.toISOString()
	const shown = alerts.slice(0, 5)
	const lines = [`[event-watch] observedAt=${fallbackObservedAt}`, 'An execution session needs the dispatcher:']
	for (const alert of shown) {
		const detail = alert.detail.length <= MAX_DETAIL ? alert.detail : `${alert.detail.slice(0, MAX_DETAIL - 1)}…`
		const key = alert.key ?? alertKey(alert.sessionId, alert.kind, alert.seq ?? 0)
		const observedAt = alert.observedAt ?? fallbackObservedAt
		lines.push(`- ${key} observedAt=${observedAt}: ${detail}`)
	}
	if (alerts.length > shown.length) lines.push(`- ${String(alerts.length - shown.length)} more alerts not shown`)
	lines.push('Open the session in the Web GUI to approve or inspect; then verify the report and decide the next stage.')
	const text = lines.join('\n')
	return text.length <= MAX_MESSAGE ? text : `${text.slice(0, MAX_MESSAGE - 10)}\n…`
}
function applyRecordToState(target, record) {
	target.lastSeq = record.lastSeq
	target.lastEventAt = record.lastEventAt
	target.lastTurnEnd = record.lastTurnEnd
	target.lastTurnEndSeq = record.lastTurnEndSeq
	target.ackedSeq = Math.max(asNumber(target.ackedSeq, 0), record.ackedSeq)
	target.alertedApprovals = [...record.alertedApprovals].slice(-MAX_ALERTED_APPROVALS)
	target.contextLevel = record.contextLevel
	target.stalled = record.stalled
	target.pendingApprovals = record.pendingApprovals.slice(0, MAX_PENDING_APPROVALS)
	if (record.corruptRecovery !== null) target.corruptRecovery = record.corruptRecovery
}
export function hydrateWatchRecord(raw, { now = Date.now(), baseline = false } = {}) {
	const state = raw ?? {}
	const level = state.contextLevel
	return {
		baseline,
		lastSeq: asNumber(state.lastSeq, 0),
		lastEventAt: asNumber(state.lastEventAt, now),
		lastTurnEnd: state.lastTurnEnd ?? null,
		lastTurnEndSeq: asNumber(state.lastTurnEndSeq, 0),
		ackedSeq: asNumber(state.ackedSeq, 0),
		alertedApprovals: new Set(asStringArray(state.alertedApprovals)),
		contextLevel: level === 'context-450k' || level === 'context-500k' ? level : null,
		stalled: state.stalled === true,
		pendingApprovals: Array.isArray(state.pendingApprovals) ? state.pendingApprovals.slice(0, MAX_PENDING_APPROVALS) : [],
		corruptRecovery: state.corruptRecovery ?? null,
	}
}
function initialPersistedState(sessionId, dispatcherId, now) {
	return {
		version: STATE_VERSION,
		sessionId,
		dispatcherId,
		watcher: null,
		lastSeq: 0,
		lastEventAt: now,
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
		updatedAt: iso(now),
	}
}
export function writeJsonAtomic(path, value) {
	mkdirSync(dirname(path), { recursive: true, mode: STATE_DIR_MODE })
	const temp = `${path}.tmp-${process.pid}-${String(tempCounter)}`
	tempCounter += 1
	try {
		const fd = openSync(temp, 'wx', STATE_FILE_MODE)
		try {
			writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`)
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		renameSync(temp, path)
	} catch (error) {
		try {
			unlinkSync(temp)
		} catch {
		}
		throw error
	}
}
export function readStateFile(path) {
	if (!existsSync(path)) return { state: null, error: null }
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8'))
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { state: null, error: 'state is not a JSON object' }
		}
		if (parsed.version !== STATE_VERSION) {
			return { state: null, error: `unsupported state version: ${String(parsed.version)}` }
		}
		return { state: parsed, error: null }
	} catch (error) {
		return { state: null, error: messageOf(error) }
	}
}
function backupCorruptState(path, now) {
	let backup = `${path}.corrupt-${String(now)}`
	if (existsSync(backup)) backup = `${backup}-${String(tempCounter)}`
	tempCounter += 1
	try {
		renameSync(path, backup)
		return backup
	} catch (error) {
		if (error?.code === 'ENOENT') return null
		throw error
	}
}
function sleep(milliseconds) {
	return new Promise((resolvePromise) => setTimeout(resolvePromise, Math.max(0, milliseconds)))
}
function mutexSettings(stateDir, sessionId, options) {
	const staleMs = options.staleMs ?? DEFAULT_MUTEX_STALE_MS
	return {
		sessionId,
		path: join(stateDir, `${assertSessionId(sessionId)}.mutex`),
		wait: options.sleep ?? sleep,
		now: options.now ?? Date.now,
		isAlive: options.isAlive ?? isProcessAlive,
		staleMs,
		timeoutMs: options.timeoutMs ?? staleMs + MUTEX_TIMEOUT_MARGIN_MS,
		pid: options.pid ?? process.pid,
	}
}
async function waitForMutex(settings, body) {
	const started = Date.now()
	for (let attempt = 0; attempt < MUTEX_MAX_ATTEMPTS; attempt += 1) {
		if (tryCreateFile(settings.path, body)) return
		if (clearStaleMutex(settings.path, settings.staleMs, settings.isAlive, settings.now)) continue
		if (attempt > 0 && Date.now() - started > settings.timeoutMs) {
			throw new OrchestrationError(`watch state mutex timeout for ${settings.sessionId}`, WATCH_EXIT.failed)
		}
		await settings.wait(MUTEX_WAIT_MS)
	}
	throw new OrchestrationError(`watch state mutex timeout for ${settings.sessionId}`, WATCH_EXIT.failed)
}
export async function acquireStateMutex(stateDir, sessionId, options = {}) {
	const settings = mutexSettings(stateDir, sessionId, options)
	ensureStateDir(stateDir)
	const startedAtMs = settings.now()
	const token = { pid: settings.pid, nonce: randomUUID(), startedAt: iso(startedAtMs), startedAtMs }
	await waitForMutex(settings, `${JSON.stringify(token)}\n`)
	return () => { releaseMutex(settings.path, token) }
}
function readMutexToken(path) {
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8'))
		if (!isObject(parsed)) return null
		if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null
		if (typeof parsed.nonce !== 'string' || parsed.nonce === '') return null
		return parsed
	} catch {
		return null
	}
}
function releaseMutex(path, token) {
	const current = readMutexToken(path)
	if (current === null || current.pid !== token.pid || current.nonce !== token.nonce) return false
	try {
		unlinkSync(path)
		return true
	} catch (error) {
		if (error?.code === 'ENOENT') return false
		throw error
	}
}
function tryCreateFile(path, body) {
	const temp = `${path}.tmp-${process.pid}-${String(tempCounter)}`
	tempCounter += 1
	try {
		const fd = openSync(temp, 'wx', STATE_FILE_MODE)
		try {
			writeFileSync(fd, body)
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		try {
			linkSync(temp, path)
			return true
		} catch (error) {
			if (error?.code === 'EEXIST') return false
			throw error
		}
	} finally {
		try {
			unlinkSync(temp)
		} catch {
		}
	}
}
function clearStaleMutex(path, staleMs, isAlive, now) {
	try {
		const stat = statSync(path)
		const token = readMutexToken(path)
		if (token !== null) {
			if (!isAlive(token.pid)) {
				unlinkSync(path)
				return true
			}
			const startedMs = asNumber(token.startedAtMs, stat.mtimeMs)
			if (now() - startedMs > staleMs) {
				unlinkSync(path)
				return true
			}
			return false
		}
		if (now() - stat.mtimeMs <= staleMs) return false
		unlinkSync(path)
		return true
	} catch (error) {
		if (error?.code === 'ENOENT') return true
		throw error
	}
}
function prepareStateRead(path, options, now) {
	const read = readStateFile(path)
	const backup = read.error !== null && options.recoverCorrupt !== false ? backupCorruptState(path, now()) : null
	return { read, backup, raw: read.error !== null ? null : read.state }
}
function writeUpdatedState(path, next, sessionId, now) {
	next.version = STATE_VERSION; next.sessionId = sessionId; next.updatedAt = iso(now)
	writeJsonAtomic(path, next)
}
function guardAllows(guard) {
	return typeof guard !== 'function' || guard()
}
function nextStateOf(outcome, raw) {
	return outcome.state !== undefined ? outcome.state : raw
}
function shouldWriteState(next, outcome) {
	return next !== null && next !== undefined && outcome.write !== false
}
export async function updateSessionState(stateDir, sessionId, mutate, options = {}) {
	const now = options.now ?? Date.now
	if (!guardAllows(options.guard)) return undefined
	const release = await acquireStateMutex(stateDir, sessionId, { sleep: options.sleep, isAlive: options.isAlive })
	try {
		if (!guardAllows(options.guard)) return undefined
		const path = sessionStatePath(stateDir, sessionId)
		const { read, backup, raw } = prepareStateRead(path, options, now)
		const outcome = (await mutate(raw, { error: read.error, corruptBackup: backup, path })) ?? {}
		const next = nextStateOf(outcome, raw)
		if (shouldWriteState(next, outcome)) writeUpdatedState(path, next, sessionId, now())
		return outcome.value
	} finally { release() }
}
export function readSessionState(stateDir, sessionId) {
	return readStateFile(sessionStatePath(stateDir, sessionId))
}
export function isProcessAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return false
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return error?.code === 'EPERM'
	}
}
function readLockFile(path) {
	if (!existsSync(path)) return null
	try {
		const parsed = JSON.parse(readFileSync(path, 'utf8'))
		if (parsed === null || typeof parsed !== 'object') return null
		return Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed : null
	} catch {
		return null
	}
}
function lockStaleThreshold(context, state) {
	const intervalMs = Math.max(asNumber(state?.watcher?.pollMs, context.pollMs), context.pollMs)
	return context.lockStaleMs ?? Math.max(intervalMs * 3, 30_000)
}
function lockStaleReason(existing, context) {
	if (!context.isAlive(existing.pid)) return 'pid-dead'
	const state = readStateFile(sessionStatePath(context.stateDir, context.sessionId)).state
	const threshold = lockStaleThreshold(context, state)
	const heartbeatMs = asNumber(state?.watcher?.heartbeatAtMs, null)
	if (heartbeatMs !== null) return context.now - heartbeatMs > threshold ? 'heartbeat-stale' : null
	const startedMs = asNumber(existing.startedAtMs, null)
	if (startedMs === null) return 'lock-expired'
	return context.now - startedMs > threshold ? 'lock-expired' : null
}
function unlinkIfExists(path) {
	try { unlinkSync(path) } catch (error) { if (error?.code !== 'ENOENT') throw error }
}
function unreadableLockState(path, context) {
	let stat
	try { stat = statSync(path) } catch (error) {
		if (error?.code === 'ENOENT') return null
		throw error
	}
	const state = readStateFile(sessionStatePath(context.stateDir, context.sessionId)).state
	return context.now - stat.mtimeMs > lockStaleThreshold(context, state)
}
function claimOneLock(path, body, context) {
	if (tryCreateFile(path, body)) return { acquired: true, pid: context.pid }
	const existing = readLockFile(path)
	if (existing === null) {
		const stale = unreadableLockState(path, context)
		if (stale === null) return null
		if (!stale) return { acquired: false, holderPid: null, reason: 'unreadable-lock' }
		unlinkIfExists(path)
		return null
	}
	if (lockStaleReason(existing, context) === null) return { acquired: false, holderPid: existing.pid, reason: 'alive' }
	unlinkIfExists(path)
	return null
}
export function acquireSessionLock(stateDir, sessionId, options = {}) {
	const { pid = process.pid, isAlive = isProcessAlive, pollMs = POLL_MIN_MS, lockStaleMs = null } = options
	const now = options.now ?? Date.now()
	const path = sessionLockPath(stateDir, sessionId)
	ensureStateDir(stateDir)
	const context = { pid, now, isAlive, lockStaleMs, pollMs, stateDir, sessionId }
	const body = `${JSON.stringify({ pid, startedAt: iso(now), startedAtMs: now, sessionId })}\n`
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const result = claimOneLock(path, body, context)
		if (result !== null) return result
	}
	return { acquired: false, holderPid: null, reason: 'contended' }
}
export function releaseSessionLock(stateDir, sessionId, pid = process.pid) {
	const path = sessionLockPath(stateDir, sessionId)
	const existing = readLockFile(path)
	if (existing === null || existing.pid !== pid) return false
	try {
		unlinkSync(path)
		return true
	} catch (error) {
		if (error?.code === 'ENOENT') return false
		throw error
	}
}
function ownsAllLocks(stateDir, sessionIds, pid) {
	return sessionIds.every((sessionId) => {
		const existing = readLockFile(sessionLockPath(stateDir, sessionId))
		return existing !== null && existing.pid === pid
	})
}
function releaseOwnedLocks(stateDir, sessionIds, pid) {
	for (const sessionId of sessionIds) releaseSessionLock(stateDir, sessionId, pid)
}
function watcherOwnsLocks(ctx) {
	if (ctx.options.dryRun === true) return true
	return ownsAllLocks(ctx.options.stateDir, ctx.options.sessionIds, ctx.pid)
}
async function promptChecked(send, wsUrl, dispatcherId, text, request) {
	try {
		await send(wsUrl, dispatcherId, text, request)
		return { ok: true, error: null }
	} catch (error) {
		return { ok: false, error: messageOf(error) }
	}
}
function makePromptChecked(send) {
	return (ws, dispatcherId, text) => {
		try {
			const request = buildPromptRequest({ sessionId: dispatcherId, text })
			return promptChecked(send, ws, dispatcherId, text, request)
		} catch (error) {
			return Promise.resolve({ ok: false, error: messageOf(error) })
		}
	}
}
async function defaultPrompt(wsUrl, _dispatcherId, _text, request) {
	await callController(wsUrl, `return await sc.prompt(${JSON.stringify(request)}, signal)`)
}
function runLsof(args) {
	const result = spawnSync('lsof', args, { encoding: 'utf8', timeout: 5_000 })
	return typeof result.stdout === 'string' ? result.stdout : ''
}
function lsofPidOnPort(port, run) {
	const output = run(['-nP', `-iTCP:${String(port)}`, '-sTCP:LISTEN', '-t'])
	const line = output.split(/\r?\n/u).map((item) => item.trim()).find((item) => /^\d+$/u.test(item))
	return line === undefined ? null : Number(line)
}
function lsofListeningPorts(pid, run) {
	const output = run(['-nP', '-a', '-p', String(pid), '-iTCP', '-sTCP:LISTEN', '-Fn'])
	const ports = new Set()
	for (const line of output.split(/\r?\n/u)) {
		if (!line.startsWith('n')) continue
		const match = /:(\d+)$/u.exec(line)
		if (match !== null) ports.add(Number(match[1]))
	}
	return [...ports].sort((left, right) => left - right)
}
export function pickInspectorTarget({ candidates, whereByWs, hostPid = null, projectRoot = null }) {
	const usable = candidates.filter((entry) => typeof entry.ws === 'string' && entry.ws !== '')
	if (usable.length === 0) return null
	const rooted = projectRoot === null
		? usable
		: usable.filter((entry) => {
			const info = whereByWs.get(entry.ws)
			return info !== undefined && typeof info.cwd === 'string' && resolve(info.cwd) === resolve(projectRoot)
		})
	if (rooted.length === 0) return null
	if (hostPid !== null) {
		const exact = rooted.find((entry) => whereByWs.get(entry.ws)?.pid === hostPid)
		if (exact !== undefined) return exact
	}
	return rooted[0]
}
async function safeTargets(targets, ports) {
	if (ports.length === 0) return []
	try {
		const entries = await targets(ports.map(String))
		return Array.isArray(entries) ? entries.filter((entry) => typeof entry?.ws === 'string' && entry.ws !== '') : []
	} catch {
		return []
	}
}
async function discoverCandidates(guiPort, targets, lsof) {
	const direct = await safeTargets(targets, [guiPort])
	if (direct.length > 0) return { candidates: direct, hostPid: null }
	const hostPid = lsofPidOnPort(guiPort, lsof)
	if (hostPid === null) return { candidates: [], hostPid: null }
	const ports = lsofListeningPorts(hostPid, lsof).filter((port) => port !== guiPort)
	return { candidates: await safeTargets(targets, ports), hostPid }
}
async function whereMap(candidates, where) {
	const found = new Map()
	for (const candidate of candidates.slice(0, 5)) {
		try { found.set(candidate.ws, await where(candidate.ws)) } catch { /* unselected */ }
	}
	return found
}
export async function discoverInspector(options = {}, deps = {}) {
	const guiPort = options.guiPort ?? DEFAULT_GUI_PORT
	const targets = deps.targets ?? ((ports) => runCommand('targets', ports))
	const where = deps.where ?? ((ws) => runCommand('where', [ws]))
	const lsof = deps.lsof ?? runLsof
	const { candidates, hostPid } = await discoverCandidates(guiPort, targets, lsof)
	if (candidates.length === 0) throw new OrchestrationError(`no inspector target found from Web GUI port ${String(guiPort)}`, WATCH_EXIT.failed)
	const whereByWs = await whereMap(candidates, where)
	const picked = pickInspectorTarget({ candidates, whereByWs, hostPid, projectRoot: options.projectRoot ?? null })
	if (picked === null) throw new OrchestrationError(`no inspector target matched project root ${String(options.projectRoot ?? null)} on port discovery`, WATCH_EXIT.failed)
	return picked.ws
}
async function discoverWithFallback(options, deps) {
	try {
		return await discoverInspector({ guiPort: options.guiPort, projectRoot: options.repoRoot }, deps)
	} catch (error) {
		if (typeof options.wsUrl === 'string' && options.wsUrl !== '') return options.wsUrl
		throw error
	}
}
/** True only for the target session's own not-found failure message or code. */
export function isTargetSessionNotFoundMessage(message, sessionId) {
	const text = String(message)
	return text.includes(`session "${String(sessionId)}" not found`) || text.includes('session/not-found')
}
export function buildInspectSessionsExpression(sessionIds, { allowMissing = false, includeQueue = false } = {}) {
	if (!Array.isArray(sessionIds) || sessionIds.length === 0) throw new OrchestrationError('at least one --session is required', WATCH_EXIT.usage)
	const queueSource = includeQueue ? `${queueCollectorSource()}\n\t\t` : ''
	const queueLine = includeQueue ? '\n\t\t\tconst queued = collectQueuedItems(events, null).pending' : ''
	const queueField = includeQueue ? ', queued' : ''
	const missingQueueField = includeQueue ? ', queued: []' : ''
	return `
		${queueSource}const ids = ${JSON.stringify(sessionIds)}
		const allowMissing = ${JSON.stringify(allowMissing === true)}
		const listed = await sc.list({}, signal)
		const byId = new Map((listed?.items ?? []).map((item) => [item.sessionId, item]))
		const sessions = []
		for (const sessionId of ids) {
			const summary = byId.get(sessionId)
			let inspection
			let exists = !(allowMissing && summary === undefined)
			if (exists) {
				try {
					inspection = await sc.inspect(sessionId, signal)
				} catch (error) {
					const message = error && typeof error.message === 'string' ? error.message : String(error)
					if (allowMissing && (${isTargetSessionNotFoundMessage.toString()})(message, sessionId)) exists = false
					else throw error
				}
			}
			if (!exists) {
				sessions.push({ sessionId, exists: false, meta: null, running: false, eventCount: 0, last: null, lastTurnStart: null, lastTurnEnd: null, pendingApprovals: []${missingQueueField} })
				continue
			}
			if (inspection === null || typeof inspection !== 'object' || !Array.isArray(inspection.events)) throw new Error('inspect returned no events for ' + sessionId)
			const events = inspection.events
			const decided = new Set(events.filter((e) => e.type === 'approval/decided').map((e) => e.data?.id))
			const pendingApprovals = events
				.filter((e) => e.type === 'approval/asked' && e.data?.id !== undefined && !decided.has(e.data.id))
				.map((e) => ({ id: e.data.id, toolName: e.data.toolName ?? null, time: e.time, seq: e.seq }))
			const last = events.length === 0 ? null : events[events.length - 1]
			const turnStart = [...events].reverse().find((e) => e.type === 'turn/start')
			const turnEnd = [...events].reverse().find((e) => e.type === 'turn/end')${queueLine}
			sessions.push({ sessionId, exists: true, meta: inspection?.meta ?? null, running: summary?.running === true,
				eventCount: events.length, last: last === null ? null : { seq: last.seq, type: last.type, time: last.time },
				lastTurnStart: turnStart === undefined ? null : { seq: turnStart.seq, time: turnStart.time, turn: turnStart.data?.turn ?? null },
				lastTurnEnd: turnEnd === undefined ? null : { seq: turnEnd.seq, time: turnEnd.time, turn: turnEnd.data?.turn ?? null },
				pendingApprovals${queueField} })
		}
		return sessions`
}
export async function inspectSessions(wsUrl, sessionIds, options = {}) {
	if (sessionIds.length === 0) throw new OrchestrationError('at least one --session is required', WATCH_EXIT.usage)
	return callController(wsUrl, buildInspectSessionsExpression(sessionIds, {
		allowMissing: options.allowMissing === true,
		includeQueue: options.includeQueue === true,
	}))
}

function watcherMeta(previous, { pid, startedAt, startedAtMs, now, pollMs, ws, lastPollOk }) {
	const base = previous !== null && typeof previous === 'object' ? previous : {}
	return {
		...base,
		pid,
		startedAt: base.startedAt ?? startedAt,
		startedAtMs: asNumber(base.startedAtMs, startedAtMs),
		heartbeatAt: iso(now),
		heartbeatAtMs: now,
		lastPollAt: iso(now),
		lastPollAtMs: now,
		pollMs,
		ws,
		lastPollOk,
	}
}
function writeRawState(stateDir, sessionId, raw, now) {
	raw.version = STATE_VERSION
	raw.sessionId = sessionId
	raw.updatedAt = iso(now)
	writeJsonAtomic(sessionStatePath(stateDir, sessionId), raw)
}
async function writeHeartbeatOnly(stateDir, sessionId, meta, lastError, now, guard) {
	await updateSessionState(stateDir, sessionId, (raw) => {
		if (raw === null) return { write: false }
		raw.watcher = meta
		raw.lastError = lastError
		return {}
	}, { now: () => now, recoverCorrupt: false, guard })
}
async function initializeSessionState(stateDir, sessionId, dispatcherId, meta, now) {
	let corrupt = false
	const value = await updateSessionState(stateDir, sessionId, (raw, context) => {
		const state = raw ?? initialPersistedState(sessionId, dispatcherId, now)
		state.dispatcherId = dispatcherId
		state.watcher = meta
		if (context.corruptBackup !== null) {
			corrupt = true
			state.corruptRecovery = { at: iso(now), backup: basename(context.corruptBackup) }
		}
		return { state, value: { corrupt } }
	}, { now: () => now, recoverCorrupt: true })
	return value?.corrupt === true
}
function adoptAfterRecovery(record, snapshot, now, backupName) {
	const turnEndSeq = lastTurnEndSeqOf(snapshot)
	record.baseline = true
	record.lastSeq = asNumber(snapshot.last?.seq, record.lastSeq)
	record.lastEventAt = lastEventTime(snapshot, now)
	record.lastTurnEndSeq = turnEndSeq
	record.lastTurnEnd = snapshot.lastTurnEnd ?? record.lastTurnEnd
	record.ackedSeq = Math.max(record.ackedSeq, turnEndSeq)
	record.stalled = false
	if (isFiniteNumber(snapshot.pressureTokens)) record.contextLevel = contextLevelOf(snapshot.pressureTokens)
	record.alertedApprovals = new Set(
		(snapshot.pendingApprovals ?? []).map((approval) => approval?.id).filter((id) => typeof id === 'string'),
	)
	record.corruptRecovery = {
		at: iso(now),
		backup: backupName ?? record.corruptRecovery?.backup ?? null,
	}
	return record
}
function evaluateDryRun(ctx, snapshots, now) {
	const alerts = []
	for (const snapshot of snapshots) {
		const read = readSessionState(ctx.options.stateDir, snapshot.sessionId)
		if (read.error !== null) {
			alerts.push(alertOf('state-corrupt', 'high', snapshot.sessionId, `watch state is unreadable: ${read.error}`, asNumber(snapshot.last?.seq, 0), now))
			continue
		}
		const record = hydrateWatchRecord(read.state, { now, baseline: false })
		alerts.push(...evaluateSnapshots([snapshot], { sessions: new Map([[snapshot.sessionId, record]]) }, { now, stallMs: ctx.options.stallMs }))
	}
	return alerts
}
function corruptionAlert(sessionId, snapshot, backup, record, now) {
	const backupName = backup === null ? String(record.corruptRecovery?.backup ?? 'unknown') : basename(backup)
	return alertOf('state-corrupt', 'high', sessionId, `watch state was unreadable; backup ${backupName}; inspect the session`, asNumber(snapshot.last?.seq, 0), now)
}
function finishRecord(record, snapshot) {
	record.pendingApprovals = (snapshot.pendingApprovals ?? []).slice(0, MAX_PENDING_APPROVALS)
	record.lastTurnEnd = snapshot.lastTurnEnd ?? record.lastTurnEnd
	return record
}
function evaluateOneSession(ctx, sessionId, snapshot, raw, backup, meta, now) {
	raw.watcher = meta
	raw.lastError = null
	raw.dispatcherId = ctx.options.dispatcherId
	let record = hydrateWatchRecord(raw, { now, baseline: ctx.baselineDone.has(sessionId) })
	const recovering = backup !== null || ctx.pendingRecovery.has(sessionId)
	if (recovering) record = adoptAfterRecovery(record, snapshot, now, backup === null ? null : basename(backup))
	const alerts = recovering ? [corruptionAlert(sessionId, snapshot, backup, record, now)]
		: evaluateSnapshots([snapshot], { sessions: new Map([[sessionId, record]]) }, { now, stallMs: ctx.options.stallMs })
	return { sessionId, raw, record: finishRecord(record, snapshot), alerts }
}
function evaluatePollStates(ctx, snapshots, rawStates, corruptBackups, meta, now) {
	const alerts = []
	const evaluated = []
	const snapById = new Map(snapshots.map((snapshot) => [snapshot.sessionId, snapshot]))
	for (const sessionId of ctx.options.sessionIds) {
		const snapshot = snapById.get(sessionId)
		if (snapshot === undefined) continue
		const entry = evaluateOneSession(ctx, sessionId, snapshot, rawStates.get(sessionId), corruptBackups.get(sessionId) ?? null, meta, now)
		evaluated.push(entry)
		alerts.push(...entry.alerts)
	}
	return { alerts, evaluated }
}
function readPersistedForWrite(ctx, entry) {
	const read = readStateFile(sessionStatePath(ctx.options.stateDir, entry.sessionId))
	const raw = read.state ?? entry.raw
	raw.watcher = entry.raw.watcher
	raw.lastError = null
	raw.dispatcherId = entry.raw.dispatcherId
	return raw
}
function commitPollStates(ctx, evaluated, now) {
	for (const entry of evaluated) {
		if (!watcherOwnsLocks(ctx)) return false
		const raw = readPersistedForWrite(ctx, entry)
		applyRecordToState(raw, entry.record)
		if (entry.alerts.length > 0) {
			const last = entry.alerts[entry.alerts.length - 1]
			raw.lastAlert = {
				kind: last.kind,
				key: last.key,
				seq: last.seq,
				observedAt: last.observedAt,
				at: iso(now),
				acknowledged: false,
			}
		}
		writeRawState(ctx.options.stateDir, entry.sessionId, raw, now)
		ctx.baselineDone.add(entry.sessionId)
		ctx.pendingRecovery.delete(entry.sessionId)
	}
	return true
}
function failPollState(ctx, evaluated, lastError, now) {
	for (const entry of evaluated) {
		if (!watcherOwnsLocks(ctx)) return false
		const raw = readPersistedForWrite(ctx, entry)
		raw.lastError = lastError
		writeRawState(ctx.options.stateDir, entry.sessionId, raw, now)
	}
	return true
}
function clipMessage(message) {
	return message.length <= 300 ? message : `${message.slice(0, 299)}…`
}
async function runPollCycle(ctx) {
	let ws = null
	let snapshots = null
	let error = null
	try {
		ws = await ctx.discover()
		snapshots = await ctx.inspect(ws, ctx.options.sessionIds)
	} catch (caught) {
		error = caught
	}
	const now = ctx.now()
	const meta = watcherMeta(null, {
		pid: ctx.pid,
		startedAt: ctx.startedAt,
		startedAtMs: ctx.startedAtMs,
		now,
		pollMs: ctx.pollIntervalMs ?? ctx.options.pollMs,
		ws,
		lastPollOk: error === null,
	})
	if (error !== null) {
		if (!watcherOwnsLocks(ctx)) return { error, ws, alerts: [], text: null, prompted: false, abandoned: true }
		const lastError = { message: clipMessage(messageOf(error)), at: iso(now) }
		for (const sessionId of ctx.options.sessionIds) {
			await writeHeartbeatOnly(ctx.options.stateDir, sessionId, meta, lastError, now, () => watcherOwnsLocks(ctx))
		}
		return { error, ws, alerts: [], text: null, prompted: false }
	}
	for (const snapshot of snapshots) {
		snapshot.pressureTokens = readContextPressure(snapshot.sessionId, ctx.options.projcacheDir)
	}
	if (ctx.options.dryRun === true) {
		const alerts = evaluateDryRun(ctx, snapshots, now)
		return { error: null, ws, alerts, text: alerts.length === 0 ? null : formatAlertMessage(alerts, new Date(now)), prompted: false }
	}
	return runTrackedPoll(ctx, snapshots, ws, meta, now)
}
function releaseMutexes(releases) {
	for (const release of releases.reverse()) release()
}
async function acquireTrackedMutexes(ctx, sessionIds) {
	const releases = []
	try {
		for (const sessionId of sessionIds) {
			releases.push(await acquireStateMutex(ctx.options.stateDir, sessionId, { sleep: ctx.sleep, isAlive: ctx.isAlive }))
			if (!watcherOwnsLocks(ctx)) {
				releaseMutexes(releases)
				return { releases: [], abandoned: true }
			}
		}
		return { releases, abandoned: false }
	} catch (error) {
		releaseMutexes(releases)
		throw error
	}
}
function abandonedCycle(ws, alerts = [], text = null) {
	return { error: null, ws, alerts, text, prompted: false, abandoned: true }
}
function loadTrackedStates(ctx, now) {
	const rawStates = new Map()
	const corruptBackups = new Map()
	for (const sessionId of ctx.options.sessionIds) {
		const path = sessionStatePath(ctx.options.stateDir, sessionId)
		const read = readStateFile(path)
		if (read.error !== null) {
			corruptBackups.set(sessionId, backupCorruptState(path, now))
			rawStates.set(sessionId, initialPersistedState(sessionId, ctx.options.dispatcherId, now))
			ctx.pendingRecovery.add(sessionId)
		} else {
			rawStates.set(sessionId, read.state ?? initialPersistedState(sessionId, ctx.options.dispatcherId, now))
		}
	}
	return { rawStates, corruptBackups }
}
async function persistPromptOutcome(ctx, { ws, sessionIds, alerts, text, evaluated, now, result }) {
	if (!watcherOwnsLocks(ctx)) return abandonedCycle(ws, alerts, text)
	const reacquired = await acquireTrackedMutexes(ctx, sessionIds)
	try {
		if (reacquired.abandoned || !watcherOwnsLocks(ctx)) return abandonedCycle(ws, alerts, text)
		if (result.ok) {
			if (!commitPollStates(ctx, evaluated, now)) return abandonedCycle(ws, alerts, text)
			return { error: null, ws, alerts, text, prompted: true }
		}
		const lastError = { message: clipMessage(String(result.error)), at: iso(now) }
		if (!failPollState(ctx, evaluated, lastError, now)) return abandonedCycle(ws, alerts, text)
		return { error: new Error(`prompt failed: ${String(result.error)}`), ws, alerts, text, prompted: false }
	} finally {
		releaseMutexes(reacquired.releases)
	}
}
async function runTrackedPoll(ctx, snapshots, ws, meta, now) {
	if (!watcherOwnsLocks(ctx)) return abandonedCycle(ws)
	const sessionIds = [...ctx.options.sessionIds].sort()
	const acquired = await acquireTrackedMutexes(ctx, sessionIds)
	if (acquired.abandoned) return abandonedCycle(ws)
	let releases = acquired.releases
	try {
		const { rawStates, corruptBackups } = loadTrackedStates(ctx, now)
		const { alerts, evaluated } = evaluatePollStates(ctx, snapshots, rawStates, corruptBackups, meta, now)
		if (alerts.length === 0) {
			if (!commitPollStates(ctx, evaluated, now)) return abandonedCycle(ws)
			return { error: null, ws, alerts, text: null, prompted: false }
		}
		const text = formatAlertMessage(alerts, new Date(now))
		releaseMutexes(releases)
		releases = []
		if (!watcherOwnsLocks(ctx)) return abandonedCycle(ws)
		const result = await ctx.promptChecked(ws, ctx.options.dispatcherId, text)
		return await persistPromptOutcome(ctx, { ws, sessionIds, alerts, text, evaluated, now, result })
	} finally {
		releaseMutexes(releases)
	}
}
async function finishWatcher(ctx, { code, reason, message, lastWs }) {
	const now = ctx.now()
	const options = ctx.options
	if (options.dryRun === true) {
		ctx.log(JSON.stringify({ status: reason, watched: options.sessionIds, exitCode: code, message: message ?? null }))
		return code
	}
	if (!watcherOwnsLocks(ctx)) return code
	const own = () => watcherOwnsLocks(ctx)
	const alerts = []
	for (const sessionId of options.sessionIds) {
		await updateSessionState(options.stateDir, sessionId, (raw, context) => {
			const state = raw ?? initialPersistedState(sessionId, options.dispatcherId, now)
			if (context.corruptBackup !== null) state.corruptRecovery = { at: iso(now), backup: basename(context.corruptBackup) }
			const seq = asNumber(state.lastSeq, 0)
			state.dispatcherId = options.dispatcherId
			state.exit = { code, reason, message: message ?? null, at: iso(now), lastSeq: seq, acknowledged: false, notified: false, notifyError: null }
			const detail = `watcher exited ${String(code)}: ${reason}${message === null || message === undefined ? '' : ` (${message})`}`
			alerts.push(alertOf('watch-exit', code === WATCH_EXIT.timeout ? 'high' : 'blocker', sessionId, detail, seq, now))
			return { state }
		}, { now: () => now, recoverCorrupt: true, guard: own })
	}
	if (!watcherOwnsLocks(ctx)) return code
	const text = formatAlertMessage(alerts, new Date(now))
	const notification = await notifyExit(ctx, text, lastWs)
	for (const sessionId of options.sessionIds) {
		await updateSessionState(options.stateDir, sessionId, (raw) => {
			if (raw === null || raw.exit === null || typeof raw.exit !== 'object') return { write: false }
			raw.exit.notified = notification.ok
			raw.exit.notifyError = notification.error
			return {}
		}, { now: () => now, recoverCorrupt: false, guard: own })
	}
	if (notification.ok) ctx.log(text)
	else ctx.log(`event-watch: exit ${String(code)} (${reason}) could not notify dispatcher: ${String(notification.error)}`)
	return code
}
async function notifyExit(ctx, text, lastWs) {
	try {
		let ws = lastWs
		if (typeof ws !== 'string' || ws === '') {
			ws = await ctx.discover()
		}
		const result = await ctx.promptChecked(ws, ctx.options.dispatcherId, text)
		return { ok: result.ok, error: result.error }
	} catch (error) {
		return { ok: false, error: messageOf(error) }
	}
}
function defaultLog(line) { console.log(line) }
function makeDiscover(normalized, deps) {
	return deps.discover ?? (() => discoverWithFallback(normalized, deps.discovery))
}
function processDefaults(deps) {
	return { pid: deps.pid ?? process.pid, isAlive: deps.isProcessAlive ?? isProcessAlive }
}
function buildWatcherContext(options, deps) {
	const now = deps.now ?? Date.now
	const normalized = { ...options, stateDir: options.stateDir ?? stateDirFor(), dispatcherId: options.dispatcherId, sessionIds: options.sessionIds }
	const { pid, isAlive } = processDefaults(deps)
	const ctx = {
		options: normalized, now, sleep: deps.sleep ?? sleep, log: deps.log ?? defaultLog, pid, isAlive,
		startedAt: iso(now()), startedAtMs: now(), discover: makeDiscover(normalized, deps),
		inspect: deps.inspect ?? inspectSessions, promptChecked: makePromptChecked(deps.prompt ?? defaultPrompt),
		pollIntervalMs: Math.min(normalized.pollMs, normalized.maxPollMs), baselineDone: new Set(), pendingRecovery: new Set(),
	}
	return { ctx, pid, isAlive }
}
async function notifyBestEffort(ctx, code, reason, message) {
	const now = ctx.now()
	const sessionId = ctx.options.sessionIds[0] ?? 'watcher'
	const detail = `watcher exited ${String(code)}: ${reason}${message === '' ? '' : ` (${message})`}`
	const text = formatAlertMessage([alertOf('watch-exit', 'blocker', sessionId, detail, 0, now)], new Date(now))
	const notification = await notifyExit(ctx, text, null)
	if (notification.ok) ctx.log(text)
	else ctx.log(`event-watch: exit ${String(code)} (${reason}) could not notify dispatcher: ${String(notification.error)}`)
}
async function handleUncaughtWatcherError(ctx, error) {
	const code = error instanceof OrchestrationError ? error.exitCode : WATCH_EXIT.failed
	const reason = 'unexpected-error'
	const message = clipMessage(messageOf(error))
	if (ctx.options.dryRun === true) {
		try {
			return await finishWatcher(ctx, { code, reason, message, lastWs: null })
		} catch {
			return code
		}
	}
	try {
		return await finishWatcher(ctx, { code, reason, message, lastWs: null })
	} catch (finishError) {
		await notifyBestEffort(ctx, code, reason, message)
		ctx.log(`event-watch: exit ${String(code)} (${reason}) could not record state: ${messageOf(finishError)}`)
		return code
	}
}
export async function runWatcher(options, deps = {}) {
	const { ctx, pid, isAlive } = buildWatcherContext(options, deps)
	const dry = ctx.options.dryRun === true
	const locked = dry ? [] : claimSessionLocks(ctx, isAlive)
	try {
		if (!dry) await initializeWatchedStates(ctx, locked, ctx.now)
		return await watchLoop(ctx, { pid, locked })
	} catch (error) {
		return await handleUncaughtWatcherError(ctx, error)
	} finally {
		if (!dry) releaseOwnedLocks(ctx.options.stateDir, locked, pid)
	}
}
function claimSessionLocks(ctx, isAlive) {
	const acquired = []
	try {
		for (const sessionId of ctx.options.sessionIds) {
			const result = acquireSessionLock(ctx.options.stateDir, sessionId, {
				pid: ctx.pid,
				now: ctx.now(),
				isAlive,
				pollMs: ctx.options.pollMs,
				lockStaleMs: ctx.options.lockStaleMs,
			})
			if (!result.acquired) {
				throw new OrchestrationError(
					`already watching ${sessionId} (watcher pid ${String(result.holderPid ?? 'unknown')})`,
					WATCH_EXIT.locked,
				)
			}
			acquired.push(sessionId)
		}
		return acquired
	} catch (error) {
		releaseOwnedLocks(ctx.options.stateDir, acquired, ctx.pid)
		throw error
	}
}
async function initializeWatchedStates(ctx, sessionIds, now) {
	const meta = watcherMeta(null, {
		pid: ctx.pid,
		startedAt: ctx.startedAt,
		startedAtMs: ctx.startedAtMs,
		now: now(),
		pollMs: ctx.pollIntervalMs ?? ctx.options.pollMs,
		ws: null,
		lastPollOk: null,
	})
	for (const sessionId of sessionIds) {
		const corrupt = await initializeSessionState(
			ctx.options.stateDir,
			sessionId,
			ctx.options.dispatcherId,
			meta,
			now(),
		)
		if (corrupt) ctx.pendingRecovery.add(sessionId)
	}
}
async function finishCycleFailure(ctx, cycle, options, deadline, failures) {
	if (options.once === true || failures >= options.maxFailures) {
		return finishWatcher(ctx, { code: WATCH_EXIT.failed, reason: options.once === true ? 'poll-failed' : 'failed', message: clipMessage(messageOf(cycle.error)), lastWs: cycle.ws })
	}
	if (ctx.now() >= deadline) return finishWatcher(ctx, { code: WATCH_EXIT.timeout, reason: 'timeout', message: 'watch timeout', lastWs: cycle.ws })
	await ctx.sleep(Math.min(options.retryMs, Math.max(0, deadline - ctx.now())))
	return null
}
function stopAfterCycle(options, cycle) {
	if (options.once === true) return WATCH_EXIT.ok
	return cycle.alerts.length > 0 && options.dryRun === true ? WATCH_EXIT.ok : null
}
function shouldAbandonCycle(options, locked, pid, ctx) {
	return options.dryRun !== true && !ownsAllLocks(options.stateDir, locked, pid)
}
function cycleAlerts(ctx, cycle, options, delay) {
	if (cycle.alerts.length === 0) return delay
	ctx.log(cycle.text ?? formatAlertMessage(cycle.alerts, new Date(ctx.now())))
	return cycle.prompted ? Math.min(options.pollMs, options.maxPollMs) : delay
}
async function finishIfLate(ctx, options, deadline, ws) {
	if (ctx.now() < deadline) return null
	return finishWatcher(ctx, {
		code: WATCH_EXIT.timeout, reason: 'timeout',
		message: `watch timeout after ${String(Math.round(options.timeoutMs / 60_000))} minutes`, lastWs: ws,
	})
}
async function watchLoop(ctx, { pid, locked }) {
	const options = ctx.options
	const deadline = ctx.startedAtMs + options.timeoutMs
	let delay = Math.min(options.pollMs, options.maxPollMs)
	let consecutiveFailures = 0
	for (;;) {
		if (shouldAbandonCycle(options, locked, pid, ctx)) return WATCH_EXIT.ok
		ctx.pollIntervalMs = delay
		const cycle = await runPollCycle(ctx)
		if (shouldAbandonCycle(options, locked, pid, ctx) || cycle.abandoned === true) return WATCH_EXIT.ok
		if (cycle.error !== null) {
			consecutiveFailures += 1
			const code = await finishCycleFailure(ctx, cycle, options, deadline, consecutiveFailures)
			if (code !== null) return code
			continue
		}
		consecutiveFailures = 0
		delay = cycleAlerts(ctx, cycle, options, delay)
		const stop = stopAfterCycle(options, cycle)
		if (stop !== null) return stop
		const late = await finishIfLate(ctx, options, deadline, cycle.ws)
		if (late !== null) return late
		await ctx.sleep(Math.min(delay, Math.max(0, deadline - ctx.now())))
		delay = nextPollDelay(delay, options.maxPollMs)
	}
}
function emptyStatusEntry(sessionId) {
	return {
		sessionId, stateError: null, watcherPid: null, watcherAlive: false, heartbeatAt: null, heartbeatAgeMs: null,
		heartbeatStale: false, lastTurnEnd: null, lastTurnEndSeq: 0, ackedSeq: 0, contextLevel: null, lastAlert: null,
		pendingApprovals: [], lastError: null, exit: null, unhandled: [],
	}
}
function safeSessionIdOf(state, fallbackId) {
	return typeof state.sessionId === 'string' && SESSION_ID_PATTERN.test(state.sessionId) && !state.sessionId.includes('..')
		? state.sessionId : fallbackId
}
function heartbeatStatus(state, now) {
	const ms = asNumber(state.watcher?.heartbeatAtMs, null)
	return {
		heartbeatAt: ms !== null ? iso(ms) : (typeof state.watcher?.heartbeatAt === 'string' ? state.watcher.heartbeatAt : null),
		heartbeatAgeMs: ms === null ? null : Math.max(0, now - ms),
		pollMs: asNumber(state.watcher?.pollMs, POLL_MIN_MS),
	}
}
function turnEndUnhandled(sessionId, state) {
	const seq = asNumber(state.lastTurnEndSeq, 0)
	const acked = asNumber(state.ackedSeq, 0)
	return seq > acked ? { kind: 'turn-end', seq, key: alertKey(sessionId, 'turn-end', seq) } : null
}
function exitUnhandled(sessionId, state, lastSeq) {
	const exit = state.exit !== null && typeof state.exit === 'object' ? state.exit : null
	if (exit === null || exit.acknowledged === true || exit.code === 0) return null
	const seq = asNumber(exit.lastSeq, lastSeq)
	return { kind: 'watch-exit', code: exit.code, reason: exit.reason ?? null, seq, key: alertKey(sessionId, 'watch-exit', seq), at: exit.at ?? null }
}
function corruptionUnhandled(sessionId, state, lastSeq) {
	const recovery = state.corruptRecovery !== null && typeof state.corruptRecovery === 'object' ? state.corruptRecovery : null
	if (recovery === null) return null
	return { kind: 'state-corrupt', detail: recovery.backup ?? null, seq: lastSeq, key: alertKey(sessionId, 'state-corrupt', lastSeq), at: recovery.at ?? null }
}
function hasAlertKey(unhandled, key) {
	return unhandled.some((item) => item.key === key)
}
function lastAlertUnhandled(sessionId, state, unhandled) {
	const alert = isObject(state.lastAlert) ? state.lastAlert : null
	if (alert === null) return null
	if (alert.acknowledged === true) return null
	if (alert.key === undefined) return null
	if (hasAlertKey(unhandled, alert.key)) return null
	return { kind: orElse(alert.kind, 'alert'), seq: orElse(alert.seq, 0), key: alert.key, observedAt: orElse(alert.observedAt, null), at: orElse(alert.at, null) }
}
function watcherPidOf(stateDir, sessionId, state) {
	const safe = SESSION_ID_PATTERN.test(sessionId) && !sessionId.includes('..')
	const lock = safe ? readLockFile(sessionLockPath(stateDir, sessionId)) : null
	if (lock !== null) return lock.pid
	return Number.isInteger(state.watcher?.pid) ? state.watcher.pid : null
}
function statusUnhandled(sessionId, state, lastSeq) {
	const unhandled = [turnEndUnhandled(sessionId, state), exitUnhandled(sessionId, state, lastSeq), corruptionUnhandled(sessionId, state, lastSeq)]
		.filter((item) => item !== null)
	const alertItem = lastAlertUnhandled(sessionId, state, unhandled)
	if (alertItem !== null) unhandled.push(alertItem)
	return unhandled
}
export function statusEntry(stateDir, fileName, { now, isAlive }) {
	const read = readStateFile(join(stateDir, fileName))
	const fallbackId = fileName.endsWith('.json') ? fileName.slice(0, -'.json'.length) : fileName
	if (read.error !== null) {
		return { ...emptyStatusEntry(fallbackId), stateError: read.error, unhandled: [{ kind: 'state-error', detail: read.error, key: alertKey(fallbackId, 'state-error', 0) }] }
	}
	if (read.state === null) return null
	const state = read.state
	const sessionId = safeSessionIdOf(state, fallbackId)
	const watcherPid = watcherPidOf(stateDir, sessionId, state)
	const hb = heartbeatStatus(state, now)
	return {
		...emptyStatusEntry(sessionId), watcherPid, watcherAlive: watcherPid !== null && isAlive(watcherPid),
		heartbeatAt: hb.heartbeatAt, heartbeatAgeMs: hb.heartbeatAgeMs, heartbeatStale: hb.heartbeatAgeMs !== null && hb.heartbeatAgeMs > hb.pollMs * 3,
		lastTurnEnd: orElse(state.lastTurnEnd, null), lastTurnEndSeq: asNumber(state.lastTurnEndSeq, 0), ackedSeq: asNumber(state.ackedSeq, 0),
		contextLevel: orElse(state.contextLevel, null), lastAlert: isObject(state.lastAlert) ? state.lastAlert : null,
		lastError: isObject(state.lastError)
			? { message: clipMessage(String(orElse(state.lastError.message, ''))), at: orElse(state.lastError.at, null) } : null,
		exit: orElse(state.exit, null), unhandled: statusUnhandled(sessionId, state, asNumber(state.lastSeq, 0)),
		pendingApprovals: Array.isArray(state.pendingApprovals) ? state.pendingApprovals.slice(0, MAX_PENDING_APPROVALS) : [],
	}
}
export function listWatchStatus(stateDir, options = {}) {
	const { now = Date.now(), isAlive = isProcessAlive, maxSessions = MAX_STATUS_SESSIONS } = options
	let names = []
	try {
		names = readdirSync(stateDir, { withFileTypes: true })
			.filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.includes('.tmp-'))
			.map((entry) => entry.name)
			.sort()
	} catch (error) {
		if (error?.code !== 'ENOENT') throw error
	}
	const sessions = names.slice(0, maxSessions)
		.map((name) => statusEntry(stateDir, name, { now, isAlive }))
		.filter((entry) => entry !== null)
	return {
		generatedAt: iso(now), stateDir, total: names.length, truncated: names.length > maxSessions,
		unhandledCount: sessions.reduce((count, session) => count + session.unhandled.length, 0), sessions,
	}
}
export async function ackSession(stateDir, sessionId, options = {}) {
	const now = options.now ?? Date.now
	return updateSessionState(stateDir, sessionId, (raw, context) => {
		if (context.error !== null) throw new OrchestrationError(`watch state unreadable for ${sessionId}: ${context.error}`, WATCH_EXIT.failed)
		if (raw === null) throw new OrchestrationError(`no watch state for ${sessionId}`, WATCH_EXIT.failed)
		const previousAckedSeq = asNumber(raw.ackedSeq, 0)
		const lastTurnEndSeq = asNumber(raw.lastTurnEndSeq, 0)
		const acknowledgedExit = raw.exit !== null && typeof raw.exit === 'object' && raw.exit.acknowledged !== true
		raw.ackedSeq = Math.max(previousAckedSeq, lastTurnEndSeq)
		if (raw.exit !== null && typeof raw.exit === 'object') raw.exit.acknowledged = true
		if (raw.lastAlert !== null && typeof raw.lastAlert === 'object') raw.lastAlert.acknowledged = true
		raw.corruptRecovery = null
		raw.acknowledgedAt = iso(now())
		return { value: { sessionId, previousAckedSeq, ackedSeq: raw.ackedSeq, lastTurnEndSeq, acknowledgedExit, acknowledgedAt: raw.acknowledgedAt } }
	}, { now, sleep: options.sleep, recoverCorrupt: false })
}
const USAGE = 'usage: event-watch.mjs --session <id>... --dispatcher <id> [options] | --wait-idle <id> [--after-seq <n>] [options] | --status | --ack <sessionId> | --help'
export const HELP = `${USAGE}
Alerts via sc.prompt: keys <session>:<kind>:<seq>, observedAt; turn/end > ackedSeq,
approval, 20 min silent, context ${String(CONTEXT_WARN / 1000)}k/${String(CONTEXT_STOP / 1000)}k, timeout, non-zero exit.
  --status bounded JSON (lastTurnEnd, ackedSeq, heartbeat age, pid alive, unhandled).
  --ack <id> advance ackedSeq; clear pending exit/recovery.
  --wait-idle <id> [--after-seq <n>] exit 0 after a turn/end newer than n (or the
    starting baseline), the session is not running, and no queued items remain;
    exit 3 when the session is missing, 4 on timeout.
  --once [--dry-run] one poll; dry-run writes/notifies nothing.
Exit 0 ok, 2 usage, 3 failure, 4 timeout, 5 already watched; start via watch.sh.`

/** Whether a thrown failure means the target session itself does not exist. */
function isSessionNotFoundError(error, sessionId) {
	if (error !== null && typeof error === 'object' && error.code === 'session/not-found') return true
	return isTargetSessionNotFoundMessage(messageOf(error), sessionId)
}
function lastTurnEndSeqForBaseline(snapshot) {
	const seq = snapshot?.lastTurnEnd?.seq
	return typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : 0
}
function validateWaitSnapshot(snapshot) {
	if (snapshot === null || typeof snapshot !== 'object') throw new OrchestrationError('wait-idle snapshot is missing', WATCH_EXIT.failed)
	if (!Array.isArray(snapshot.queued)) throw new OrchestrationError('wait-idle snapshot is missing queued items', WATCH_EXIT.failed)
	return snapshot
}
function validateWaitThreshold(threshold) {
	if (!Number.isSafeInteger(threshold) || threshold < 0) throw new OrchestrationError('wait-idle after-seq must be a non-negative integer', WATCH_EXIT.failed)
	return threshold
}
function waitTurnSeq(value, label) {
	if (value === null || value === undefined) return null
	const seq = value?.seq
	if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
		throw new OrchestrationError(`wait-idle snapshot ${label} seq is missing`, WATCH_EXIT.failed)
	}
	return seq
}
export function evaluateWaitIdleSnapshot(snapshot, threshold) {
	const checked = validateWaitSnapshot(snapshot)
	const minSeq = validateWaitThreshold(threshold)
	const turnEndSeq = waitTurnSeq(checked.lastTurnEnd, 'turn/end')
	const turnStartSeq = waitTurnSeq(checked.lastTurnStart, 'turn/start')
	const turnActive = turnStartSeq !== null && (turnEndSeq === null || turnStartSeq > turnEndSeq)
	const idle = !turnActive && checked.running !== true && turnEndSeq !== null && turnEndSeq > minSeq && checked.queued.length === 0
	return { idle, turnEndSeq, queued: checked.queued.length }
}
function waitIdleFailureMessage(error) {
	return clipMessage(messageOf(error))
}
function logWaitIdleOutcome(log, sessionId, status, code, extra = {}) {
	log(JSON.stringify({ status, sessionId, ...extra }))
	return code
}
function findWaitSnapshot(inspect, ws, sessionId) {
	return inspect(ws, [sessionId]).then((snapshots) => {
		if (!Array.isArray(snapshots)) return undefined
		return snapshots.find((item) => item?.sessionId === sessionId)
	})
}
async function pollWaitIdle(discover, inspect, sessionId) {
	try {
		const ws = await discover()
		return { snapshot: await findWaitSnapshot(inspect, ws, sessionId), error: null }
	} catch (error) {
		return { snapshot: null, error }
	}
}
function settleWaitIdleFailure({ sessionId, error, failures, options, now, deadline, log }) {
	if (isSessionNotFoundError(error, sessionId)) {
		logWaitIdleOutcome(log, sessionId, 'not-found', WATCH_EXIT.failed, { message: waitIdleFailureMessage(error) })
		return { retry: false, code: WATCH_EXIT.failed }
	}
	if (failures >= options.maxFailures) {
		logWaitIdleOutcome(log, sessionId, 'failed', WATCH_EXIT.failed, { message: waitIdleFailureMessage(error) })
		return { retry: false, code: WATCH_EXIT.failed }
	}
	if (now() >= deadline) return { retry: false, code: logWaitIdleOutcome(log, sessionId, 'timeout', WATCH_EXIT.timeout) }
	return { retry: true, code: null }
}
function judgeWaitIdleSnapshot(snapshot, threshold) {
	if (snapshot === undefined || snapshot === null || snapshot.exists === false) return { kind: 'missing' }
	const minSeq = threshold === null ? lastTurnEndSeqForBaseline(snapshot) : threshold
	try {
		const decision = evaluateWaitIdleSnapshot(snapshot, minSeq)
		return { kind: decision.idle ? 'idle' : 'wait', threshold: minSeq, decision }
	} catch (error) {
		return { kind: 'invalid', threshold: minSeq, message: waitIdleFailureMessage(error) }
	}
}
function waitIdleContext(options, deps) {
	const now = deps.now ?? Date.now
	const normalized = { wsUrl: options.wsUrl, guiPort: options.guiPort, repoRoot: options.repoRoot }
	return {
		now,
		wait: deps.sleep ?? sleep,
		log: deps.log ?? defaultLog,
		sessionId: assertSessionId(options.sessionId),
		discover: deps.discover ?? (() => discoverWithFallback(normalized, deps.discovery)),
		inspect: deps.inspect ?? ((ws, ids) => inspectSessions(ws, ids, { allowMissing: true, includeQueue: true })),
		deadline: now() + options.timeoutMs,
		options,
	}
}
function createWaitIdleState(options) {
	return { threshold: options.afterSeq ?? null, failures: 0, delay: Math.min(options.pollMs, options.maxPollMs) }
}
async function handleWaitIdleFailure(poll, state, context) {
	state.failures += 1
	const outcome = settleWaitIdleFailure({
		sessionId: context.sessionId,
		error: poll.error,
		failures: state.failures,
		options: context.options,
		now: context.now,
		deadline: context.deadline,
		log: context.log,
	})
	if (!outcome.retry) return { code: outcome.code }
	await context.wait(Math.min(context.options.retryMs, Math.max(0, context.deadline - context.now())))
	return { code: null }
}
export async function runWaitIdle(options, deps = {}) {
	const context = waitIdleContext(options, deps)
	const state = createWaitIdleState(options)
	for (;;) {
		const poll = await pollWaitIdle(context.discover, context.inspect, context.sessionId)
		if (poll.error !== null) {
			const handled = await handleWaitIdleFailure(poll, state, context)
			if (handled.code !== null) return handled.code
			continue
		}
		state.failures = 0
		const judged = judgeWaitIdleSnapshot(poll.snapshot, state.threshold)
		if (judged.kind === 'missing') return logWaitIdleOutcome(context.log, context.sessionId, 'not-found', WATCH_EXIT.failed)
		if (judged.kind === 'invalid') {
			return logWaitIdleOutcome(context.log, context.sessionId, 'failed', WATCH_EXIT.failed, { message: judged.message })
		}
		state.threshold = judged.threshold
		if (judged.kind === 'idle') {
			return logWaitIdleOutcome(context.log, context.sessionId, 'idle', WATCH_EXIT.ok, {
				turnEndSeq: judged.decision.turnEndSeq,
				queued: judged.decision.queued,
			})
		}
		if (context.now() >= context.deadline) return logWaitIdleOutcome(context.log, context.sessionId, 'timeout', WATCH_EXIT.timeout)
		await context.wait(Math.min(state.delay, Math.max(0, context.deadline - context.now())))
		state.delay = nextPollDelay(state.delay, options.maxPollMs)
	}
}

function positiveInteger(raw, fallback) {
	if (raw === undefined) return fallback
	const value = Number(raw)
	if (!Number.isSafeInteger(value) || value <= 0) throw new OrchestrationError(`invalid positive integer: ${raw}`, WATCH_EXIT.usage)
	return value
}
function nonNegativeInteger(raw, name) {
	const text = typeof raw === 'string' ? raw.trim() : String(raw)
	if (!/^\d+$/u.test(text)) throw new OrchestrationError(`invalid ${name}: ${String(raw)}`, WATCH_EXIT.usage)
	const value = Number(text)
	if (!Number.isSafeInteger(value) || value < 0) throw new OrchestrationError(`invalid ${name}: ${String(raw)}`, WATCH_EXIT.usage)
	return value
}
function parseCliValues(argv) {
	try {
		return parseArgs({
			args: argv,
			options: {
				...Object.fromEntries(['ws', 'dispatcher', 'port', 'state-dir', 'poll-ms', 'max-poll-ms', 'stall-minutes',
					'timeout-minutes', 'projcache-dir', 'ack', 'wait-idle', 'after-seq'].map((name) => [name, { type: 'string' }])),
				session: { type: 'string', multiple: true },
				once: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false },
				status: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
			},
			allowPositionals: false,
		}).values
	} catch (error) {
		throw new OrchestrationError(`${USAGE} (${messageOf(error)})`, WATCH_EXIT.usage)
	}
}
function watchOptionsFromValues(values, stateDir) {
	const sessions = values.session ?? []
	if (sessions.length === 0 || values.dispatcher === undefined) throw new OrchestrationError(USAGE, WATCH_EXIT.usage)
	for (const sessionId of sessions) assertSessionId(sessionId)
	return {
		mode: 'watch', wsUrl: values.ws, sessionIds: sessions, dispatcherId: values.dispatcher, stateDir,
		guiPort: positiveInteger(values.port, DEFAULT_GUI_PORT), repoRoot: process.cwd(),
		pollMs: positiveInteger(values['poll-ms'], POLL_MIN_MS), maxPollMs: positiveInteger(values['max-poll-ms'], POLL_MAX_MS),
		stallMs: positiveInteger(values['stall-minutes'], 20) * 60_000,
		timeoutMs: positiveInteger(values['timeout-minutes'], DEFAULT_TIMEOUT_MINUTES) * 60_000,
		maxFailures: DEFAULT_MAX_FAILURES, retryMs: DEFAULT_RETRY_MS,
		projcacheDir: values['projcache-dir'], once: values.once === true, dryRun: values['dry-run'] === true,
	}
}
function hasWatchFlags(values) {
	return values.session !== undefined || values.dispatcher !== undefined || values.ack !== undefined || values.status === true
}
function waitIdleModeOptions(values) {
	if (hasWatchFlags(values)) throw new OrchestrationError('--wait-idle cannot be combined with watch, --status, or --ack', WATCH_EXIT.usage)
	const afterSeq = values['after-seq'] === undefined ? null : nonNegativeInteger(values['after-seq'], '--after-seq')
	return {
		mode: 'wait-idle',
		sessionId: assertSessionId(values['wait-idle']),
		wsUrl: values.ws,
		guiPort: positiveInteger(values.port, DEFAULT_GUI_PORT),
		repoRoot: process.cwd(),
		pollMs: positiveInteger(values['poll-ms'], POLL_MIN_MS),
		maxPollMs: positiveInteger(values['max-poll-ms'], POLL_MAX_MS),
		timeoutMs: positiveInteger(values['timeout-minutes'], DEFAULT_WAIT_IDLE_TIMEOUT_MINUTES) * 60_000,
		maxFailures: DEFAULT_MAX_FAILURES,
		retryMs: DEFAULT_RETRY_MS,
		afterSeq,
	}
}
function parseControlOptions(values, stateDir) {
	if (values.ack !== undefined && values.status === true) throw new OrchestrationError('--status and --ack cannot be combined', WATCH_EXIT.usage)
	if (values.ack !== undefined) return { mode: 'ack', sessionId: assertSessionId(values.ack), stateDir }
	if (values.status === true) return { mode: 'status', stateDir }
	return watchOptionsFromValues(values, stateDir)
}
export function parseOptions(argv) {
	const values = parseCliValues(argv)
	if (values.help === true) return { mode: 'help' }
	if (values['wait-idle'] !== undefined) return waitIdleModeOptions(values)
	if (values['after-seq'] !== undefined) throw new OrchestrationError('--after-seq is only valid with --wait-idle', WATCH_EXIT.usage)
	const stateDir = values['state-dir'] !== undefined ? resolve(String(values['state-dir'])) : stateDirFor()
	return parseControlOptions(values, stateDir)
}
async function main() {
	const options = parseOptions(process.argv.slice(2))
	if (options.mode === 'help') console.log(HELP)
	else if (options.mode === 'status') console.log(JSON.stringify(listWatchStatus(options.stateDir), null, 2))
	else if (options.mode === 'ack') console.log(JSON.stringify(await ackSession(options.stateDir, options.sessionId), null, 2))
	else if (options.mode === 'wait-idle') return runWaitIdle(options)
	else return runWatcher(options)
	return WATCH_EXIT.ok
}
const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
	main().then(
		(code) => {
			process.exitCode = code
		},
		(error) => {
			console.error(`event-watch: ${messageOf(error)}`)
			process.exitCode = error instanceof OrchestrationError ? error.exitCode : WATCH_EXIT.failed
		},
	)
}
