import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { finished } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { cleanupGraceMs, killGroup, processGroupAlive } from '../../../tools/gates/process.mjs'
import { DEFAULT_GATE_CLEANUP_BUDGET_MS } from '../../../tools/gates/graph.mjs'

const RUNNER_GRACE = cleanupGraceMs({ cleanupBudgetMs: DEFAULT_GATE_CLEANUP_BUDGET_MS }) + 5000
const GROUP_GRACE = 1000
const STOP_POLL_MS = 50
const CONFIRM_MS = 10_000

function waitForClose(close, grace) {
  const timer = new AbortController()
  return Promise.race([close.then(() => true), delay(grace, false, { signal: timer.signal })])
    .finally(() => timer.abort())
}

async function confirmGroup(pid) {
  const deadline = Date.now() + CONFIRM_MS
  while (processGroupAlive(pid) && Date.now() < deadline) await delay(STOP_POLL_MS)
  return !processGroupAlive(pid)
}

// Only detached preflight helpers use this group cleanup. The gate runner owns its process tree.
async function terminatePreflightGroup(pid) {
  const alive = () => Number.isSafeInteger(pid) && pid > 0 && processGroupAlive(pid)
  if (!alive()) return
  let failure
  try {
    killGroup(pid, 'SIGTERM')
  } catch (error) {
    failure = error
  }
  const deadline = Date.now() + GROUP_GRACE
  while (Date.now() < deadline && alive()) {
    await delay(Math.min(STOP_POLL_MS, Math.max(1, deadline - Date.now())))
  }
  try {
    if (alive()) killGroup(pid, 'SIGKILL')
  } catch (error) {
    failure ??= error
  }
  if (failure !== undefined) throw failure
}

async function stopChild(child, close, runner, signal) {
  if (!child.pid) return true
  if (!runner) {
    await terminatePreflightGroup(child.pid)
    return confirmGroup(child.pid)
  }
  child.kill(signal)
  if (await waitForClose(close, RUNNER_GRACE)) return child.signalCode !== 'SIGKILL'
  child.kill('SIGKILL')
  return false
}

/** Run one command and keep its full output available for diagnostics. */
export async function runChild(ctx, args, { log, runner = false, env = ctx.env, separateStderr = false }) {
  if (ctx.signal.aborted) return { code: 1, log }
  const child = spawn(process.execPath, args, {
    cwd: ctx.cwd, env, detached: !runner, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let spawnError
  child.once('error', (error) => { spawnError = error })
  const close = new Promise((resolve) => child.once('close', (code) => resolve(code)))
  const output = captureOutput(child, log, separateStderr)
  const abort = new AbortController()
  const onAbort = () => abort.abort()
  ctx.signal.addEventListener('abort', onAbort, { once: true })
  try {
    const code = await Promise.race([
      close,
      delay(2 ** 31 - 1, null, { signal: abort.signal }).catch(() => null),
    ])
    await ensureCleanup(ctx, { child, close, runner, log })
    if (spawnError) output.error.write(`${spawnError.message}\n`)
    return { code: code ?? 1, log }
  } finally {
    abort.abort()
    ctx.signal.removeEventListener('abort', onAbort)
    await output.finish()
  }
}

function captureOutput(child, log, separateStderr) {
  const output = createWriteStream(log)
  const error = separateStderr ? createWriteStream(`${log}.stderr`) : output
  const streams = [...new Set([output, error])]
  const written = Promise.allSettled(streams.map((stream) => finished(stream, { cleanup: true })))
  child.stdout.pipe(output, { end: false })
  child.stderr.pipe(error, { end: false })
  return { error, finish: async () => {
    child.stdout.unpipe(output)
    child.stderr.unpipe(error)
    for (const stream of streams) stream.end()
    const rejected = (await written).find(({ status }) => status === 'rejected')
    if (rejected) throw rejected.reason
  } }
}

async function ensureCleanup(ctx, { child, close, runner, log }) {
  if (!ctx.signal.aborted && child.signalCode !== 'SIGKILL') return
  const signal = ctx.signal.reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM'
  const clean = child.signalCode !== 'SIGKILL' || !runner
  if (clean && await stopChild(child, close, runner, signal)) return
  ctx.retainTemp = true
  console.error(`可能有残留进程（pid ${child.pid}），目录 ${ctx.temp}，日志 ${log}`)
}
