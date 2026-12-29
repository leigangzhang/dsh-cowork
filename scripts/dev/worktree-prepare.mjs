#!/usr/bin/env node
/** Prepare one linked git worktree for local development; stops at the first failing step.
 * Never deletes node_modules content, extra baselines, follows destination symlinks, or kills a process. */
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  closeSync, constants, fchmodSync, fstatSync, openSync, readSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync,
  renameSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { cliSinks, runScript } from '../cli-entry.mjs'

/** Port bound by `tests/visual/harness/server.mjs`; keep in sync with its env override. */
export const VISUAL_HARNESS_PORT = 4174

const PORT_HOSTS = Object.freeze(['127.0.0.1', '::1'])
const MAX_REPORTED = 20
const MAX_BUFFER = 16 * 1024 * 1024
const ARGUMENT_CHUNK_BYTES = 4096
const COMMAND_TIMEOUT_MS = 30_000
const NPM_HINT = 'fix package installation in the worktree or main checkout, then rerun; extraneous packages alone are allowed'
const WT_HINT = 'pass an existing linked worktree directory with --worktree'
const MAIN_HINT = 'pass the main checkout of the same repository with --main <path>'
const USAGE =
  'Usage: node scripts/dev/worktree-prepare.mjs [--worktree <path>] [--main <path>] [--help]\n' +
  'Defaults: --worktree is the current directory; --main is the primary checkout from git worktree list.\n' +
  'Steps: link node_modules and verify npm ls; sync tests/visual/__screenshots__ without deleting extras ' +
  `or following symlinks; check loopback port ${VISUAL_HARNESS_PORT} and stray processes. Never kills processes.\n` +
  'The default process check requires Linux with complete /proc visibility. Other platforms fail closed.'

class PrepareError extends Error {
  constructor(code, message, hint, data = {}) {
    super(message)
    Object.assign(this, { name: 'PrepareError', code, hint, data }, data)
  }
}

function fail(code, message, hint, data = {}) {
  throw new PrepareError(code, message, hint, data)
}

function firstLine(text) {
  return typeof text === 'string' ? text.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? '' : ''
}

function canonicalPath(path) {
  const absolute = resolve(path)
  try { return realpathSync(absolute) } catch { return absolute }
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER, timeout: COMMAND_TIMEOUT_MS, ...options })
  return { status: result.status, signal: result.signal, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
    ...(result.error === undefined ? {} : { error: result.error }) }
}

function attempt(action, onError) {
  try {
    return action()
  } catch (error) {
    if (error instanceof PrepareError) throw error
    return onError(error)
  }
}

function lstatOrFail(path, code, hint, data) {
  return attempt(() => lstatSync(path), (error) =>
    error.code === 'ENOENT' ? null : fail(code, `cannot inspect ${path}: ${error.message}`, hint, data))
}

function resolveDirectory(path, kind) {
  const requested = resolve(path)
  const [label, hint] =
    kind === 'worktree'
      ? ['target worktree', WT_HINT]
      : ['--main', 'pass an existing repository main checkout with --main <path>']
  return attempt(() => {
    const real = realpathSync(requested)
    if (!statSync(real).isDirectory()) fail(`${kind}-not-directory`, `${label} path is not a directory: ${requested}`, hint)
    return real
  }, (error) => fail(`${kind}-missing`, `${label} path is not accessible: ${requested} (${error.message})`, hint))
}

function readGitLayout(directory, label) {
  const result = runCommand('git', [
    '-C', directory, 'rev-parse', '--is-inside-work-tree', '--show-toplevel', '--git-dir', '--git-common-dir',
  ])
  if (result.error !== undefined) {
    fail('git-unavailable', `无法检查 (cannot check) ${label} with git: ${result.error.message}`,
      'verify git is executable, then retry')
  }
  if (result.status !== 0) {
    const detail = firstLine(result.stderr)
    fail('not-git-worktree', `${label} is not a git worktree: ${directory}${detail === '' ? '' : ` (${detail})`}`,
      'pass a linked git worktree path to --worktree and its main checkout to --main')
  }
  const lines = result.stdout.trim().split(/\r?\n/)
  if (lines.length < 4 || lines[0] !== 'true') {
    fail('git-layout-unreadable', `无法检查 (cannot check) git layout of ${label}: ${directory}`,
      'check the git repository and retry')
  }
  return { top: canonicalPath(resolve(directory, lines[1])), gitDir: canonicalPath(resolve(directory, lines[2])),
    commonDir: canonicalPath(resolve(directory, lines[3])) }
}

function discoverMainCheckout(worktree) {
  const result = runCommand('git', ['-C', worktree, 'worktree', 'list', '--porcelain'])
  if (result.error !== undefined || result.status !== 0) {
    const detail = result.error?.message ?? (firstLine(result.stderr) || `status ${String(result.status)}`)
    fail('main-discovery-failed', `cannot discover the main checkout from ${worktree}: ${detail}`,
      'pass the main checkout explicitly with --main <path>')
  }
  const line = result.stdout.split(/\r?\n/).find((entry) => entry.startsWith('worktree '))
  if (line === undefined) {
    fail('main-discovery-failed', `cannot discover the main checkout from ${worktree}: empty worktree list`,
      'pass the main checkout explicitly with --main <path>')
  }
  return canonicalPath(line.slice('worktree '.length).trim())
}

function validateTarget({ worktree, main }) {
  const layout = readGitLayout(resolveDirectory(worktree, 'worktree'), 'target')
  const mainHint = 'run this command for a linked worktree created with git worktree add'
  if (layout.gitDir === layout.commonDir) fail('target-is-main-checkout', `target is the main checkout itself: ${layout.top}`, mainHint)
  const mainPath = main === undefined ? discoverMainCheckout(layout.top) : resolveDirectory(main, 'main')
  if (mainPath === layout.top) fail('target-is-main-checkout', `target is the main checkout itself: ${layout.top}`, mainHint)
  const mainLayout = readGitLayout(mainPath, '--main')
  if (mainLayout.gitDir !== mainLayout.commonDir) {
    fail('main-not-main-checkout', `--main is not the main checkout: ${mainLayout.top}`,
      'pass the primary checkout (not another linked worktree) with --main <path>')
  }
  if (layout.commonDir !== mainLayout.commonDir) {
    fail('different-repository',
      `target worktree and --main belong to different repositories: ${layout.commonDir} != ${mainLayout.commonDir}`,
      MAIN_HINT)
  }
  return { worktree: layout.top, main: mainLayout.top }
}

function dependencyUnverified(message, hint = 'run npm ls --depth=0 --json in the worktree to see the failure', data) {
  fail('dependencies-unverified', `无法检查 (cannot check) dependencies: ${message}`, hint, data)
}

function boundedList(values, max) {
  const sorted = [...values].sort((a, b) => a.localeCompare(b))
  return sorted.length <= max ? sorted.join(', ') : `${sorted.slice(0, max).join(', ')} (+${sorted.length - max} more)`
}

/** Parse `npm ls --depth=0 --json` without relying only on its exit code; returns `{ok,extraneousCount}` or `{ok:false,error,...data}`. */
export function parseNpmLsOutput(raw, options = {}) {
  try {
    return { ok: true, extraneousCount: parseNpmReport(raw, options.maxReported ?? MAX_REPORTED) }
  } catch (error) {
    if (!(error instanceof PrepareError)) throw error
    return { ok: false, error: { code: error.code, message: error.message, hint: error.hint ?? '' }, ...error.data }
  }
}

function isRecord(value) {
  return Object(value) === value && !Array.isArray(value)
}

function parseNpmJson(raw) {
  if (!isRecord(raw)) dependencyUnverified('npm ls returned no command result')
  if (raw.error !== undefined) dependencyUnverified('npm ls could not run')
  if (raw.signal != null || !Number.isInteger(raw.status)) dependencyUnverified('npm ls terminated unexpectedly')
  let report
  try {
    report = JSON.parse(String(raw.stdout ?? ''))
  } catch {
    dependencyUnverified('npm ls did not return JSON')
  }
  if (!isRecord(report)) dependencyUnverified('npm ls JSON is not an object')
  return report
}

function validPackageName(name) {
  return /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(name) && name.length <= 214
}

function noteNpmProblem(buckets, problem) {
  if (typeof problem !== 'string') dependencyUnverified('invalid npm problem')
  const match = /^(missing|invalid|extraneous):\s*((?:@[^/]+\/)?[^@\s,]+)/.exec(problem)
  if (match === null || !validPackageName(match[2])) buckets.other.add('unrecognized npm problem')
  else buckets[match[1]].add(match[2])
}

function npmProblems(value) {
  if (value === undefined) return []
  if (!Array.isArray(value)) dependencyUnverified('invalid npm problems')
  return value
}

function collectDependencyProblems(buckets, name, info) {
  if (!validPackageName(name) || !isRecord(info)) {
    dependencyUnverified('invalid npm dependency entry')
  }
  if (info.extraneous === true) buckets.extraneous.add(name)
  if (info.missing === true) buckets.missing.add(name)
  if (typeof info.invalid === 'string' || info.invalid === true) buckets.invalid.add(name)
  for (const problem of npmProblems(info.problems)) noteNpmProblem(buckets, problem)
}

function collectNpmProblems(report) {
  const buckets = { missing: new Set(), invalid: new Set(), other: new Set(), extraneous: new Set() }
  const dependencies = report.dependencies === undefined ? {} : report.dependencies
  if (!isRecord(dependencies)) dependencyUnverified('invalid npm dependencies')
  const deps = Object.entries(dependencies)
  for (const [name, info] of deps) collectDependencyProblems(buckets, name, info)
  for (const problem of npmProblems(report.problems)) noteNpmProblem(buckets, problem)
  return buckets
}

function npmProblemDetails(problems, maxReported) {
  const details = []
  if (problems.missing.size > 0) details.push(`missing (${problems.missing.size}): ${boundedList(problems.missing, maxReported)}`)
  if (problems.invalid.size > 0) details.push(`invalid (${problems.invalid.size}): ${boundedList(problems.invalid, maxReported)}`)
  if (problems.other.size > 0) {
    details.push('other (' + problems.other.size + '): ' + [...problems.other].join(', '))
  }
  return details
}

function parseNpmReport(raw, maxReported) {
  const report = parseNpmJson(raw)
  const problems = collectNpmProblems(report)
  if (report.error !== undefined) problems.other.add('npm reported an independent error')
  if (problems.missing.size === 0 && problems.invalid.size === 0 && problems.other.size === 0) {
    if (raw.status === 0 || (raw.status === 1 && problems.extraneous.size > 0)) return problems.extraneous.size
    problems.other.add('npm ls exited with status ' + raw.status)
  }
  fail('dependencies-problems', `dependency check failed: ${npmProblemDetails(problems, maxReported).join('; ')}`, NPM_HINT, {
    missing: [...problems.missing].sort((a, b) => a.localeCompare(b)).slice(0, maxReported), missingCount: problems.missing.size,
    invalid: [...problems.invalid].sort((a, b) => a.localeCompare(b)).slice(0, maxReported), invalidCount: problems.invalid.size,
    otherCount: problems.other.size, extraneousCount: problems.extraneous.size,
  })
}

function ensureDependencyLink(main, linkPath, entry) {
  const target = join(main, 'node_modules')
  const targetPath = attempt(() => {
    if (!statSync(target).isDirectory()) {
      fail('main-node-modules-invalid', `main checkout node_modules is not a directory: ${target}`,
        'repair node_modules in the main checkout, then rerun', { linkPath, target })
    }
    return realpathSync(target)
  }, (error) => {
    const missing = error.code === 'ENOENT'
    fail(missing ? 'main-node-modules-missing' : 'main-node-modules-invalid',
      `main checkout node_modules is ${missing ? 'missing' : 'unreadable'}: ${target} (${error.message})`,
      'install or repair dependencies in the main checkout (for example npm ci), then rerun', { linkPath, target })
  })
  const linkData = { linkPath, target: targetPath }
  let action
  if (entry === null) {
    attempt(() => symlinkSync(targetPath, linkPath, 'dir'), (error) => fail('node-modules-link-failed',
      `cannot create node_modules symlink at ${linkPath}: ${error.message}`,
      'check worktree permissions, then rerun', linkData))
    action = 'linked'
  } else if (entry.isSymbolicLink()) {
    const rawTarget = attempt(() => readlinkSync(linkPath), (error) => fail('node-modules-inspect-failed',
      `cannot read node_modules symlink at ${linkPath}: ${error.message}`,
      'inspect and repair node_modules manually, then rerun', linkData))
    const linkReal = attempt(() => realpathSync(linkPath), () => null)
    if (linkReal === null) {
      fail('node-modules-link-broken', `node_modules is a broken symlink: ${linkPath} -> ${rawTarget}`,
        'inspect and remove the broken symlink manually, then rerun; this script never overwrites node_modules', linkData)
    }
    if (linkReal !== targetPath) {
      fail('node-modules-link-wrong-target', `node_modules points to ${linkReal}, expected ${targetPath}`,
        'inspect and remove the wrong symlink manually, then rerun; this script never overwrites node_modules', linkData)
    }
    action = 'unchanged'
  } else {
    fail('node-modules-not-managed', `node_modules is neither a directory nor a symlink: ${linkPath}`,
      'inspect and remove the file manually, then rerun; this script never overwrites node_modules', linkData)
  }
  return { action, ...linkData }
}

function checkDependencies({ worktree, main, runNpmLs }) {
  const linkPath = join(worktree, 'node_modules')
  const entry = lstatOrFail(linkPath, 'node-modules-inspect-failed', 'check permissions on the worktree', { linkPath })
  const linkData = entry?.isDirectory() ? { linkPath, action: 'kept-directory' } : ensureDependencyLink(main, linkPath, entry)
  const raw = attempt(() => runNpmLs({ cwd: worktree }), () => dependencyUnverified(
    'npm ls failed to start',
    'verify npm is executable and node_modules is installed in the main checkout', linkData))
  const parsed = parseNpmLsOutput(raw)
  if (!parsed.ok) fail(parsed.error.code, parsed.error.message, parsed.error.hint, { ...linkData, ...parsed.error, ...parsed })
  return { ok: true, ...linkData, extraneousCount: parsed.extraneousCount }
}

function checkSourceDirectory(path) {
  const stat = lstatOrFail(path, 'screenshots-inspect-failed', 'check permissions on the main checkout')
  if (stat === null) fail('screenshots-missing', 'visual baseline source is missing: ' + path,
    'run npm run dev:visual-update in the main checkout, then rerun')
  if (stat.isSymbolicLink()) fail('screenshots-source-symlink', 'visual baseline source contains a symlink: ' + path,
    'replace the symlink with a real directory, then rerun')
  if (!stat.isDirectory()) fail('screenshots-source-invalid', 'visual baseline source is not a directory: ' + path,
    'run npm run dev:visual-update in the main checkout, then rerun')
}

function collectFiles(directory, source, files) {
  for (const name of readdirSync(directory).sort()) {
    const fullPath = join(directory, name)
    const stat = lstatSync(fullPath)
    if (stat.isSymbolicLink()) fail('screenshots-source-symlink', 'visual baseline source contains a symlink: ' + fullPath,
      'remove the symlink from the main checkout, then rerun')
    if (stat.isDirectory()) collectFiles(fullPath, source, files)
    else if (stat.isFile()) files.set(relative(source, fullPath), { fullPath, stat })
    else fail('screenshots-source-invalid', 'visual baseline source contains a non-file: ' + fullPath,
      'replace the source entry with a regular file, then rerun')
  }
}

function listBaselineFiles(main, source) {
  let current = main
  for (const segment of relative(main, source).split(sep)) {
    current = join(current, segment)
    checkSourceDirectory(current)
  }
  const files = new Map()
  attempt(() => collectFiles(source, source, files), () => fail('screenshots-read-failed',
    'cannot inspect visual baseline directory ' + source, 'check the main checkout and retry'))
  if (!files.size) fail('screenshots-empty', 'visual baseline source is empty: ' + source,
    'run npm run dev:visual-update in the main checkout, then rerun')
  return files
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino
}

function readBaseline(path, stat) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    if (!sameFile(fstatSync(fd), stat)) throw new Error('baseline changed during synchronization')
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function cleanupTemporary(path, identity) {
  if (!identity || !sameFile(lstatSync(path), identity)) throw new Error('temporary file ownership changed')
  unlinkSync(path)
}

function writeBaseline(worktree, target, content, mode, options) {
  const id = (options.temporaryId ?? randomUUID)()
  if (!/^[a-z0-9-]+$/i.test(id)) throw new Error('invalid temporary file identifier')
  const path = join(dirname(target), '.worktree-prepare-' + id + '.tmp')
  const fd = openSync(path, 'wx', 0o600)
  let identity
  try {
    try {
      identity = fstatSync(fd)
      const write = options.writeBaseline ?? writeFileSync
      write(fd, content)
      fchmodSync(fd, mode & 0o777)
    } finally {
      closeSync(fd)
    }
    prepareDestination(worktree, target)
    if (!sameFile(lstatSync(path), identity)) throw new Error('temporary file ownership changed')
    renameSync(path, target)
  } catch (error) {
    try {
      cleanupTemporary(path, identity)
    } catch (cleanupError) {
      throw new Error(error.message + '; temporary file cleanup failed: ' + cleanupError.message)
    }
    throw error
  }
}

const escapesWorktree = (relativePath) => relativePath.startsWith('..') || isAbsolute(relativePath)

function prepareDestination(worktree, target) {
  const relativePath = relative(worktree, target)
  if (escapesWorktree(relativePath)) {
    fail('destination-escapes', `destination path escapes the worktree: ${target}`,
      'run the command with a worktree path inside the target repository')
  }
  let current = worktree
  const parts = relativePath.split(sep).filter(Boolean)
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    const stat = lstatOrFail(current, 'screenshots-inspect-failed', 'check permissions on the worktree, then rerun')
    const last = index === parts.length - 1
    if (stat === null) {
      if (last) return null
      attempt(() => mkdirSync(current), (error) => fail('screenshots-mkdir-failed',
        `cannot create destination directory ${current}: ${error.message}`,
        'check permissions on the worktree, then rerun'))
      continue
    }
    if (stat.isSymbolicLink()) {
      fail('screenshots-destination-symlink', `destination path contains a symlink: ${current}`,
        'replace the symlink with a real directory; this script never writes through symlinks')
    }
    if (last && stat.isFile()) return stat
    if (!stat.isDirectory()) {
      fail('screenshots-destination-conflict', `destination path is not a directory: ${current}`,
        'inspect and repair the destination path manually, then rerun')
    }
  }
  return null
}

function syncScreenshots({ worktree, main }, options) {
  const source = join(main, 'tests', 'visual', '__screenshots__')
  const destination = join(worktree, 'tests', 'visual', '__screenshots__')
  const files = listBaselineFiles(main, source)
  const counts = { added: 0, updated: 0, unchanged: 0 }
  try {
    for (const [relativePath, file] of files) {
      const target = join(destination, ...relativePath.split('/'))
      const existing = prepareDestination(worktree, target)
      const content = readBaseline(file.fullPath, file.stat)
      if (existing !== null && readBaseline(target, existing).equals(content)) {
        counts.unchanged += 1
        continue
      }
      writeBaseline(worktree, target, content, file.stat.mode, options)
      counts[existing === null ? 'added' : 'updated'] += 1
    }
    const extras = readdirSync(destination, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(destination, join(entry.parentPath, entry.name)).split(sep).join('/'))
      .filter((fileName) => !files.has(fileName))
      .sort((a, b) => a.localeCompare(b))
    return { ok: true, source, destination, ...counts, extraCount: extras.length, extraFiles: extras.slice(0, MAX_REPORTED) }
  } catch (error) {
    const data = { source, destination, ...counts }
    if (error instanceof PrepareError) {
      Object.assign(error, data, error.data)
      throw error
    }
    fail('screenshots-write-failed', `failed to sync visual baselines into ${destination}: ${error.message}`,
      'check destination permissions and disk space, then rerun; completed files are already atomic', data)
  }
}

function defaultProbePort(port, host) {
  return new Promise((resolveProbe) => {
    const server = createServer()
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolveProbe(result)
    }
    server.once('error', (error) => finish({ status: error.code === 'EADDRINUSE' ? 'occupied' : 'unchecked',
      code: error.code ?? 'ERROR', message: error.message }))
    server.listen({ port, host, exclusive: true }, () => {
      server.close((error) => finish(error === undefined || error === null
        ? { status: 'free' }
        : { status: 'unchecked', code: error.code ?? 'ERROR', message: error.message }))
    })
  })
}

async function checkPorts(port, hosts, probePort) {
  const checks = []
  for (const host of hosts) {
    const { status: reported, code, message } =
      (await Promise.resolve().then(() => probePort(port, host))
        .catch((error) => ({ status: 'unchecked', code: 'PROBE_ERROR', message: error.message }))) ?? {}
    const status = ['free', 'occupied', 'unchecked'].includes(reported) ? reported : 'unchecked'
    const check = { host, status }
    if (typeof code === 'string') check.code = code
    if (typeof message === 'string') check.message = message
    else if (status === 'unchecked') check.message = 'port probe returned an unknown status'
    checks.push(check)
  }
  const occupied = checks.filter((check) => check.status === 'occupied')
  const unchecked = checks.filter((check) => check.status === 'unchecked')
  if (occupied.length > 0) {
    fail('port-occupied',
      `visual harness port ${port} is occupied on loopback: ${occupied.map((check) => check.host).join(', ')}; ` +
        'both IPv4 and IPv6 loopback must be free',
      'stop the listener using the visual harness port, then rerun; this script never kills processes',
      { port, checks, occupied, unchecked })
  }
  if (unchecked.length > 0) {
    const detail = unchecked
      .map((check) => `${check.host}: ${check.code ?? 'UNKNOWN'}${check.message === undefined ? '' : ` (${check.message})`}`)
      .join('; ')
    fail('port-check-unavailable', `无法检查 (cannot check) visual harness port ${port} on loopback: ${detail}`,
      'verify loopback binding is permitted, then retry', { port, checks, occupied, unchecked })
  }
  return { ok: true, port, checks, occupied, unchecked }
}

// Linux exposes process identities and working directories independently of argv.
function verifyProcVisibility() {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
  const proc = mounts.filter((line) => line.split(' ')[4] === '/proc')
  if (proc.length !== 1 || proc[0].split(' ')[3] !== '/' || !proc[0].includes(' - proc ') || /hidepid=|subset=pid/.test(proc[0])) {
    throw new Error('incomplete process visibility')
  }
}

function linuxSnapshot() {
  verifyProcVisibility()
  const rows = []
  for (const directory of readdirSync('/proc')) {
    if (!/^\d+$/.test(directory)) continue
    const stat = readFileSync(join('/proc', directory, 'stat'), 'utf8')
    const end = stat.lastIndexOf(')')
    const fields = stat.slice(end + 2).trim().split(/\s+/)
    if (!stat.startsWith(directory + ' (') || end < 0 || !/^\d+$/.test(fields[19]) || !/^\d+$/.test(fields[1])) {
      throw new Error('incomplete process record')
    }
    rows.push({ pid: Number(directory), ppid: Number(fields[1]), comm: stat.slice(directory.length + 2, end),
      start: fields[19] })
  }
  return rows
}

function validProcessName(name) {
  return typeof name === 'string' && name !== '' && !/[\x00-\x1f\x7f]/.test(name)
}

function validProcessId(pid) {
  return Number.isSafeInteger(pid) && pid > 0
}

function processTable(rows, currentPid) {
  const table = new Map()
  for (const row of rows) {
    if (!validProcessId(row.pid) || table.has(row.pid) || (row.ppid !== 0 && !validProcessId(row.ppid)) ||
        !/^\d+$/.test(row.start) || !validProcessName(row.comm)) throw new Error('invalid process record')
    table.set(row.pid, row)
  }
  return { table, excluded: ancestorIds(table, currentPid) }
}

function ancestorIds(table, currentPid) {
  if (!table.has(currentPid)) throw new Error('missing current process')
  const excluded = new Set()
  for (let pid = currentPid; pid !== 0; pid = table.get(pid).ppid) {
    if (!table.has(pid) || excluded.has(pid)) throw new Error('incomplete ancestor chain')
    excluded.add(pid)
  }
  return excluded
}

function pathMatches(root, path) {
  return path === root || path.startsWith(root + sep)
}

function containsEmbeddedPath(path, roots, cwd) {
  if (isAbsolute(path)) return false
  if (roots.some((root) => path.includes(root))) return true
  if (cwd === undefined) return false
  return roots.some((root) => {
    const target = relative(cwd, root)
    return target !== '' && path.includes(' ' + target + sep)
  })
}

function argumentMatch(value, roots, cwd) {
  const option = /^-{1,2}[\w-]+=(.*)$/s.exec(value)
  const path = option?.[1] ?? value
  if (!path.includes(sep) && option === null) return false
  return matchPath(path, roots, cwd)
}

function matchPath(path, roots, cwd) {
  if (cwd === undefined && !isAbsolute(path)) return undefined
  const absolute = resolve(cwd, path)
  const canonical = canonicalPath(absolute)
  if (roots.some((root) => pathMatches(root, absolute) || pathMatches(root, canonical))) return true
  // Text embedding a path cannot establish which part was a pathname.
  return containsEmbeddedPath(path, roots, cwd) ? undefined : false
}

function completeArguments(bytes) {
  return Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_BUFFER && bytes.at(-1) === 0
}

function matchArguments(bytes, roots, cwd) {
  if (!completeArguments(bytes)) return undefined
  let unknown = false
  let offset = 0
  while (offset < bytes.length) {
    const end = bytes.indexOf(0, offset)
    const value = bytes.toString('utf8', offset, end)
    if (value.includes('\uFFFD')) unknown = true
    const match = argumentMatch(value, roots, cwd)
    if (match === true) return true
    if (match === undefined) unknown = true
    offset = end + 1
  }
  return unknown ? undefined : false
}

// Only this matcher reads the selected PID's argv. Raw bytes never leave it.
function matchCommand(pid, roots, cwd, read = readProcessArguments) {
  const bytes = read(pid)
  try {
    return matchArguments(bytes, roots, cwd)
  } finally {
    if (Buffer.isBuffer(bytes)) bytes.fill(0)
  }
}

function readProcessArguments(pid) {
  const fd = openSync('/proc/' + pid + '/cmdline', 'r')
  const chunks = []
  const chunk = Buffer.alloc(ARGUMENT_CHUNK_BYTES)
  try {
    let length = 0
    while (length <= MAX_BUFFER) {
      const count = readSync(fd, chunk, 0, chunk.length, null)
      if (count === 0) return Buffer.concat(chunks, length)
      chunks.push(Buffer.from(chunk.subarray(0, count)))
      length += count
    }
    return undefined
  } finally {
    chunk.fill(0)
    for (const part of chunks) part.fill(0)
    closeSync(fd)
  }
}

const linuxProcesses = {
  snapshot: linuxSnapshot,
  cwd: (pid) => readlinkSync('/proc/' + pid + '/cwd'),
  match: matchCommand,
}

function candidateCwd(source, pid) {
  try {
    const cwd = source.cwd(pid)
    if (validProcessName(cwd) && isAbsolute(cwd) && !cwd.endsWith(' (deleted)')) return cwd
  } catch {
    return undefined
  }
  return undefined
}

function inspectCandidate(source, row, roots) {
  const cwd = candidateCwd(source, row.pid)
  if (cwd !== undefined && roots.some((root) => pathMatches(root, resolve(cwd)))) return true
  try {
    const match = source.read ? matchCommand(row.pid, roots, cwd, source.read) : source.match(row.pid, roots, cwd)
    return match === true || cwd !== undefined ? match : undefined
  } catch {
    return undefined
  }
}

function changedProcesses(before, after) {
  for (const [pid, row] of after) {
    const previous = before.get(pid)
    if (!previous || previous.start !== row.start || previous.ppid !== row.ppid || previous.comm !== row.comm) return true
  }
  return false
}

function scanProcesses(source, currentPid, roots) {
  const { table, excluded } = processTable(source.snapshot(), currentPid)
  const matches = new Map()
  for (const [pid, row] of table) {
    if (!excluded.has(pid)) matches.set(pid, inspectCandidate(source, row, roots))
  }
  const after = processTable(source.snapshot(), currentPid).table
  if (changedProcesses(table, after)) return null
  const stray = []
  let unknown = false
  for (const [pid, result] of matches) {
    if (!after.has(pid)) continue
    if (result === true) stray.push({ pid, name: basename(table.get(pid).comm) })
    else if (result !== false) unknown = true
  }
  return { stray: stray.sort((a, b) => a.pid - b.pid), unknown }
}

function canInspectLocally(currentPid, legacyQuery) {
  return process.platform === 'linux' && legacyQuery === undefined && currentPid === process.pid
}

/** Check a stable process snapshot. Only PID and program name leave the matcher. */
export function findResidualProcesses({ worktree, currentPid = process.pid, source, runCommand: legacyQuery }) {
  const root = canonicalPath(worktree)
  const unavailable = { ok: false, checked: false, stray: [], error: { code: 'process-check-unavailable',
    message: '无法检查 (cannot check) residual processes for ' + root,
    hint: 'verify Linux process visibility and access to candidate working directories and arguments' } }
  if (source === undefined && !canInspectLocally(currentPid, legacyQuery)) {
    return unavailable
  }
  const reader = source ?? linuxProcesses
  const roots = [...new Set([root, resolve(worktree)])]
  let scan
  try {
    scan = scanProcesses(reader, currentPid, roots) ?? scanProcesses(reader, currentPid, roots)
  } catch {
    return unavailable
  }
  return processScanResult(scan, root, unavailable)
}

function processScanResult(scan, root, unavailable) {
  if (!scan || (!scan.stray.length && scan.unknown)) return unavailable
  if (!scan.stray.length) return { ok: true, checked: true, stray: [] }
  const listing = scan.stray.map((entry) => 'pid ' + entry.pid + ' (' + entry.name + ')').join(', ')
  return { ok: false, checked: !scan.unknown, stray: scan.stray, error: { code: 'residual-process',
    message: 'worktree ' + root + ' still has process(es) using it: ' + listing,
    hint: 'stop them manually, then rerun; this script never kills processes' } }
}

function describeProcesses(stray) {
  const seen = new Set()
  return stray.map(({ pid, name }) => {
    if (!validProcessId(pid) || seen.has(pid) || !validProcessName(name) || basename(name) !== name) {
      throw new Error('invalid process')
    }
    seen.add(pid)
    return 'pid ' + pid + ' (' + name + ')'
  })
}

function isResidualResult(result) {
  return result.ok === false && result.error?.code === 'residual-process' && result.stray.length > 0
}

function validateProcessResult(result) {
  if (!Array.isArray(result?.stray) || typeof result.checked !== 'boolean') throw new Error('incomplete process inspection')
  if (result.ok === true && result.checked && !result.stray.length) {
    return { ok: true, checked: true, stray: [] }
  }
  if (isResidualResult(result)) {
    const listing = describeProcesses(result.stray)
    fail('residual-process', 'worktree still has process(es) using it: ' + listing.join(', '),
      'stop them manually, then rerun; this script never kills processes',
      { checked: result.checked, stray: result.stray.map(({ pid, name }) => ({ pid, name })) })
  }
  throw new Error('incomplete process inspection')
}

function processFailure(error, worktree) {
  if (error instanceof PrepareError && error.code === 'residual-process') return error
  return new PrepareError('process-check-unavailable', '无法检查 (cannot check) residual processes for ' + worktree,
    'verify Linux process visibility and candidate access, then retry', { checked: false, stray: [] })
}

async function checkPortsAndProcesses(worktree, options) {
  const port = options.port ?? VISUAL_HARNESS_PORT
  const probePort = options.probePort ?? defaultProbePort
  const inspectProcesses = options.inspectProcesses ?? findResidualProcesses
  const currentPid = options.currentPid ?? process.pid
  let portResult
  try {
    portResult = await checkPorts(port, PORT_HOSTS, probePort)
  } catch (error) {
    const ports = { ok: false, error: { code: error.code, message: error.message, hint: error.hint ?? '' }, ...error.data }
    const processes = { ok: false, checked: false, skipped: true, stray: [],
      error: { code: 'skipped',
        message: 'residual processes were not checked after the port check failed', hint: '' } }
    Object.assign(error, { component: 'ports', port: ports, processes, data: { port: ports, processes } })
    throw error
  }
  try {
    const processResult = validateProcessResult(await inspectProcesses({ worktree, currentPid }))
    return { ok: true, port: portResult, processes: processResult }
  } catch (error) {
    const wrapped = processFailure(error, worktree)
    const result = { ok: false, checked: wrapped.checked, stray: wrapped.stray,
      error: { code: wrapped.code, message: wrapped.message, hint: wrapped.hint } }
    wrapped.component = 'processes'
    Object.assign(wrapped, { port: portResult, processes: result, data: { port: portResult, processes: result } })
    throw wrapped
  }
}

/** Convert a thrown PrepareError into the structured failure result for the first failing step. */
function prepareFailure(state, step, error) {
  const errorInfo = { code: error.code, message: error.message, hint: error.hint ?? '' }
  const component = error.component === undefined ? {} : { component: error.component }
  if (step !== 'validation') state.steps[step] = { ok: false, ...component, error: errorInfo, ...(error.data ?? {}) }
  return { ok: false, ...state, failure: { step, ...component, ...errorInfo } }
}

/** Prepare one linked worktree and return structured step results; options may inject npm/port/process seams. */
export async function prepareWorktree(options = {}) {
  const requestedWorktree = options.worktree ?? process.cwd()
  const state = { worktree: resolve(requestedWorktree), main: options.main === undefined ? null : resolve(options.main), steps: {} }
  let step = 'validation'
  try {
    const target = validateTarget({ worktree: requestedWorktree, main: options.main })
    Object.assign(state, target)
    if (options.inspectProcesses === undefined && process.platform !== 'linux') {
      fail('process-check-unavailable', '无法检查 (cannot check) process arguments on ' + process.platform,
        'use a Linux environment with full /proc visibility before preparing the worktree')
    }
    step = 'dependencies'
    state.steps.dependencies = checkDependencies({ worktree: target.worktree, main: target.main,
      runNpmLs: options.runNpmLs ?? (({ cwd }) => runCommand('npm', ['ls', '--depth=0', '--json'], { cwd })) })
    step = 'screenshots'
    state.steps.screenshots = syncScreenshots({ worktree: target.worktree, main: target.main }, options)
    step = 'portsAndProcesses'
    state.steps.portsAndProcesses = await checkPortsAndProcesses(target.worktree, options)
    return { ok: true, worktree: target.worktree, main: target.main, steps: state.steps, failure: null }
  } catch (error) {
    if (!(error instanceof PrepareError)) throw error
    return prepareFailure(state, step, error)
  }
}

function stepDetail(key, step) {
  if (key === 'dependencies') {
    const link = step.action === 'linked' ? `linked node_modules -> ${step.target}`
      : step.action === 'unchanged' ? `kept node_modules symlink -> ${step.target}`
        : 'kept existing node_modules directory'
    return `${link}; npm ls passed${step.extraneousCount > 0 ? ` (${step.extraneousCount} extraneous ignored)` : ''}`
  }
  if (key === 'screenshots') return `added ${step.added}, updated ${step.updated}, ` +
    `unchanged ${step.unchanged}, extra kept ${step.extraCount}`
  return `${step.port.checks.map((check) => `${check.host}:${step.port.port} free`).join(', ')}; no residual processes`
}

function reportResult(result, io) {
  const steps = result.steps ?? {}
  const order = [['dependencies', 'dependencies'], ['screenshots', 'screenshots'], ['portsAndProcesses', 'ports and processes']]
  order.forEach(([key, label], position) => {
    const step = steps[key]
    if (step !== undefined) io.log(`[${position + 1}/3] ${label}: ${step.ok ? stepDetail(key, step) : 'FAIL'}`)
  })
  if (result.ok) io.log(`worktree prepared: ${result.worktree} (main checkout ${result.main})`)
  else if (result.failure) {
    io.error(`FAIL worktree-prepare [${result.failure.step}]: ${result.failure.message}`)
    if (result.failure.hint !== '') io.error(`hint: ${result.failure.hint}`)
  }
  return result
}

/** CLI entry point; returns structured result, or null for help. */
export async function main(argv = process.argv.slice(2), io = cliSinks(), prepare = prepareWorktree) {
  const parsed = parseArgs({ args: argv,
    options: { worktree: { type: 'string' }, main: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    strict: true, allowPositionals: false })
  if (parsed.values.help) { io.log(USAGE); return null }
  const result = await prepare({ worktree: parsed.values.worktree ?? process.cwd(), main: parsed.values.main })
  reportResult(result, io)
  if (!result.ok) process.exitCode = 1
  return result
}

runScript(import.meta.url, () => main(), 'worktree-prepare')
