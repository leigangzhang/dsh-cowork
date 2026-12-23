#!/usr/bin/env node
/**
 * Fill or check the self-hosted runner action archive cache.
 *
 * GitHub's Actions runner reads `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE` at
 * startup and stores one archive per action at
 * `<cache>/<owner>_<repo>/<resolved-sha>.tar.gz` on macOS/Linux (`.zip` on
 * Windows). Every action used by a workflow job whose `runs-on` includes
 * `self-hosted` is discovered from `.github/workflows/*.yml` and downloaded
 * from GitHub's public codeload endpoint without a token.
 *
 * Usage:
 *   node scripts/dev/heavy-runner-action-cache.mjs [--cache-dir <dir>] [--check]
 *
 * `--cache-dir` defaults to `ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE`. `--check`
 * only reports missing or invalid archives and exits non-zero when any exist.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { runScript } from '../cli-entry.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_WORKFLOW_DIR = resolve(SCRIPT_DIR, '../../.github/workflows')
const CODELOAD_BASE = 'https://codeload.github.com'
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([500, 1500])
const REQUEST_HEADERS = Object.freeze({ 'user-agent': 'dsh-cowork-heavy-runner-action-cache' })
const ACTION_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/[A-Za-z0-9_.-]+)*@([0-9a-f]{40})$/u

/**
 * Parse the shared `--base <ref> [--head <ref>]` style CLI options with the
 * cache-specific flags.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {Record<string, string|undefined>} [environment] Environment source.
 * @returns {{cacheDir: string|null, check: boolean, help: boolean}} Parsed options.
 */
export function parseActionCacheArgs(argv, environment = process.env) {
  let values
  try {
    ({ values } = parseArgs({
      args: argv,
      allowPositionals: false,
      strict: true,
      options: {
        'cache-dir': { type: 'string' },
        check: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
        h: { type: 'boolean', default: false },
      },
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes('argument missing')) throw new Error('--cache-dir needs a directory')
    throw new Error(`unknown argument: ${message}`)
  }
  const cacheDir = values['cache-dir'] ?? environment.ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE ?? null
  return { cacheDir, check: values.check, help: values.help || values.h }
}

function actionValue(reference) {
  return reference.trim().replace(/^['"]|['"]$/gu, '')
}

function parseRemoteAction(reference) {
  const value = actionValue(reference)
  if (value.startsWith('./') || value.startsWith('docker://')) return null
  const match = ACTION_REF.exec(value)
  if (match === null) return null
  const [, owner, repo, sha] = match
  return { owner, repo, sha, action: `${owner}/${repo}@${sha}` }
}

function localActionFile(repoRoot, reference) {
  const relative = actionValue(reference).slice(2).replace(/\/+$/u, '')
  const base = resolve(repoRoot, relative)
  const candidates = relative.endsWith('.yml') || relative.endsWith('.yaml')
    ? [base]
    : [join(base, 'action.yml'), join(base, 'action.yaml')]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (found === undefined) {
    throw new Error(`local action not found: ${reference} (expected ${relative}/action.yml or action.yaml)`)
  }
  return found
}

function collectActionReferences(text, context) {
  const actions = []
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*(?:-\s+)?uses:\s*(.+)$/u.exec(line)
    if (match === null) continue
    const reference = stripYamlValue(match[1])
    const value = actionValue(reference)
    if (value.startsWith('docker://')) continue
    if (value.startsWith('./')) {
      const file = localActionFile(context.repoRoot, reference)
      if (context.visited.has(file)) continue
      context.visited.add(file)
      actions.push(...collectActionReferences(readFileSync(file, 'utf8'), context))
      continue
    }
    const parsed = parseRemoteAction(reference)
    if (parsed !== null) actions.push(parsed)
    else throw new Error(`unsupported action reference: ${reference}; expected owner/repo[/path]@<40-char sha>`)
  }
  return actions
}

function stripYamlValue(raw) {
  return raw.replace(/\s+#.*$/u, '').trim()
}

function jobsBodyLines(text) {
  const lines = text.split(/\r?\n/u)
  const start = lines.findIndex((line) => line === 'jobs:')
  if (start < 0) return []
  const body = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (line.length === line.trimStart().length) break
    body.push(line)
  }
  return body
}

function jobStartId(line) {
  if (line.length - line.trimStart().length !== 2) return null
  const match = /^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/u.exec(line)
  return match === null ? null : match[1]
}

/** Return the jobs section's job blocks from one workflow text. */
function workflowJobs(text) {
  const jobs = []
  let current = null
  for (const line of jobsBodyLines(text)) {
    const id = jobStartId(line)
    if (id !== null) {
      current = { id, lines: [] }
      jobs.push(current)
    } else if (current !== null && line.length - line.trimStart().length > 2) {
      current.lines.push(line)
    }
  }
  return jobs
}

function parseInlineRunsOn(inline) {
  if (!inline.startsWith('[')) return [inline.replace(/^['"]|['"]$/gu, '')]
  return inline.replace(/^\[|\]$/gu, '').split(',').map((item) => item.trim().replace(/^['"]|['"]$/gu, ''))
}

function childRunsOnValues(lines, startIndex, baseIndent) {
  const values = []
  for (const child of lines.slice(startIndex + 1)) {
    const childIndent = child.length - child.trimStart().length
    if (child.trim() === '' || childIndent <= baseIndent) break
    values.push(child.trim().replace(/^-\s*/u, '').replace(/^['"]|['"]$/gu, ''))
  }
  return values
}

function runsOnSelfHosted(lines) {
  for (const [index, line] of lines.entries()) {
    const match = /^(\s*)runs-on:\s*(.*)$/u.exec(line)
    if (match === null) continue
    const inline = stripYamlValue(match[2])
    const block = inline === '' || inline === '|' || inline === '>'
    const values = block ? childRunsOnValues(lines, index, match[1].length) : parseInlineRunsOn(inline)
    return values.includes('self-hosted')
  }
  return false
}

function jobActions(job, repoRoot) {
  return collectActionReferences(job.lines.join('\n'), { repoRoot, visited: new Set() })
}

/**
 * Collect every action used by a self-hosted workflow job.
 *
 * @param {{workflowDir?: string, repoRoot?: string}} [options] Workflow lookup and local action root.
 * @returns {Array<{owner: string, repo: string, sha: string, action: string, usedBy: string[]}>} Unique actions.
 */
export function scanSelfHostedActions({ workflowDir = DEFAULT_WORKFLOW_DIR, repoRoot = resolve(workflowDir, '../..') } = {}) {
  const byAction = new Map()
  const names = readdirSync(workflowDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort()
  for (const name of names) {
    const text = readFileSync(join(workflowDir, name), 'utf8')
    for (const job of workflowJobs(text)) {
      if (!runsOnSelfHosted(job.lines)) continue
      for (const action of jobActions(job, repoRoot)) {
        const existing = byAction.get(action.action) ?? { ...action, usedBy: [] }
        existing.usedBy.push(`${name}#${job.id}`)
        byAction.set(action.action, existing)
      }
    }
  }
  return [...byAction.values()].sort((left, right) => left.action.localeCompare(right.action))
}

/**
 * Cache path for one action on macOS/Linux (the runner uses `.tar.gz` here).
 *
 * @param {string} cacheDir Runner cache root.
 * @param {{owner: string, repo: string, sha: string}} action Action identity.
 * @returns {string} Archive path.
 */
export function actionArchivePath(cacheDir, action) {
  return join(cacheDir, `${action.owner}_${action.repo}`, `${action.sha}.tar.gz`)
}

/**
 * Validate an action archive the way the runner will extract it.
 *
 * @param {string} path Archive path.
 * @param {{tarCommand?: string}} [options] Tar executable seam for tests.
 * @returns {string|null} Problem text, or null when valid.
 */
function listArchiveEntries(path, tarCommand) {
  const result = spawnSync(tarCommand, ['-tzf', path], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.error !== undefined) return { problem: `tar -tzf failed: ${result.error.message}` }
  if (result.status !== 0) {
    const detail = String(result.stderr ?? '').trim() || `exit ${String(result.status)}`
    return { problem: `tar -tzf failed: ${detail}` }
  }
  return {
    entries: String(result.stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== ''),
  }
}

function archiveRoots(entries) {
  return new Set(entries.map((entry) => entry.replace(/^\.\/+/u, '').split('/')[0]).filter((root) => root !== ''))
}

export function validateActionArchive(path, { tarCommand = 'tar' } = {}) {
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    return 'archive is missing'
  }
  if (size <= 0) return 'archive is empty'
  const listing = listArchiveEntries(path, tarCommand)
  if (listing.problem !== undefined) return listing.problem
  if (listing.entries.length === 0) return 'tar -tzf listed no entries'
  const roots = archiveRoots(listing.entries)
  if (roots.size !== 1) return `archive must contain one root directory (found ${String(roots.size)})`
  return null
}

/**
 * Classify one cached action archive as present, missing, or invalid.
 *
 * @param {string} cacheDir Cache root.
 * @param {{owner: string, repo: string, sha: string}} action Action identity.
 * @param {{tarCommand?: string}} [options] Tar executable seam.
 * @returns {{state: 'present'|'missing'|'invalid', path: string, reason: string|null}} State.
 */
export function inspectActionArchive(cacheDir, action, options = {}) {
  const path = actionArchivePath(cacheDir, action)
  if (!existsSync(path)) return { state: 'missing', path, reason: 'archive is missing' }
  const problem = validateActionArchive(path, options)
  return problem === null ? { state: 'present', path, reason: null } : { state: 'invalid', path, reason: problem }
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms))
}

/**
 * Download one archive with bounded attempts and per-attempt timeout.
 *
 * @param {string} url Archive URL.
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number, retries?: number,
 *   retryDelaysMs?: readonly number[], sleep?: (ms: number) => Promise<void>}} [options] HTTP seams.
 * @returns {Promise<Buffer>} Archive bytes.
 */
export async function downloadActionArchive(url, {
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = DEFAULT_RETRY_DELAYS_MS.length,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  sleep = delay,
} = {}) {
  const attempts = Math.max(1, retries + 1)
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: REQUEST_HEADERS,
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      const buffer = Buffer.from(await response.arrayBuffer())
      if (buffer.length === 0) throw new Error('empty response body')
      return buffer
    } catch (error) {
      lastError = error
      if (attempt + 1 >= attempts) break
      await sleep(retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)] ?? 0)
    }
  }
  const reason = lastError instanceof Error ? lastError.message : String(lastError)
  throw new Error(`download failed after ${String(attempts)} attempt(s): ${reason}`)
}

/**
 * Download missing archives into the runner cache and validate each one.
 *
 * @param {Array<{owner: string, repo: string, sha: string, action: string}>} actions Actions to ensure.
 * @param {{cacheDir: string, codeloadBase?: string, fetchImpl?: typeof fetch,
 *   timeoutMs?: number, retries?: number, retryDelayMs?: readonly number[],
 *   tarCommand?: string, log?: (line: string) => void, error?: (line: string) => void,
 *   sleep?: (ms: number) => Promise<void>}} options Cache and dependency seams.
 * @returns {Promise<{present: number, downloaded: number, failed: number, results: object[]}>} Summary.
 */
export async function fillActionCache(actions, {
  cacheDir,
  codeloadBase = CODELOAD_BASE,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = DEFAULT_RETRY_DELAYS_MS.length,
  retryDelayMs = DEFAULT_RETRY_DELAYS_MS,
  tarCommand = 'tar',
  log = (line) => console.log(line),
  error = (line) => console.error(line),
  sleep = delay,
} = {}) {
  mkdirSync(cacheDir, { recursive: true })
  const results = []
  let present = 0
  let downloaded = 0
  let failed = 0
  for (const action of actions) {
    const before = inspectActionArchive(cacheDir, action, { tarCommand })
    if (before.state === 'present') {
      present += 1
      log(`present ${action.action} (${before.path})`)
      results.push({ ...action, path: before.path, state: 'present' })
      continue
    }
    if (before.state === 'invalid') log(`replace invalid ${action.action} (${before.reason})`)
    const url = `${codeloadBase}/${action.owner}/${action.repo}/tar.gz/${action.sha}`
    const tempPath = `${before.path}.tmp-${process.pid}-${randomUUID()}`
    try {
      const bytes = await downloadActionArchive(url, {
        fetchImpl,
        timeoutMs,
        retries,
        retryDelaysMs: retryDelayMs,
        sleep,
      })
      mkdirSync(dirname(before.path), { recursive: true })
      writeFileSync(tempPath, bytes)
      const problem = validateActionArchive(tempPath, { tarCommand })
      if (problem !== null) throw new Error(problem)
      renameSync(tempPath, before.path)
      downloaded += 1
      log(`downloaded ${action.action} (${before.path})`)
      results.push({ ...action, path: before.path, state: 'downloaded' })
    } catch (failure) {
      rmSync(tempPath, { force: true })
      failed += 1
      const message = failure instanceof Error ? failure.message : String(failure)
      error(`failed ${action.action}: ${message}`)
      results.push({ ...action, path: before.path, state: 'failed', reason: message })
    }
  }
  return { present, downloaded, failed, results }
}

/**
 * Check which archives are missing or invalid without downloading.
 *
 * @param {Array<{owner: string, repo: string, sha: string, action: string}>} actions Actions to check.
 * @param {{cacheDir: string, tarCommand?: string}} options Cache options.
 * @returns {{present: number, missing: number, invalid: number, results: object[]}} Summary.
 */
export function checkActionCache(actions, { cacheDir, tarCommand = 'tar' } = {}) {
  const results = actions.map((action) => ({ ...action, ...inspectActionArchive(cacheDir, action, { tarCommand }) }))
  return {
    present: results.filter((entry) => entry.state === 'present').length,
    missing: results.filter((entry) => entry.state === 'missing').length,
    invalid: results.filter((entry) => entry.state === 'invalid').length,
    results,
  }
}

/** CLI entry point. */
function requireCacheDir(cacheDir) {
  if (cacheDir === null || cacheDir === '') {
    throw new Error('missing cache directory: pass --cache-dir or set ACTIONS_RUNNER_ACTION_ARCHIVE_CACHE')
  }
  return cacheDir
}

function printCheckSummary(summary) {
  for (const entry of summary.results) {
    console.log(entry.state === 'present' ? `present ${entry.action}` : `${entry.state} ${entry.action}: ${entry.reason}`)
  }
  console.log(`action archive cache: ${String(summary.present)} present, ${String(summary.missing)} missing, ${String(summary.invalid)} invalid`)
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseActionCacheArgs(argv)
  if (options.help) {
    console.log('usage: node scripts/dev/heavy-runner-action-cache.mjs [--cache-dir <dir>] [--check]')
    return
  }
  const cacheDir = requireCacheDir(options.cacheDir)
  const actions = scanSelfHostedActions()
  if (options.check) {
    const summary = checkActionCache(actions, { cacheDir })
    printCheckSummary(summary)
    if (summary.missing > 0 || summary.invalid > 0) process.exitCode = 1
    return
  }
  const summary = await fillActionCache(actions, { cacheDir })
  console.log(`action archive cache: ${String(summary.present)} present, ${String(summary.downloaded)} downloaded, ${String(summary.failed)} failed`)
  if (summary.failed > 0) process.exitCode = 1
}

runScript(import.meta.url, main, 'heavy-runner-action-cache')
