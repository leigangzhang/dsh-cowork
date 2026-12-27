/**
 * Process-tree registration for one gate run.
 *
 * Every gate owns a detached process group and may leave descendants outside
 * that group. The registry remembers each gate's known descendants with their
 * process-group id and start time, refreshes them through an injectable
 * enumeration (at most once per poll interval from the timer, plus one refresh
 * before termination), and only signals a descendant whose identity still
 * matches the fresh enumeration.
 */

import { execFile, spawnSync } from 'node:child_process'

/** Interval between asynchronous process-tree samples. */
export const PROCESS_TREE_POLL_MS = 5_000
/** Upper bound for the synchronous enumeration used by forced exit paths. */
export const FORCE_EXIT_ENUMERATION_TIMEOUT_MS = 500
const PS_ARGS = ['-axo', 'pid=,ppid=,pgid=,stat=,lstart=']
const PS_TIMEOUT_MS = 2_000
const PS_MAX_BUFFER = 4 * 1024 * 1024

/**
 * Parse `ps -axo pid=,ppid=,pgid=,stat=,lstart=` output.
 *
 * @param {string} text Raw stdout.
 * @returns {Array<{pid: number, ppid: number, pgid: number, stat: string, startTime: string}>} Processes.
 */
export function parseProcessTable(text) {
  const rows = []
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    const pgid = Number(match[3])
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(pgid)) continue
    rows.push({ pid, ppid, pgid, stat: match[4], startTime: match[5].replace(/\s+/gu, ' ') })
  }
  return rows
}

function psFailure(result) {
  if (result.error !== undefined && result.error !== null) throw result.error
  if (result.status !== 0) throw new Error(result.stderr?.trim() || `ps exited with ${String(result.status)}`)
}

/** Enumerate every process through ps without blocking the event loop. */
function enumerateWithPs() {
  return new Promise((resolve, reject) => {
    execFile('ps', PS_ARGS, { encoding: 'utf8', timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_BUFFER }, (error, stdout) => {
      if (error !== null) reject(error)
      else resolve(parseProcessTable(stdout))
    })
  })
}

/** Enumerate every process through ps with a bounded synchronous call. */
function enumerateWithPsSync() {
  const result = spawnSync('ps', PS_ARGS, {
    encoding: 'utf8',
    timeout: FORCE_EXIT_ENUMERATION_TIMEOUT_MS,
    maxBuffer: PS_MAX_BUFFER,
  })
  psFailure(result)
  return parseProcessTable(result.stdout)
}

const isSafePid = (pid) => Number.isSafeInteger(pid) && pid > 1
const isZombie = (row) => typeof row.stat === 'string' && row.stat.startsWith('Z')

/** Whether one pid still exists; EPERM means it exists but is not ours to probe. */
function pidExists(pid) {
  if (!isSafePid(pid)) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {{code?: string}} */ (error).code === 'EPERM'
  }
}

function defaultKill(pid, signal) {
  process.kill(pid, signal)
}

function resolveTreeOptions(options) {
  const defaults = {
    enumerate: enumerateWithPs,
    enumerateSync: enumerateWithPsSync,
    pollMs: PROCESS_TREE_POLL_MS,
    log: () => {},
    killProcess: defaultKill,
    onSample: () => {},
    onDetachedDescendant: () => {},
  }
  const config = { ...defaults, ...options }
  if (!Number.isSafeInteger(config.pollMs) || config.pollMs <= 0) {
    throw new Error(`processTreePollMs must be a positive integer, got ${String(config.pollMs)}`)
  }
  return config
}

/**
 * Create one run's process-tree registry.
 *
 * @param {object} [options] Registry options.
 * @param {() => Promise<object[]>|object[]} [options.enumerate] Asynchronous enumerator.
 * @param {() => object[]} [options.enumerateSync] Synchronous enumerator.
 * @param {number} [options.pollMs] Timer interval.
 * @param {(line: string) => void} [options.log] Warning sink.
 * @param {(target: number, signal: string) => void} [options.killProcess] Signal primitive.
 * @param {(rows: object[]) => void} [options.onSample] Observer called after each successful sample.
 * @param {(target: {kind: 'group'|'pid', id: number}) => void} [options.onDetachedDescendant] Observer called for owned descendants outside the gate group.
 * @returns {object} Registry.
 */
export function createProcessTree(options = {}) {
  const { enumerate, enumerateSync, pollMs, log, killProcess, onSample, onDetachedDescendant } = resolveTreeOptions(options)
  const gates = new Map()
  let lastRows = new Map()
  let runnerPgid = null
  let parentPgid = null
  let refreshing = null
  let timer = null
  let pollWarningLogged = false

  const warn = (line) => {
    try { log(line) } catch { /* Logging must not break process cleanup. */ }
  }

  function registerGate(gateId, leaderPid) {
    gates.set(gateId, {
      leaderPid,
      groupRegistered: true,
      descendants: new Map(),
      leaderExited: false,
      groupContinuous: false,
      groupMembers: new Map(),
      reportedDescendants: new Map(),
      lastEnumerationFailed: false,
      warnedOwnership: false,
    })
  }

  function removeGate(gateId) {
    gates.delete(gateId)
  }

  function markGroupGone(gateId) {
    const gate = gates.get(gateId)
    if (gate === undefined) return
    gate.groupRegistered = false
    gate.groupContinuous = false
    if (gate.descendants.size === 0) gates.delete(gateId)
  }

  function warnOwnership(gateId, gate, reason) {
    if (gate.warnedOwnership) return
    gate.warnedOwnership = true
    warn(`WARN ${gateId}: not signalling process group ${String(gate.leaderPid)}: ${reason}`)
  }

  function noteGroupMembers(gate, liveRows) {
    for (const row of liveRows) {
      if (row.pid === gate.leaderPid) continue
      gate.groupMembers.set(row.pid, row.startTime)
    }
  }

  function groupReuseReason(gate, index) {
    const leaderRow = index.byPid.get(gate.leaderPid)
    if (leaderRow !== undefined && !isZombie(leaderRow)) {
      return `pid ${String(gate.leaderPid)} is active after the leader exited`
    }
    for (const [pid, startTime] of gate.groupMembers) {
      const current = index.byPid.get(pid)
      if (current !== undefined && current.pgid === gate.leaderPid && current.startTime !== startTime) {
        return `registered member pid ${String(pid)} changed its start time`
      }
    }
    return null
  }

  /**
   * Decide whether the group still belongs to this gate. A live leader owns
   * its group. After the leader exits, a reused PGID must never receive a
   * group signal: the fresh enumeration must either match a registered member
   * identity or come from a continuous non-empty probe chain, which proves the
   * group never emptied and therefore its PGID was not reused.
   */
  function updateGroupOwnership(gateId, gate, index) {
    if (!gate.groupRegistered) return false
    const liveRows = [...index.byPid.values()].filter((row) =>
      row.pgid === gate.leaderPid && row.pid !== gate.leaderPid && !isZombie(row))
    if (!gate.leaderExited) {
      noteGroupMembers(gate, liveRows)
      return true
    }
    const reuse = groupReuseReason(gate, index)
    if (reuse !== null) {
      warnOwnership(gateId, gate, reuse)
      gate.groupRegistered = false
      gate.groupContinuous = false
      return false
    }
    if (liveRows.length === 0) {
      gate.groupRegistered = false
      gate.groupContinuous = false
      return false
    }
    const matched = liveRows.some((row) => gate.groupMembers.get(row.pid) === row.startTime)
    if (matched) {
      gate.groupContinuous = false
      noteGroupMembers(gate, liveRows)
      return true
    }
    // The first sample after leader exit may establish member identity from
    // the continuous non-empty group probe. Later samples must match a
    // registered pid and start time, so a reused PGID cannot inherit ownership.
    if (gate.groupContinuous) {
      gate.groupContinuous = false
      noteGroupMembers(gate, liveRows)
      return true
    }
    warnOwnership(gateId, gate, 'fresh enumeration has no registered member identity')
    gate.groupRegistered = false
    gate.groupContinuous = false
    return false
  }

  function hasRegisteredWork() {
    return gates.size > 0
  }

  function clearRegistered() {
    gates.clear()
    lastRows = new Map()
  }

  function descendantsFor(gateId) {
    return [...(gates.get(gateId)?.descendants.values() ?? [])]
  }

  function liveDescendantRows(gateId) {
    const live = []
    for (const row of descendantsFor(gateId)) {
      if (gateRowAlive(row)) live.push(row)
    }
    return live
  }

  function gateRowAlive(row) {
    return !isZombie(row) && pidExists(row.pid)
  }

  function pruneDead(gateId) {
    const gate = gates.get(gateId)
    if (gate === undefined) return 0
    for (const row of [...gate.descendants.values()]) {
      if (!gateRowAlive(row)) gate.descendants.delete(row.pid)
    }
    if (!gate.groupRegistered && gate.descendants.size === 0) gates.delete(gateId)
    return gate.descendants.size
  }

  function ownedRows(rows) {
    const byPid = new Map(rows.map((row) => [row.pid, row]))
    const children = new Map()
    for (const row of rows) {
      if (!children.has(row.ppid)) children.set(row.ppid, [])
      children.get(row.ppid).push(row)
    }
    return { byPid, children }
  }

  function adoptedRow(gate, index, pid, owner) {
    if (pid === gate.leaderPid || owner.has(pid)) return null
    const current = index.byPid.get(pid)
    if (current === undefined) return null
    const cached = gate.descendants.get(pid)
    if (cached !== undefined && cached.startTime !== current.startTime) return null
    return current
  }

  function collectFromRoots(gate, index, owner, owned) {
    const roots = gate.groupRegistered
      ? [...index.byPid.values()].filter((row) => row.pgid === gate.leaderPid).map((row) => row.pid)
      : []
    const queue = [...roots]
    const seen = new Set(queue)
    while (queue.length > 0) {
      const pid = queue.shift()
      for (const child of index.children.get(pid) ?? []) {
        if (seen.has(child.pid)) continue
        seen.add(child.pid)
        queue.push(child.pid)
      }
      const current = adoptedRow(gate, index, pid, owner)
      if (current === null) continue
      owner.set(pid, gate)
      owned.set(pid, current)
    }
  }

  function collectCached(gate, index, owner, owned) {
    for (const cached of gate.descendants.values()) {
      if (owner.has(cached.pid)) continue
      const current = index.byPid.get(cached.pid)
      if (current === undefined || current.startTime !== cached.startTime) continue
      owner.set(cached.pid, gate)
      owned.set(cached.pid, current)
    }
  }

  function targetForDescendant(row) {
    return row.pgid === row.pid && row.pgid !== runnerPgid && row.pgid !== parentPgid
      ? { kind: 'group', id: row.pgid }
      : { kind: 'pid', id: row.pid }
  }

  function currentDetachedRow(gate, row) {
    if (isZombie(row) || row.pgid === gate.leaderPid) return null
    if (row.pid === process.pid || row.pid === process.ppid) return null
    const current = lastRows.get(row.pid)
    if (current === undefined || current.startTime !== row.startTime || isZombie(current)) return null
    return current
  }

  function detachedTargets() {
    const targets = new Map()
    for (const gate of gates.values()) {
      for (const row of gate.descendants.values()) {
        const current = currentDetachedRow(gate, row)
        if (current === null) continue
        const target = targetForDescendant(current)
        targets.set(`${target.kind}:${String(target.id)}`, target)
      }
    }
    return [...targets.values()]
  }

  function reportDetachedDescendants(gate, owned) {
    for (const row of owned.values()) {
      const current = currentDetachedRow(gate, row)
      if (current === null) continue
      const target = targetForDescendant(current)
      const key = `${target.kind}:${String(target.id)}`
      if (gate.reportedDescendants.get(key) === current.startTime) continue
      gate.reportedDescendants.set(key, current.startTime)
      try {
        onDetachedDescendant(target)
      } catch {
        // An observer must not break process cleanup.
      }
    }
  }

  function collectGate(gateId, gate, index, owner) {
    gate.lastEnumerationFailed = false
    updateGroupOwnership(gateId, gate, index)
    const owned = new Map()
    collectFromRoots(gate, index, owner, owned)
    collectCached(gate, index, owner, owned)
    return { gateId, gate, owned }
  }

  function merge(rows) {
    const index = ownedRows(rows)
    lastRows = index.byPid
    runnerPgid = index.byPid.get(process.pid)?.pgid ?? null
    parentPgid = index.byPid.get(process.ppid)?.pgid ?? null
    const owner = new Map()
    const collected = [...gates].map(([gateId, gate]) => collectGate(gateId, gate, index, owner))
    for (const { gateId, gate, owned } of collected) {
      if (!gates.has(gateId)) continue
      gate.descendants = owned
      reportDetachedDescendants(gate, owned)
      if (!gate.groupRegistered && owned.size === 0) gates.delete(gateId)
    }
  }

  function noteEnumerationFailure() {
    for (const gate of gates.values()) {
      if (!gate.leaderExited) continue
      gate.groupContinuous = false
      gate.lastEnumerationFailed = true
    }
  }

  function refresh() {
    const previous = refreshing
    const task = (async () => {
      if (previous !== null) {
        try { await previous } catch { /* A failed older sample does not block a fresh one. */ }
      }
      try {
        const rows = await enumerate()
        if (!Array.isArray(rows)) throw new Error('enumerator did not return an array')
        merge(rows)
        try { onSample(rows) } catch { /* An observer must not break process cleanup. */ }
        return rows
      } catch (error) {
        noteEnumerationFailure()
        throw error
      }
    })()
    refreshing = task
    const clear = () => { if (refreshing === task) refreshing = null }
    void task.then(clear, clear)
    return task
  }

  function signalTargetFor(row) {
    if (row.pgid === row.pid && runnerPgid !== null && row.pgid !== runnerPgid && row.pgid !== parentPgid) return -row.pid
    return row.pid
  }

  function safeSignal(kill, target, signal, gateId) {
    try {
      kill(target, signal)
      return true
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'ESRCH') return false
      warn(`WARN ${gateId}: cannot signal pid ${String(target)}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  function verifiedRow(gate, row) {
    const current = lastRows.get(row.pid)
    if (current === undefined || current.startTime !== row.startTime) return null
    if (!isSafePid(current.pid) || current.pid === process.pid || current.pid === process.ppid) return null
    if (gate.groupRegistered && current.pgid === gate.leaderPid) return null
    return current
  }

  function signalVerifiedRows(gateId, gate, rows, signal, kill) {
    let signaled = 0
    for (const row of rows) {
      const current = verifiedRow(gate, row)
      if (current === null) continue
      if (safeSignal(kill, signalTargetFor(current), signal, gateId)) signaled += 1
    }
    return signaled
  }

  async function signalVerifiedDescendants(gateId, signal, kill = killProcess) {
    const cached = descendantsFor(gateId)
    await refresh()
    const gate = gates.get(gateId)
    if (gate === undefined) return 0
    return signalVerifiedRows(gateId, gate, cached, signal, kill)
  }

  function signalGroupNow(gateId, signal, kill, fresh) {
    const gate = gates.get(gateId)
    if (gate === undefined || !gate.groupRegistered) return false
    if (gate.leaderExited) {
      if (gate.lastEnumerationFailed || !fresh) {
        warnOwnership(gateId, gate, 'process tree enumeration failed after leader exit')
        return false
      }
    }
    if (!isSafePid(gate.leaderPid)) return false
    return safeSignal(kill, -gate.leaderPid, signal, gateId)
  }

  function signalGateGroup(gateId, signal, options = {}) {
    const fresh = options.fresh ?? true
    const kill = options.kill ?? killProcess
    return signalGroupNow(gateId, signal, kill, fresh)
  }

  function signalRegisteredGroups(kill, onlyIfPresent, fresh = true) {
    let signaled = 0
    for (const [gateId, gate] of [...gates]) {
      if (!gate.groupRegistered) continue
      if (onlyIfPresent) {
        const present = [...lastRows.values()].some((row) => row.pgid === gate.leaderPid && !isZombie(row))
        if (!present) {
          markGroupGone(gateId)
          continue
        }
      }
      if (signalGroupNow(gateId, 'SIGKILL', kill, fresh)) signaled += 1
    }
    return signaled
  }

  function signalVerifiedInSnapshot(kill) {
    let signaled = 0
    for (const [gateId, gate] of [...gates]) {
      if (!gates.has(gateId)) continue
      signaled += signalVerifiedRows(gateId, gate, gate.descendants.values(), 'SIGKILL', kill)
    }
    return signaled
  }

  function forceKillRegistered(kill = killProcess) {
    if (!hasRegisteredWork()) return { enumerationFailed: false, groups: 0, descendants: 0 }
    let rows
    try {
      rows = enumerateSync()
      if (!Array.isArray(rows)) throw new Error('synchronous enumerator did not return an array')
      merge(rows)
    } catch (error) {
      noteEnumerationFailure()
      const groups = signalRegisteredGroups(kill, false, false)
      warn(`WARN process tree enumeration failed during forced exit: ${error instanceof Error ? error.message : String(error)}`)
      return { enumerationFailed: true, groups, descendants: 0 }
    }
    const groups = signalRegisteredGroups(kill, true, true)
    const descendants = signalVerifiedInSnapshot(kill)
    return { enumerationFailed: false, groups, descendants }
  }

  function markLeaderExited(gateId, groupAliveAtExit = false) {
    const gate = gates.get(gateId)
    if (gate === undefined) return
    gate.leaderExited = true
    gate.groupContinuous = Boolean(groupAliveAtExit) && gate.groupRegistered
    if (!gate.groupContinuous) {
      gate.groupRegistered = false
      gate.groupContinuous = false
      if (gate.descendants.size === 0) gates.delete(gateId)
    }
  }

  function hasGroup(gateId) {
    return gates.get(gateId)?.groupRegistered === true
  }

  function start() {
    if (timer !== null) return
    timer = setInterval(() => {
      if (refreshing !== null) return
      void refresh().catch((error) => {
        if (pollWarningLogged) return
        pollWarningLogged = true
        warn(`WARN process tree enumeration failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }, pollMs)
    timer.unref()
  }

  function stop() {
    if (timer === null) return
    clearInterval(timer)
    timer = null
  }

  return {
    registerGate,
    removeGate,
    markGroupGone,
    markLeaderExited,
    hasGroup,
    hasRegisteredWork,
    clearRegistered,
    descendantsFor,
    detachedTargets,
    liveDescendantRows,
    pruneDead,
    refresh,
    signalGateGroup,
    signalVerifiedDescendants,
    forceKillRegistered,
    start,
    stop,
  }
}
