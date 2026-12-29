#!/usr/bin/env node
/** Prepare one linked git worktree for local development; stops at the first failing step.
 * Never deletes node_modules content, extra baselines, follows destination symlinks, or kills a process. */
import { spawnSync } from 'node:child_process'
import {
  chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync,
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
const MAX_PROBLEM_LENGTH = 160
const MAX_BUFFER = 16 * 1024 * 1024
const PATH_CHARACTER = /[A-Za-z0-9._-]/
const NPM_HINT = 'fix package installation in the worktree or main checkout, then rerun; extraneous packages alone are allowed'
const WT_HINT = 'pass an existing linked worktree directory with --worktree'
const MAIN_HINT = 'pass the main checkout of the same repository with --main <path>'
const USAGE =
  'Usage: node scripts/dev/worktree-prepare.mjs [--worktree <path>] [--main <path>] [--help]\n' +
  'Defaults: --worktree is the current directory; --main is the primary checkout from git worktree list.\n' +
  'Steps: link node_modules and verify npm ls; sync tests/visual/__screenshots__ without deleting extras ' +
  `or following symlinks; check loopback port ${VISUAL_HARNESS_PORT} and stray processes. Never kills processes.`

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
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER, ...options })
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '',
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

function parseNpmJson(raw) {
  if (raw === null || typeof raw !== 'object') dependencyUnverified('npm ls returned no command result')
  if (raw.error !== undefined) {
    dependencyUnverified(`npm ls could not run (${raw.error.message})`,
      'verify npm is executable and node_modules is installed in the main checkout')
  }
  let report
  try {
    report = JSON.parse(String(raw.stdout ?? ''))
  } catch {
    const detail = firstLine(raw.stderr)
    dependencyUnverified(`npm ls did not return JSON${detail === '' ? '' : ` (${detail})`}`)
  }
  if (Object(report) !== report || Array.isArray(report)) dependencyUnverified('npm ls JSON is not an object')
  return report
}

function noteNpmProblem(buckets, problem) {
  if (typeof problem !== 'string') return
  const match = /^(missing|invalid|extraneous):\s*((?:@[^/]+\/)?[^@\s,]+)/.exec(problem)
  if (match === null) buckets.other.add(problem)
  else buckets[match[1]].add(match[2])
}

function collectDependencyProblems(buckets, name, info) {
  if (info === null || typeof info !== 'object') return
  if (info.extraneous === true) buckets.extraneous.add(name)
  if (info.missing === true) buckets.missing.add(name)
  if (typeof info.invalid === 'string' || info.invalid === true) buckets.invalid.add(name)
  for (const problem of Array.isArray(info.problems) ? info.problems : []) noteNpmProblem(buckets, problem)
}

function collectNpmProblems(report) {
  const buckets = { missing: new Set(), invalid: new Set(), other: new Set(), extraneous: new Set() }
  const deps = report.dependencies !== null && typeof report.dependencies === 'object' ? Object.entries(report.dependencies) : []
  for (const [name, info] of deps) collectDependencyProblems(buckets, name, info)
  for (const problem of Array.isArray(report.problems) ? report.problems : []) noteNpmProblem(buckets, problem)
  return buckets
}

function npmProblemDetails(problems, maxReported) {
  const details = []
  if (problems.missing.size > 0) details.push(`missing (${problems.missing.size}): ${boundedList(problems.missing, maxReported)}`)
  if (problems.invalid.size > 0) details.push(`invalid (${problems.invalid.size}): ${boundedList(problems.invalid, maxReported)}`)
  if (problems.other.size > 0) {
    const text = [...problems.other]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, maxReported)
      .map((problem) => (problem.length > MAX_PROBLEM_LENGTH ? `${problem.slice(0, MAX_PROBLEM_LENGTH)}…` : problem))
      .join('; ')
    details.push(`other (${problems.other.size}): ${text}`)
  }
  return details
}

function parseNpmReport(raw, maxReported) {
  const report = parseNpmJson(raw)
  const problems = collectNpmProblems(report)
  if (problems.missing.size === 0 && problems.invalid.size === 0 && problems.other.size === 0) {
    if (problems.extraneous.size > 0 || raw.status === 0) return problems.extraneous.size
    const summary = report.error?.summary
    problems.other.add(typeof summary === 'string' && summary !== '' ? summary : `npm ls exited with status ${String(raw.status)}`)
  }
  fail('dependencies-problems', `dependency check failed: ${npmProblemDetails(problems, maxReported).join('; ')}`, NPM_HINT, {
    missing: [...problems.missing].sort((a, b) => a.localeCompare(b)).slice(0, maxReported), missingCount: problems.missing.size,
    invalid: [...problems.invalid].sort((a, b) => a.localeCompare(b)).slice(0, maxReported), invalidCount: problems.invalid.size,
    otherCount: problems.other.size, extraneousCount: problems.extraneous.size,
  })
}

function checkDependencies({ worktree, main, runNpmLs }) {
  const linkPath = join(worktree, 'node_modules')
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
  const entry = lstatOrFail(linkPath, 'node-modules-inspect-failed',
    'check permissions on the worktree, then rerun', { linkPath, target: targetPath })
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
  } else if (entry.isDirectory()) action = 'kept-directory'
  else {
    fail('node-modules-not-managed', `node_modules is neither a directory nor a symlink: ${linkPath}`,
      'inspect and remove the file manually, then rerun; this script never overwrites node_modules', linkData)
  }
  const raw = attempt(() => runNpmLs({ cwd: worktree }), (error) => dependencyUnverified(
    `npm ls failed to start (${error.message})`,
    'verify npm is executable and node_modules is installed in the main checkout', { action, ...linkData }))
  const parsed = parseNpmLsOutput(raw)
  if (!parsed.ok) fail(parsed.error.code, parsed.error.message, parsed.error.hint, { action, ...linkData, ...parsed.error, ...parsed })
  return { ok: true, action, ...linkData, extraneousCount: parsed.extraneousCount }
}

function listBaselineFiles(source) {
  const sourceStat = attempt(() => lstatSync(source), (error) => {
    if (error.code === 'ENOENT') {
      fail('screenshots-missing', `visual baseline source is missing: ${source}`,
        'run npm run dev:visual-update in the main checkout, then rerun')
    }
    fail('screenshots-inspect-failed', `cannot inspect visual baseline source ${source}: ${error.message}`,
      'check permissions on the main checkout, then rerun')
  })
  if (sourceStat.isSymbolicLink()) {
    fail('screenshots-source-symlink', `visual baseline source must not be a symlink: ${source}`,
      'replace the symlink with a real directory, then rerun')
  }
  if (!sourceStat.isDirectory()) {
    fail('screenshots-source-invalid', `visual baseline source is not a directory: ${source}`,
      'run npm run dev:visual-update in the main checkout, then rerun')
  }
  const entries = attempt(() => readdirSync(source, { recursive: true, withFileTypes: true }), (error) =>
    fail('screenshots-read-failed', `cannot read visual baseline directory ${source}: ${error.message}`,
      'check permissions on the main checkout, then rerun'))
  entries.sort((a, b) => join(a.parentPath, a.name).localeCompare(join(b.parentPath, b.name)))
  const files = new Map()
  for (const entry of entries) {
    const fullPath = join(entry.parentPath, entry.name)
    const relativePath = relative(source, fullPath).split(sep).join('/')
    const stat = lstatOrFail(fullPath, 'screenshots-inspect-failed', 'check permissions on the main checkout, then rerun')
    if (stat === null) fail('screenshots-inspect-failed', `baseline entry disappeared: ${fullPath}`, 'check the main checkout, then rerun')
    if (stat.isSymbolicLink()) {
      fail('screenshots-source-symlink', `visual baseline source contains a symlink: ${fullPath}`,
        'remove the symlink from the main checkout, then rerun')
    }
    if (stat.isDirectory()) continue
    if (!stat.isFile()) {
      fail('screenshots-source-invalid', `visual baseline source contains an unsupported entry: ${fullPath}`,
        'remove the entry from the main checkout, then rerun')
    }
    files.set(relativePath, { fullPath, mode: stat.mode })
  }
  if (files.size === 0) {
    fail('screenshots-empty', `visual baseline source is empty: ${source}`,
      'run npm run dev:visual-update in the main checkout, then rerun')
  }
  return files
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

function syncScreenshots({ worktree, main }) {
  const source = join(main, 'tests', 'visual', '__screenshots__')
  const destination = join(worktree, 'tests', 'visual', '__screenshots__')
  const files = listBaselineFiles(source)
  const counts = { added: 0, updated: 0, unchanged: 0 }
  let tempIndex = 0
  try {
    for (const [relativePath, file] of files) {
      const target = join(destination, ...relativePath.split('/'))
      const existing = prepareDestination(worktree, target)
      const content = readFileSync(file.fullPath)
      if (existing !== null && readFileSync(target).equals(content)) {
        counts.unchanged += 1
        continue
      }
      const temporary = join(dirname(target), `.worktree-prepare-${process.pid}-${tempIndex++}.tmp`)
      attempt(
        () => {
          writeFileSync(temporary, content, { flag: 'wx' })
          chmodSync(temporary, file.mode & 0o777)
          renameSync(temporary, target)
        },
        (error) => {
          attempt(() => unlinkSync(temporary), () => {})
          fail('screenshots-write-failed',
            `failed to sync visual baselines into ${destination}: ${error.message}`,
            'check destination permissions and disk space, then rerun; completed files are already atomic',
            { source, destination, ...counts })
        },
      )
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

function parsePidValues(stdout, pattern, mapLine) {
  const values = new Map()
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const match = pattern.exec(line)
    if (match !== null) {
      const entry = mapLine(match)
      values.set(entry.pid, entry.value)
    }
  }
  return values
}

function parseProcessTable(stdout) {
  const table = parsePidValues(stdout, /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/, (match) => ({
    pid: Number(match[1]), value: { pid: Number(match[1]), ppid: Number(match[2]), name: basename(match[3].trim()) } }))
  return table.size === 0 ? null : table
}

const parseProcessArguments = (stdout) =>
  parsePidValues(stdout, /^\s*(\d+)\s*(.*)$/, (match) => ({ pid: Number(match[1]), value: match[2] }))

function parseLsofCwds(stdout) {
  const cwds = new Map()
  let currentPid = null
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith('p')) {
      const pid = Number(line.slice(1))
      currentPid = Number.isInteger(pid) ? pid : null
    } else if (line.startsWith('n') && currentPid !== null) cwds.set(currentPid, line.slice(1))
  }
  return cwds
}

function collectAncestors(table, currentPid) {
  const excluded = new Set()
  for (let pid = currentPid; pid !== undefined && pid !== null && !excluded.has(pid);) {
    excluded.add(pid)
    const entry = table.get(pid)
    if (entry === undefined || entry.ppid === 0 || entry.ppid === pid) break
    pid = entry.ppid
  }
  return excluded
}

function isPathInside(root, candidate) {
  const canonicalRoot = canonicalPath(root)
  const canonicalCandidate = canonicalPath(candidate)
  return canonicalCandidate === canonicalRoot || canonicalCandidate.startsWith(`${canonicalRoot}${sep}`)
}

function argumentsMentionPath(args, root) {
  if (args === '' || root === '') return false
  for (let start = 0; start <= args.length; ) {
    const index = args.indexOf(root, start)
    if (index < 0) return false
    const before = index === 0 ? '' : args[index - 1]
    const after = args[index + root.length] ?? ''
    if (!PATH_CHARACTER.test(before) && !PATH_CHARACTER.test(after)) return true
    start = index + 1
  }
  return false
}

function commandFailureReason(result) {
  if (result === null || typeof result !== 'object') return 'no result'
  if (result.error !== undefined) return result.error.message
  if (result.status !== 0) {
    const detail = firstLine(result.stderr)
    return `status ${String(result.status)}${detail === '' ? '' : ` (${detail})`}`
  }
  return null
}

function matchWorktreeProcesses({ table, currentPid, root, worktree, cwds, argumentsByPid }) {
  const excluded = collectAncestors(table, currentPid)
  const roots = [...new Set([root, resolve(worktree)])]
  const stray = []
  for (const [pid, entry] of table) {
    if (excluded.has(pid)) continue
    const cwd = cwds.get(pid)
    const cwdMatches = cwd !== undefined && isPathInside(root, cwd)
    const argsMatches = roots.some((pathRoot) => argumentsMentionPath(argumentsByPid.get(pid) ?? '', pathRoot))
    if (cwdMatches || argsMatches) stray.push({ pid, name: entry.name })
  }
  return stray.sort((a, b) => a.pid - b.pid)
}

/** Find processes whose cwd or command-line path points at the worktree; returns `{ok,checked,stray,error?}` and never signals. */
export function findResidualProcesses({ worktree, currentPid = process.pid, runCommand: execute = runCommand }) {
  const root = canonicalPath(worktree)
  const psTableResult = execute('ps', ['-axo', 'pid=,ppid=,comm='])
  const psArgsResult = execute('ps', ['-axo', 'pid=,args='])
  const lsofResult = execute('lsof', ['-nP', '-a', '-d', 'cwd', '-Fn'])
  const issues = [['ps process table', psTableResult], ['ps arguments', psArgsResult], ['lsof cwd', lsofResult]]
    .map(([label, result]) => [label, commandFailureReason(result)])
    .filter(([, issue]) => issue !== null).map(([label, issue]) => `${label} (${issue})`)
  const unavailable = (detail, hint) => ({ ok: false, checked: false, stray: [],
    error: { code: 'process-check-unavailable',
      message: `无法检查 (cannot check) residual processes for ${root}: ${detail}`, hint } })
  if (issues.length > 0) return unavailable(issues.join('; '), 'verify ps and lsof are executable and can inspect processes, then retry')
  const table = parseProcessTable(psTableResult.stdout)
  if (table === null) return unavailable('ps returned no process rows', 'verify ps can list processes, then retry')
  const argumentsByPid = parseProcessArguments(psArgsResult.stdout)
  if (argumentsByPid.size === 0) return unavailable('ps returned no arguments', 'verify ps can list processes, then retry')
  const cwds = parseLsofCwds(lsofResult.stdout)
  if (cwds.size === 0) return unavailable('lsof returned no working directories', 'verify lsof can inspect processes, then retry')
  const stray = matchWorktreeProcesses({ table, currentPid, root, worktree, cwds, argumentsByPid })
  if (stray.length > 0) {
    const listing = stray.map((entry) => `pid ${entry.pid} (${entry.name})`).join(', ')
    return { ok: false, checked: true, stray,
      error: { code: 'residual-process',
        message: `worktree ${root} still has process(es) using it: ${listing}`,
        hint: 'stop them manually, then rerun; this script never kills processes' } }
  }
  return { ok: true, checked: true, stray: [] }
}

function processResultFor(error, worktree) {
  const wrapped = error instanceof PrepareError
    ? error
    : new PrepareError('process-check-unavailable',
      `无法检查 (cannot check) residual processes for ${worktree}: ${error.message}`,
      'verify ps and lsof are executable and can inspect processes, then retry', { checked: false, stray: [] })
  return { wrapped,
    result: { ok: false, checked: wrapped.checked ?? false, stray: wrapped.stray ?? [],
      error: { code: wrapped.code, message: wrapped.message, hint: wrapped.hint ?? '' } } }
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
    const processResult = await inspectProcesses({ worktree, currentPid })
    const { ok = true, checked = false, stray = [],
      error: { code = 'process-check-unavailable',
        message = `无法检查 (cannot check) residual processes for ${worktree}`,
        hint = 'verify ps and lsof are executable and can inspect processes, then retry' } = {} } = processResult
    if (!ok) fail(code, message, hint, { checked, stray })
    return { ok: true, port: portResult, processes: processResult }
  } catch (error) {
    const { wrapped, result } = processResultFor(error, worktree)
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
    step = 'dependencies'
    state.steps.dependencies = checkDependencies({ worktree: target.worktree, main: target.main,
      runNpmLs: options.runNpmLs ?? (({ cwd }) => runCommand('npm', ['ls', '--depth=0', '--json'], { cwd })) })
    step = 'screenshots'
    state.steps.screenshots = syncScreenshots({ worktree: target.worktree, main: target.main })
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
