#!/usr/bin/env node
/**
 * `npm run test:visual` / `npm run dev:visual-update`.
 *
 * The heavy aggregate's `build` gate already produced `lib/client.js`, so this
 * runner only rebuilds it when it is missing or older than `src/client` (a
 * first local run, or a source edit without a build). It then starts Playwright
 * with the visual config; `--update` rewrites the local baselines, which stay
 * out of git.
 *
 * Targeted runs pass `--spec <file>` (repeatable, under tests/visual) and/or
 * `--grep <pattern>` (Playwright test-title filter). The default output is a
 * compact pass/fail count plus failed-test summaries; `--detail` restores
 * Playwright's per-test list reporter.
 *
 * Usage:
 *   npm run test:visual [-- --spec <spec>]... [--grep <pattern>] [--detail]
 *   npm run dev:visual-update [-- --spec <spec>]... [--grep <pattern>]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../../..')
const VISUAL_DIR = resolve(ROOT, 'tests', 'visual')
const CLIENT_BUNDLE = join(ROOT, 'lib', 'client.js')
const BUILD_SCRIPT = join(ROOT, 'scripts', 'build', 'build-client.mjs')
const CLI = join(ROOT, 'node_modules', '@playwright', 'test', 'cli.js')
const CONFIG = join(HERE, '..', 'playwright.config.ts')
const SERVER = join(HERE, 'server.mjs')
const SERVER_READY_TIMEOUT_MS = 120_000
const SERVER_STOP_TIMEOUT_MS = 5_000
const FAILED_STATUSES = new Set(['failed', 'timedOut', 'interrupted'])
const USAGE = [
  'usage: npm run test:visual -- [--spec <file>]... [--grep <pattern>] [--detail]',
  '       npm run dev:visual-update -- [--spec <file>]... [--grep <pattern>] [--detail]',
].join('\n')

/** Parse the harness options; unknown flags and positionals are usage errors. */
function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      update: { type: 'boolean', default: false },
      spec: { type: 'string', multiple: true, default: [] },
      grep: { type: 'string' },
      detail: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
  })
  return values
}

/** An array value, or an empty array when a report field is absent. */
const listOf = (value) => (Array.isArray(value) ? value : [])

/** Candidate paths for one `--spec` value. */
function specCandidates(value) {
  const fromRoot = resolve(ROOT, value)
  return existsSync(fromRoot) ? [fromRoot] : [resolve(VISUAL_DIR, value)]
}

/** Whether a candidate is an existing spec under tests/visual. */
function isVisualSpec(candidate) {
  const rel = relative(VISUAL_DIR, candidate)
  return !rel.startsWith('..') && !isAbsolute(rel) && rel.endsWith('.spec.ts') && existsSync(candidate)
}

/** Resolve one `--spec` value to a repo-relative path under tests/visual. */
function resolveSpec(value) {
  const trimmed = value.trim()
  if (trimmed === '') throw new Error('--spec needs a file path')
  const found = specCandidates(trimmed).find((candidate) => isVisualSpec(candidate))
  if (found === undefined) throw new Error(`unknown visual spec: ${value}`)
  return relative(ROOT, found).split(sep).join('/')
}

/** Run one child process from the repository root and return its exit code. */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', ...options })
  if (result.error !== undefined) throw new Error(`${command} failed to start: ${result.error.message}`)
  return result.status ?? 1
}

/** Run one child process and capture its output. */
function runCaptured(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options })
  if (result.error !== undefined) throw new Error(`${command} failed to start: ${result.error.message}`)
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
}

/** Pick an unused loopback port so a leftover server cannot fail this run. */
export function pickFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer()
    probe.once('error', rejectPort)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = address !== null && typeof address === 'object' ? address.port : null
      probe.close(() => {
        if (port === null) rejectPort(new Error('could not allocate a loopback port'))
        else resolvePort(port)
      })
    })
  })
}

/**
 * Start the harness server as a child in this process group (never detached),
 * so a gate terminating its process group also terminates the server.
 *
 * @param {number} port Loopback port.
 * @param {{script?: string, cwd?: string, timeoutMs?: number}} [options] Test overrides.
 * @returns {Promise<{child: import('node:child_process').ChildProcess, port: number, output: () => string}>} Server handle.
 */
/** Launch the harness child in this process group and capture its output. */
function spawnHarnessChild(port, options) {
  const child = spawn(process.execPath, [options.script ?? SERVER], {
    cwd: options.cwd ?? VISUAL_DIR,
    env: { ...process.env, VISUAL_HARNESS_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  })
  const state = { output: '', error: null }
  const collect = (chunk) => {
    state.output = `${state.output}${String(chunk)}`.slice(-16_384)
  }
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding('utf8')
    stream?.on('data', collect)
  }
  child.once('error', (error) => { state.error = error })
  return { child, state }
}

/** Whether the harness answered its readiness probe. */
async function harnessReady(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${String(port)}/`)
    if (response.ok) return true
    await response.body?.cancel()
    return false
  } catch {
    return false
  }
}

/** Throw when the harness child failed to spawn or exited before ready. */
function assertHarnessRunning(child, state) {
  if (state.error !== null) throw state.error
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(`visual harness exited before ready (code ${String(child.exitCode)}, signal ${String(child.signalCode)}): ${state.output.trim()}`)
  }
}

/** Whether the child is still running. */
function childRunning(child) {
  return child !== null && child !== undefined && child.exitCode === null && child.signalCode === null
}

/** Send one signal to our own child, ignoring a process that already exited. */
function killQuietly(child, signal) {
  try {
    child.kill(signal)
  } catch {
    // The child has already exited.
  }
}

/** Wait for the harness readiness probe until it answers or the deadline passes. */
async function waitForHarness(child, state, port, deadline) {
  for (;;) {
    assertHarnessRunning(child, state)
    if (await harnessReady(port)) return true
    if (Date.now() > deadline) return false
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
}

/** The readiness timeout option, with the shared default. */
function harnessTimeout(options) {
  return options.timeoutMs ?? SERVER_READY_TIMEOUT_MS
}

/**
 * Start the harness server as a child in this process group (never detached),
 * so a gate terminating its process group also terminates the server.
 *
 * @param {number} port Loopback port.
 * @param {{script?: string, cwd?: string, timeoutMs?: number}} [options] Test overrides.
 * @returns {Promise<{child: import('node:child_process').ChildProcess, port: number, output: () => string}>} Server handle.
 */
export async function startHarnessServer(port, options = {}) {
  const { child, state } = spawnHarnessChild(port, options)
  const ready = await waitForHarness(child, state, port, Date.now() + harnessTimeout(options))
  if (ready) return { child, port, output: () => state.output }
  await stopHarnessServer(child)
  throw new Error(`visual harness did not become ready on port ${String(port)}: ${state.output.trim()}`)
}

/** Stop the harness server child started by {@link startHarnessServer}. */
export async function stopHarnessServer(serverOrChild, timeoutMs = SERVER_STOP_TIMEOUT_MS) {
  const child = serverOrChild?.child ?? serverOrChild
  if (!childRunning(child)) return
  await new Promise((resolveStop) => {
    const timer = setTimeout(() => {
      killQuietly(child, 'SIGKILL')
      resolveStop()
    }, timeoutMs)
    child.once('exit', () => {
      clearTimeout(timer)
      resolveStop()
    })
    killQuietly(child, 'SIGTERM')
  })
}

/** The newest modification time under one directory, recursively. */
function newestMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs)
  }
  return newest
}

/** Whether the built bundle is missing or predates the sources that produce it. */
function clientBundleStale() {
  if (!existsSync(CLIENT_BUNDLE)) return true
  const builtAt = statSync(CLIENT_BUNDLE).mtimeMs
  const sourcesAt = Math.max(newestMtime(join(ROOT, 'src', 'client')), statSync(BUILD_SCRIPT).mtimeMs)
  return builtAt < sourcesAt
}

/** Collapse one Playwright failure message to its first non-empty line. */
function firstLine(message) {
  const line = String(message ?? '').split('\n').find((text) => text.trim() !== '')
  return line === undefined ? '' : line.trim()
}

/** Parse the JSON reporter's stdout; null when it is not JSON. */
function parseReport(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** One scripted test result's error line. */
function failureLine(result) {
  return firstLine(result.error?.message ?? result.error)
}

/** The failed result error lines of one spec. */
function specErrors(spec) {
  return listOf(spec.tests)
    .flatMap((test) => listOf(test.results))
    .filter((result) => FAILED_STATUSES.has(result.status))
    .map(failureLine)
    .filter((line) => line !== '')
}

/** One report spec entry. */
function specEntry(spec, suite) {
  return {
    title: spec.title ?? '(untitled)',
    file: spec.file ?? suite.file ?? '',
    ok: spec.ok !== false,
    errors: specErrors(spec),
  }
}

/** Flatten the JSON reporter's suites into one entry per spec. */
function collectSpecs(suite, entries) {
  for (const spec of listOf(suite.specs)) entries.push(specEntry(spec, suite))
  for (const child of listOf(suite.suites)) collectSpecs(child, entries)
}

/** One numeric stats field, treating an absent value as zero. */
function statOf(stats, field) {
  const value = stats[field]
  return Number.isFinite(value) ? value : 0
}

/** Print the compact pass/fail counts. */
function printCounts(stats = {}) {
  console.log(
    `visual: ${String(statOf(stats, 'expected'))} passed, ${String(statOf(stats, 'unexpected'))} failed, `
      + `${String(statOf(stats, 'flaky'))} flaky, ${String(statOf(stats, 'skipped'))} skipped`,
  )
}

/** Print one failed spec's title and its first error lines. */
function printFailedEntry(entry) {
  console.log(`FAIL ${entry.file === '' ? entry.title : `${entry.file} › ${entry.title}`}`)
  for (const line of entry.errors.slice(0, 2)) console.log(`  ${line}`)
}

/** Print one root reporter error, when it has a message. */
function printReportError(error) {
  const line = firstLine(error.message ?? error)
  if (line !== '') console.log(`FAIL ${line}`)
}

/** Print the failed specs and root errors in detail mode. */
function printFailures(report) {
  const entries = []
  for (const suite of listOf(report.suites)) collectSpecs(suite, entries)
  const failed = entries.filter((item) => !item.ok)
  failed.forEach(printFailedEntry)
  listOf(report.errors).forEach(printReportError)
  if (failed.length > 0) console.log('  rerun with --detail for per-test output')
}

/** Render the compact pass/fail summary from the JSON reporter's stdout. */
function printCompactSummary(reportText) {
  const report = parseReport(reportText)
  if (report === null) return false
  printCounts(report.stats ?? {})
  printFailures(report)
  return true
}

const invoked = process.argv[1]
if (invoked !== undefined && resolve(invoked) === fileURLToPath(import.meta.url)) {
  let options
  try {
    options = parseOptions(process.argv.slice(2))
  } catch (error) {
    console.error(`visual: ${error.message}`)
    console.error(USAGE)
    process.exit(2)
  }
  if (options.help) {
    console.log(USAGE)
    process.exit(0)
  }
  let specs
  try {
    specs = options.spec.map(resolveSpec)
  } catch (error) {
    console.error(`visual: ${error.message}`)
    process.exit(2)
  }
  if (options.grep !== undefined && options.grep.trim() === '') {
    console.error('visual: --grep needs a pattern')
    process.exit(2)
  }
  if (clientBundleStale()) {
    const built = run(process.execPath, [BUILD_SCRIPT])
    if (built !== 0) process.exit(built)
  }
  const port = await pickFreePort()
  const server = await startHarnessServer(port)
  const env = { ...process.env, VISUAL_HARNESS_PORT: String(port), VISUAL_HARNESS_EXTERNAL_SERVER: '1' }
  const onSignal = (signal) => {
    try { server.child.kill('SIGTERM') } catch { /* already gone */ }
    process.exit(signal === 'SIGINT' ? 130 : 143)
  }
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)
  let exitCode = 1
  try {
    const args = [CLI, 'test', ...specs, '--config', CONFIG]
    if (options.update) args.push('--update-snapshots')
    if (options.grep !== undefined) args.push('--grep', options.grep)
    if (options.detail) {
      args.push('--reporter=list')
      exitCode = run(process.execPath, args, { env })
    } else {
      args.push('--reporter=json')
      const result = runCaptured(process.execPath, args, { env })
      if (!printCompactSummary(result.stdout)) {
        if (result.stderr.trim() !== '') console.error(result.stderr.trim())
        else console.error(result.stdout.trim())
        exitCode = result.status === 0 ? 1 : result.status
      } else {
        exitCode = result.status
      }
    }
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
    await stopHarnessServer(server)
  }
  process.exit(exitCode)
}
