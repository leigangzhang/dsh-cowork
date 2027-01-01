import { setTimeout as delay } from 'node:timers/promises'
import { createProcessTree, PROCESS_TREE_POLL_MS } from '../../tools/gates/process-tree.mjs'

const CHECK_MS = 50

function live(row) {
  return row && !row.stat.startsWith('Z')
}

function sameProcess(row, registered) {
  return live(row) && registered?.startTime === row.startTime
}

/** Only ancestry observed while a known process is alive can establish a new identity. */
export function createLiveOwnership(child, { refresh = createProcessTree().refresh, kill = process.kill } = {}) {
  const leader = child.pid
  const known = new Map()
  let exited = false
  let stopped = false
  let failure
  const onExit = () => {
    exited = true
    known.delete(leader)
  }
  child.once('exit', onExit)

  async function sample() {
    const rows = await refresh()
    const current = new Map(rows.map(row => [row.pid, row]))
    const root = current.get(leader)
    if (!exited && !known.has(leader) && live(root) && root.ppid === process.pid && root.pgid === leader) {
      known.set(leader, root)
    }
    const parents = new Set([...known.keys()].filter(pid => sameProcess(current.get(pid), known.get(pid))))
    for (const row of rows) {
      if (row.pid === leader || !live(row) || !parents.has(row.ppid) || known.has(row.pid)) continue
      known.set(row.pid, row)
      parents.add(row.pid)
    }
    return rows
  }

  const observe = () => sample().catch(error => { failure = error })
  const initial = observe()
  const timer = setInterval(observe, PROCESS_TREE_POLL_MS)
  timer.unref()

  function targets(rows) {
    const members = rows.filter(row => live(row) && row.pgid === leader)
    const root = rows.find(row => row.pid === leader && live(row))
    const valid = members.every(row => sameProcess(row, known.get(row.pid)))
    const owned = valid && (exited ? !root : sameProcess(root, known.get(leader)) && root.pgid === leader)
    const pids = rows.filter(row => row.pid !== leader && row.pgid !== leader && sameProcess(row, known.get(row.pid))).map(row => row.pid)
    if (members.length && owned) pids.push(-leader)
    if (members.length && !owned) failure = new Error('live host group ownership lost')
    if (!exited && !known.has(leader)) failure = new Error('live host leader identity unavailable')
    return pids
  }

  async function send(signal) {
    let pids
    try { pids = targets(await sample()) }
    catch (error) {
      failure = error
      pids = []
    }
    if (!exited && !pids.includes(-leader)) child.kill(signal)
    for (const pid of pids) {
      try { kill(pid, signal) }
      catch (error) { if (error.code !== 'ESRCH') failure = error }
    }
    return pids.length
  }

  async function waitUntil(deadline) {
    while (performance.now() < deadline) {
      if (exited) {
        try { if (targets(await sample()).length === 0) return true }
        catch (error) { failure = error }
      }
      await delay(Math.min(CHECK_MS, Math.max(0, deadline - performance.now())))
    }
    return false
  }

  return async function stop(graceMs, forceDeadline = performance.now() + 2 * graceMs) {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    const deadline = Math.min(performance.now() + graceMs, forceDeadline - graceMs)
    try {
      await initial
      await send('SIGTERM')
      if (!await waitUntil(deadline)) {
        await send('SIGKILL')
        if (!await waitUntil(Math.min(deadline + graceMs, forceDeadline))) throw new Error('live host shutdown timed out')
      }
      if (failure) throw failure
    } finally {
      child.off('exit', onExit)
    }
  }
}
