#!/usr/bin/env node
/**
 * `npm run test:visual` / `npm run test:visual:update`.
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
 *   npm run test:visual:update [-- --spec <spec>]... [--grep <pattern>]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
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
const FAILED_STATUSES = new Set(['failed', 'timedOut', 'interrupted'])
const USAGE = [
  'usage: npm run test:visual -- [--spec <file>]... [--grep <pattern>] [--detail]',
  '       npm run test:visual:update -- [--spec <file>]... [--grep <pattern>] [--detail]',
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
function runCaptured(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error !== undefined) throw new Error(`${command} failed to start: ${result.error.message}`)
  return { status: result.status ?? 1, stdout: result.stdout, stderr: result.stderr }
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
  const args = [CLI, 'test', ...specs, '--config', CONFIG]
  if (options.update) args.push('--update-snapshots')
  if (options.grep !== undefined) args.push('--grep', options.grep)
  if (options.detail) {
    args.push('--reporter=list')
    process.exit(run(process.execPath, args))
  }
  args.push('--reporter=json')
  const result = runCaptured(process.execPath, args)
  if (!printCompactSummary(result.stdout)) {
    if (result.stderr.trim() !== '') console.error(result.stderr.trim())
    else console.error(result.stdout.trim())
    process.exit(result.status === 0 ? 1 : result.status)
  }
  process.exit(result.status)
}
