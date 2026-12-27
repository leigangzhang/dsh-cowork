#!/usr/bin/env node
/**
 * Hold the machine lock until every registered process target is gone.
 *
 * The runner registers one process group per start and any detached descendant
 * on stdin (`group <pgid>` or `pid <pid>`). This process only probes targets
 * with signal 0 every LOCK_POLL_MS and never sends a real signal. A target that
 * disappears is removed permanently. Stdin EOF means the run has finished
 * asking for the lock: the process exits as soon as no target remains, so the
 * wrapper removes the lock file. If a target never exits, the lock stays held
 * until that process is ended or removed externally.
 */
import { runScript } from '../cli-entry.mjs'
import { LOCK_POLL_MS, probeTargetAlive } from './heavy-lock.mjs'

/** Parse one target line; malformed lines are ignored. */
function parseTargetLine(line) {
  const match = /^(group|pid)\s+(\d+)\s*$/u.exec(line)
  if (match === null) return null
  const id = Number(match[2])
  if (!Number.isSafeInteger(id) || id <= 0) return null
  return { kind: /** @type {'group'|'pid'} */ (match[1]), id }
}

function main() {
  const targets = new Map()
  let stdinClosed = false
  let timer = null
  let buffer = ''
  const finish = () => {
    if (timer !== null) clearInterval(timer)
    timer = null
    process.exitCode = 0
  }
  const prune = () => {
    for (const [key, target] of targets) {
      if (!probeTargetAlive(target)) targets.delete(key)
    }
    if (targets.size === 0) {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      if (stdinClosed) finish()
    }
  }
  const ensureTimer = () => {
    if (timer !== null) return
    timer = setInterval(prune, LOCK_POLL_MS)
  }
  process.stdout.write('LOCKED\n')
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    buffer += chunk
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const target = parseTargetLine(line)
      if (target === null) continue
      targets.set(`${target.kind}:${String(target.id)}`, target)
      ensureTimer()
    }
  })
  process.stdin.on('end', () => {
    stdinClosed = true
    prune()
  })
  process.stdin.resume()
  // A holder with no targets waits for stdin EOF without a polling timer.
}

runScript(import.meta.url, main, 'heavy-lock-holder')
