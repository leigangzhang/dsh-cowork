#!/usr/bin/env node
/**
 * Mutation Nightly runner commands.
 *
 * Plan, shards, and collect keep their YAML to triggers, permissions, needs,
 * if expressions, and script calls. This module owns cache sync orchestration,
 * peer staging and plan delivery, shard execution/meta, ledger merge/floors/
 * drift gates, cache publication, the nightly summary, and the issue
 * lifecycle. The plan, shard, and collect semantics are unchanged from the
 * inline shell version.
 *
 * Variables: HEAVY_REPO_PATH (mac-mini checkout), PEER_HOST (SSH peer),
 * SHARDS (6 slices). Inputs: repo_path overrides HEAVY_REPO_PATH for dispatch.
 * Token: github.token for issue writes and the baseline branch push.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { shardStatuses, renderShardStatus } from '../evidence/mutation-cache.mjs'
import { mutationGateProblems, readMutationBaseline } from '../evidence/mutation/baseline.mjs'
import { reportNightly } from './nightly-issue.mjs'
import {
  renderMutationCollectSummary,
  renderMutationPlanSummary,
  renderMutationShardSummary,
  writeJobSummary,
} from './job-summary.mjs'
import {
  MUTATION_CACHE_ROOT,
  MUTATION_STAGE_REPO,
  checkedRun,
  configureNpmCache,
  copyStagedWorktree,
  parseStepOutcomes,
  runCli,
  runRaw,
  verifyNodeVersion,
} from './nightly-common.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const RUN_RETENTION_MS = 30 * DAY_MS
const FAIL_LINE_PREFIX = 'FAIL test:mutation'
const REASON_LIMIT = 300
const TAIL_LINES = 40
const TAIL_MAX_BYTES = 64 * 1024
const TAIL_LINE_MAX = 2000
const DEFAULT_SHARDS = 6

const COLLECT_STEP_LABELS = Object.freeze({
  bootstrap: 'Checkout run scripts',
  copy: 'Checkout staged worktree',
  node: 'Prepare Node version',
  npm_cache: 'Prepare npm cache',
  install: 'Install dependencies',
  paths: 'Prepare run paths',
  sync: 'Prepare post-run peer cache',
  collect: 'Download shard ledgers',
  report: 'Prepare shard status',
  merge: 'Prepare merged ledger',
  floors: 'Require mutation floors',
  drift: 'Require cache match',
  publish: 'Upload mutation baseline',
  summary: 'Prepare job summary',
  issue: 'Prepare nightly issue',
  fail: 'Require nightly success',
})

/** Steps tolerated as a degraded night or used only for reporting. */
const ISSUE_IGNORED_STEPS = Object.freeze(['sync', 'summary', 'issue', 'fail'])

const PLAN_STEP_LABELS = Object.freeze({
  paths: 'Prepare run paths',
  stage: 'Prepare run worktree',
  peer: 'Prepare peer worktree',
  copy: 'Checkout staged worktree',
  node: 'Prepare Node version',
  npm_cache: 'Prepare npm cache',
  install: 'Install dependencies',
  deadline: 'Prepare night deadline',
  sync: 'Prepare peer cache',
  snapshot: 'Prepare cache snapshot',
  plan: 'Prepare shard plan',
  deliver: 'Prepare peer plan',
})

const PLAN_TOLERATED_STEPS = Object.freeze(['peer', 'sync', 'deliver'])

const SHARD_STEP_LABELS = Object.freeze({
  copy: 'Checkout staged worktree',
  node: 'Prepare Node version',
  npm_cache: 'Prepare npm cache',
  install: 'Install dependencies',
  run: 'Run mutation lane',
  require: 'Require shard ledger',
})

/** The home directory used for machine-local cache paths. */
function homeOf(environment) {
  return environment.HOME ?? homedir()
}

/** The Actions per-run temp directory. */
function runnerTempOf(environment) {
  return environment.RUNNER_TEMP ?? ''
}

/** Read one environment value with a fallback; keeps callers branch-free. */
function envOr(environment, name, fallback = null) {
  return environment[name] ?? fallback
}

/** The job workspace when Actions provides one. */
function workspaceOf(environment) {
  return environment.GITHUB_WORKSPACE ?? process.cwd()
}

/** The runner label list when both peer staging and plan delivery succeeded. */
const READY_RUNS_ON = '["self-hosted","mutation"]'

/** The nightly run drop directory for one GitHub run. */
function runDirOf(environment, home = homeOf(environment)) {
  return join(home, MUTATION_CACHE_ROOT, 'nightly', String(environment.GITHUB_RUN_ID ?? ''))
}

/** The staged worktree path on the local machine. */
function stageOf(home) {
  return join(home, MUTATION_STAGE_REPO)
}

/** Append key=value lines to GITHUB_OUTPUT. */
function writeOutputs(environment, outputs) {
  const target = environment.GITHUB_OUTPUT
  if (typeof target !== 'string' || target === '') throw new Error('GITHUB_OUTPUT is not set')
  appendFileSync(target, Object.entries(outputs).map(([key, value]) => `${key}=${String(value)}\n`).join(''), 'utf8')
}

/** Read one `--name value` CLI option. */
function optionValue(args, name, fallback = null) {
  const index = args.indexOf(name)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined) throw new Error(`${name} needs a value`)
  return value
}

/** Read one JSON file, returning null when absent or malformed. */
function readJsonOrNull(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Last N lines of one file, read from a bounded tail window, or the empty string. */
function tailOfFile(path, lines = TAIL_LINES) {
  let fd
  try {
    fd = openSync(path, 'r')
    const { size } = fstatSync(fd)
    const start = Math.max(0, size - TAIL_MAX_BYTES)
    const length = size - start
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset)
      if (read <= 0) break
      offset += read
    }
    const parts = buffer.toString('utf8', 0, offset).split('\n')
    if (start > 0 && parts.length > 0) parts.shift()
    return parts.join('\n').trimEnd().split('\n').slice(-lines).join('\n')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/**
 * Append streamed child output to a bounded tail buffer.
 *
 * @param {{maxLines?: number, maxBytes?: number, maxLine?: number}} [limits] Tail bounds.
 * @returns {{push: (chunk: Buffer|string) => void, text: () => string}} Streaming tail.
 */
export function createTailBuffer({ maxLines = TAIL_LINES, maxBytes = TAIL_MAX_BYTES, maxLine = TAIL_LINE_MAX } = {}) {
  const lines = []
  let bytes = 0
  let partial = ''
  const append = (line) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line
    const bounded = clean.length > maxLine ? clean.slice(0, maxLine) : clean
    lines.push(bounded)
    bytes += Buffer.byteLength(bounded, 'utf8') + 1
    while (lines.length > maxLines || (bytes > maxBytes && lines.length > 1)) {
      const removed = lines.shift()
      bytes -= Buffer.byteLength(removed, 'utf8') + 1
    }
  }
  return {
    push(chunk) {
      const text = partial + chunk.toString()
      const parts = text.split('\n')
      partial = parts.pop() ?? ''
      if (partial.length > maxLine) partial = partial.slice(0, maxLine)
      for (const line of parts) append(line)
    },
    text() {
      const all = partial === '' ? lines : [...lines, partial.slice(0, maxLine)]
      return all.join('\n')
    },
  }
}

/** Emit one buffered check block with Actions group markers and a failure footer. */
function emitBufferedOutput(name, output, status, environment) {
  const text = String(output ?? '')
  const actions = environment.GITHUB_ACTIONS === 'true'
  if (actions) process.stdout.write(`::group::${name}\n`)
  if (text !== '') process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
  if (actions) process.stdout.write('::endgroup::\n')
  if (status !== 0 && text.trim() !== '') {
    process.stdout.write(`${text.trimEnd().split('\n').slice(-5).join('\n')}\n`)
  }
}

/** Remove per-run drop directories older than the 30-day retention window. */
function pruneRunDrops(parent, now = Date.now()) {
  let entries
  try {
    entries = readdirSync(parent, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = join(parent, entry.name)
    try {
      if (now - statSync(path).mtimeMs > RUN_RETENTION_MS) rmSync(path, { recursive: true, force: true })
    } catch {
      // A pruning race must not fail the plan that is about to run.
    }
  }
}

/**
 * Resolve the run drop path, create it, optionally prune old drops, and export it.
 *
 * @param {{environment?: NodeJS.ProcessEnv, prune?: boolean, home?: string}} [input] Path input.
 * @returns {string} Run drop directory.
 */
export function resolvePaths({ environment = process.env, prune = false, home = homeOf(environment) } = {}) {
  const runDir = runDirOf(environment, home)
  mkdirSync(runDir, { recursive: true })
  if (prune) pruneRunDrops(dirname(runDir))
  writeOutputs(environment, { run_dir: runDir })
  return runDir
}

/** Run git and return whether it succeeded. */
function gitOk(args, options) {
  return runRaw('git', args, options).status === 0
}

/** Whether the local checkout has the commit object. */
function hasCommit(repo, sha, options) {
  return gitOk(['-C', repo, 'cat-file', '-e', `${sha}^{commit}`], options)
}

/**
 * Stage the run worktree from the local checkout at the trigger commit.
 *
 * @param {{environment?: NodeJS.ProcessEnv, home?: string, cwd?: string, spawn?: typeof spawnSync}} [input] Stage input.
 * @returns {string} Staged worktree path.
 */
export function stageWorktree({ environment = process.env, home = homeOf(environment), cwd = process.cwd(), spawn = spawnSync } = {}) {
  const localRepo = String(environment.LOCAL_REPO ?? '').trim()
  if (localRepo === '') throw new Error('LOCAL_REPO is empty; set the HEAVY_REPO_PATH repository variable or pass repo_path')
  const sha = String(environment.GITHUB_SHA ?? '').trim()
  const options = { cwd, env: environment, spawn }
  if (!gitOk(['-C', localRepo, 'rev-parse', '--git-dir'], options)) throw new Error(`no local checkout at ${localRepo}`)
  if (!hasCommit(localRepo, sha, options)) {
    checkedRun('git', ['-C', localRepo, 'fetch', '--no-tags', 'origin', '+refs/heads/*:refs/remotes/origin/*'], options)
  }
  if (!hasCommit(localRepo, sha, options)) throw new Error(`${sha} is not in ${localRepo} after the fetch`)
  const stage = stageOf(home)
  if (!existsSync(join(stage, '.git'))) {
    mkdirSync(dirname(stage), { recursive: true })
    checkedRun('git', ['clone', '--no-hardlinks', '--quiet', localRepo, stage], options)
  }
  runRaw('git', ['-C', stage, 'fetch', '--no-tags', localRepo, '+refs/remotes/origin/*:refs/remotes/origin/*'], options)
  checkedRun('git', ['-C', stage, 'checkout', '--quiet', '--force', '--detach', sha], options)
  checkedRun('git', ['-C', stage, 'clean', '-ffdxq', '-e', 'node_modules', '-e', '.dsh-cowork'], options)
  const head = String(checkedRun('git', ['-C', stage, 'rev-parse', 'HEAD'], options).stdout).trim()
  if (head !== sha) throw new Error(`the staged worktree is not at ${sha}`)
  return stage
}

/** Copy the staged worktree onto the peer and prune old peer drops. */
export function stagePeer({ environment = process.env, home = homeOf(environment), spawn = spawnSync } = {}) {
  const peer = String(environment.PEER_HOST ?? '').trim()
  if (peer === '') throw new Error('PEER_HOST is not set')
  const stage = stageOf(home)
  checkedRun('ssh', [peer, `mkdir -p ${MUTATION_CACHE_ROOT}`], { env: environment, spawn })
  checkedRun('rsync', ['-a', '--delete', '--exclude', 'node_modules', '--exclude', '.dsh-cowork', `${stage}/`, `${peer}:${MUTATION_CACHE_ROOT}/repo/`], { env: environment, spawn })
  checkedRun('ssh', [peer, `find ${MUTATION_CACHE_ROOT}/nightly -mindepth 1 -maxdepth 1 -type d -mtime +30 -exec rm -rf {} + 2>/dev/null || true`], { env: environment, spawn })
}

/** Copy the staged worktree into the job workspace and verify its HEAD. */
export function copyWorktree({ environment = process.env, role = 'shards', home = homeOf(environment), spawn = spawnSync } = {}) {
  const stage = stageOf(home)
  const sha = String(environment.GITHUB_SHA ?? '').trim()
  const missingMessage = role === 'collect'
    ? `the run worktree is missing on this machine (${stage})`
    : `the run worktree did not reach this machine (${stage})`
  const mismatchMessage = role === 'plan'
    ? `the copied worktree is not at ${sha}`
    : `the staged worktree is not at ${sha}`
  copyStagedWorktree({
    workspace: environment.GITHUB_WORKSPACE ?? process.cwd(),
    stage,
    sha,
    missingMessage,
    mismatchMessage,
    env: environment,
    spawn,
  })
}

/**
 * The single absolute deadline for the night: the next local 05:45.
 *
 * @param {Date} [now] Current clock.
 * @returns {string} ISO timestamp.
 */
export function deadlineFrom(now = new Date()) {
  const deadline = new Date(now)
  deadline.setHours(5, 45, 0, 0)
  if (deadline <= now) deadline.setDate(deadline.getDate() + 1)
  return deadline.toISOString()
}

/** Resolve the night deadline and export it. */
export function resolveDeadlineCommand({ environment = process.env, now = new Date() } = {}) {
  const deadline = deadlineFrom(now)
  writeOutputs(environment, { deadline })
  return deadline
}

/** Build the shard plan from the previous merged ledger when present. */
export function buildPlan({ environment = process.env, home = homeOf(environment), runDir, cwd = process.cwd(), spawn = spawnSync } = {}) {
  const shards = String(environment.SHARDS ?? '6')
  const args = ['run', 'test:mutation', '--', 'plan', '--shards', shards, '--out', join(runDir, 'plan.json')]
  const previous = join(home, MUTATION_CACHE_ROOT, 'latest-ledger.json')
  if (existsSync(previous)) {
    args.push('--from', previous)
    console.log(`plan durations: ${previous}`)
  } else {
    console.log('plan durations: none yet; weighting by mutant count')
  }
  const result = spawn('npm', args, { cwd, env: environment, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`npm run test:mutation plan failed (exit ${String(result.status)})`)
}

/** SHA-256 of one file, lowercase hex. */
function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Deliver the shard plan to the peer and verify the remote hash. */
export function deliverPlan({ environment = process.env, home = homeOf(environment), runDir, spawn = spawnSync } = {}) {
  const peer = String(environment.PEER_HOST ?? '').trim()
  if (peer === '') throw new Error('PEER_HOST is not set')
  const runId = String(environment.GITHUB_RUN_ID ?? '')
  const plan = join(runDir, 'plan.json')
  if (!existsSync(plan) || statSync(plan).size === 0) throw new Error(`the shard plan is missing on this machine (${plan})`)
  const remote = `${MUTATION_CACHE_ROOT}/nightly/${runId}/plan.json`
  checkedRun('ssh', [peer, `mkdir -p ${MUTATION_CACHE_ROOT}/nightly/${runId}`], { env: environment, spawn })
  checkedRun('scp', ['-q', plan, `${peer}:${remote}`], { env: environment, spawn })
  const expected = sha256File(plan)
  const result = checkedRun('ssh', [peer, `shasum -a 256 ${remote}`], { env: environment, spawn })
  const actual = String(result.stdout).trim().split(/\s+/u)[0] ?? ''
  if (actual !== expected) throw new Error(`the peer plan hash does not match this machine's plan (${peer}:${remote})`)
  console.log(`plan delivered to ${peer}:${remote} (sha256 ${actual})`)
}

/** Which runner labels the shards job may use given peer readiness. */
export function shardRunsOn({ peerOutcome = '', deliverOutcome = '' } = {}) {
  return peerOutcome === 'success' && deliverOutcome === 'success'
    ? '["self-hosted","mutation"]'
    : '["self-hosted","mutation","heavy"]'
}

/** Build the plan summary model from the workflow environment. */
function planSummaryModel(environment, runsOn, runDir) {
  return {
    event: envOr(environment, 'GITHUB_EVENT_NAME', 'schedule'),
    head: envOr(environment, 'GITHUB_SHA'),
    runId: envOr(environment, 'GITHUB_RUN_ID'),
    deadline: envOr(environment, 'DEADLINE'),
    peerHost: envOr(environment, 'PEER_HOST'),
    localRepo: envOr(environment, 'LOCAL_REPO'),
    shards: envOr(environment, 'SHARDS', '6'),
    steps: parseStepOutcomes(environment.STEP_OUTCOMES),
    labels: PLAN_STEP_LABELS,
    tolerated: PLAN_TOLERATED_STEPS,
    runsOn,
    shardPlan: readJsonOrNull(join(runDir, 'plan.json')),
    jobStatus: envOr(environment, 'JOB_STATUS', 'success'),
  }
}

/** Write the plan outputs, warn on an unready peer, and write the job summary. */
export function summarizePlan({ environment = process.env, home = homeOf(environment), runDir = resolveExistingRunDir(environment, home) } = {}) {
  const runsOn = shardRunsOn({ peerOutcome: environment.PEER_OUTCOME, deliverOutcome: environment.DELIVER_OUTCOME })
  writeOutputs(environment, { shards_runs_on: runsOn })
  if (runsOn !== READY_RUNS_ON) {
    console.error(`::warning::the peer is not ready for shards (worktree: ${String(environment.PEER_OUTCOME ?? '')}, plan: ${String(environment.DELIVER_OUTCOME ?? '')}); scheduling every shard on mac-mini`)
  }
  writeJobSummary(renderMutationPlanSummary(planSummaryModel(environment, runsOn, runDir)), { environment })
}

/** The line tracking helper for streamed child output. */
function lineCollector() {
  let remainder = ''
  let lastFail = ''
  return {
    push(chunk) {
      const text = remainder + chunk.toString()
      const lines = text.split('\n')
      remainder = lines.pop() ?? ''
      if (remainder.length > TAIL_LINE_MAX) remainder = remainder.slice(0, TAIL_LINE_MAX)
      for (const line of lines) {
        const clean = line.replace(/\r$/u, '')
        if (clean.startsWith(FAIL_LINE_PREFIX)) lastFail = clean
      }
    },
    failLine() {
      return lastFail
    },
  }
}

/** Run one child, capture its output to the shard log, and print one buffered block. */
function runTee({ command, args, cwd, env, logPath }) {
  return new Promise((resolve, reject) => {
    const log = createWriteStream(logPath, { flags: 'w' })
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdoutLines = lineCollector()
    const stderrLines = lineCollector()
    const tail = createTailBuffer()
    const capture = (collector) => (chunk) => {
      collector.push(chunk)
      tail.push(chunk)
      log.write(chunk)
    }
    child.stdout.on('data', capture(stdoutLines))
    child.stderr.on('data', capture(stderrLines))
    child.on('error', (error) => {
      log.end()
      reject(error)
    })
    child.on('close', (code) => {
      log.end(() => {
        const status = typeof code === 'number' ? code : 1
        const output = tail.text()
        emitBufferedOutput('mutation shard', output, status, env)
        resolve({
          status,
          failLine: stderrLines.failLine() || stdoutLines.failLine(),
          logTail: output,
        })
      })
    })
  })
}

/** The failure reason recorded for a crashed shard. */
export function shardFailureReason({ code, log = '', runner = '' } = {}) {
  if (code === 0 || code === 3) return ''
  const lines = String(log).split('\n').filter((line) => line.startsWith(FAIL_LINE_PREFIX))
  const last = lines.at(-1)
  if (last !== undefined) return last.slice(0, REASON_LIMIT)
  return `shard exited with code ${String(code)}; see the shard log on ${String(runner)}`
}

/** The reason a shard reports when its plan did not arrive. */
export function missingPlanReason({ plan, delivery = 'unknown' } = {}) {
  return `the shard plan did not reach this runner (${String(plan)}); the plan job's peer delivery was ${String(delivery || 'unknown')}`
}

/** Write one shard metadata file. */
function writeShardMeta(runDir, { shard, code, deadline, environment, reason }) {
  const meta = {
    shard: Number(shard),
    exitCode: Number(code),
    deadline,
    head: String(environment.GITHUB_SHA ?? ''),
    runner: String(environment.RUNNER_NAME ?? ''),
    reason,
  }
  writeFileSync(join(runDir, `meta-${String(shard)}.json`), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}

/**
 * The npm arguments for one cold shard run.
 *
 * @param {{shard: string|number, shards: string|number, plan: string, deadline: string, json: string}} input Shard paths.
 * @returns {string[]} Arguments passed after `npm`.
 */
export function shardArgs({ shard, shards, plan, deadline, json }) {
  return [
    'run', 'test:mutation', '--',
    '--shard', `${String(shard)}/${String(shards)}`,
    '--plan', plan,
    '--no-cache-read',
    '--deadline-at', deadline,
    '--json', json,
  ]
}

/** Run one assigned shard cold, always writing meta and an exit output. */
export async function runShardCommand({ environment = process.env, home = homeOf(environment), shard, planDelivery = 'unknown', deadline, cwd = process.cwd(), spawn = spawnSync } = {}) {
  const runDir = runDirOf(environment, home)
  mkdirSync(runDir, { recursive: true })
  const plan = join(runDir, 'plan.json')
  const logPath = join(runDir, `shard-${String(shard)}.log`)
  const shards = String(environment.SHARDS ?? '6')
  let code = 1
  let reason = ''
  if (!existsSync(plan)) {
    reason = missingPlanReason({ plan, delivery: planDelivery })
    console.error(`::error::${reason}`)
  } else {
    const result = await runTee({
      command: 'npm',
      args: shardArgs({ shard, shards, plan, deadline, json: join(runDir, `shard-${String(shard)}.json`) }),
      cwd,
      env: environment,
      logPath,
    })
    code = result.status
    if (code !== 0 && code !== 3) {
      reason = shardFailureReason({ code, log: result.failLine || result.logTail, runner: environment.RUNNER_NAME ?? '' })
    }
  }
  writeShardMeta(runDir, { shard, code, deadline, environment, reason })
  writeOutputs(environment, { exit_code: String(code) })
  return code === 0 || code === 3 ? 0 : code
}

/** Copy the peer's per-run drop into the local run directory. */
export function collectLedgers({ environment = process.env, runDir, spawn = spawnSync } = {}) {
  const peer = String(environment.PEER_HOST ?? '')
  const result = runRaw('rsync', ['-a', '--ignore-existing', `${peer}:${MUTATION_CACHE_ROOT}/nightly/${String(environment.GITHUB_RUN_ID ?? '')}/`, `${runDir}/`], { env: environment, spawn })
  if (result.status !== 0) console.error("::warning::could not read the peer drop; using this machine's ledgers")
  let files = []
  try {
    files = readdirSync(runDir).sort()
  } catch {
    files = []
  }
  const preview = files.slice(0, 5).join(', ')
  console.log(`run drop: ${String(files.length)} file(s)${files.length === 0 ? '' : `: ${preview}${files.length > 5 ? ', ...' : ''}`}`)
  return 0
}

/** List shard ledger files in plan order. */
function shardLedgerFiles(runDir) {
  return readdirSync(runDir)
    .filter((name) => /^shard-\d+\.json$/u.test(name))
    .sort()
    .map((name) => join(runDir, name))
}

/** Run one child, capture its output to a runner log, and return the code. */
function captureLoggedCommand({ environment, command, args, cwd, logName, spawn = spawnSync, spawnOptions = {} } = {}) {
  const logPath = join(runnerTempOf(environment), logName)
  const result = spawn(command, args, { cwd, env: environment, encoding: 'utf8', ...spawnOptions })
  if (result.error !== undefined) throw result.error
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  mkdirSync(dirname(logPath), { recursive: true })
  writeFileSync(logPath, output, 'utf8')
  const code = typeof result.status === 'number' ? result.status : 1
  return { output, code }
}

/** Merge the shard ledgers and copy the merged ledger to the next-plan cache. */
export function mergeCommand({ environment = process.env, home = homeOf(environment), runDir, cwd = process.cwd(), spawn = spawnSync } = {}) {
  const merged = join(runDir, 'merged.json')
  const plan = join(runDir, 'plan.json')
  const shardFiles = shardLedgerFiles(runDir)
  if (shardFiles.length === 0) {
    console.log('no shard ledger reached collect')
    writeOutputs(environment, { exit_code: '1' })
    return 1
  }
  const { output, code } = captureLoggedCommand({
    environment,
    command: 'npm',
    args: ['run', 'test:mutation', '--', 'merge', '--plan', plan, '--json', merged, ...shardFiles],
    cwd,
    logName: 'merge.log',
    spawn,
    spawnOptions: { stdio: ['ignore', 'pipe', 'pipe'] },
  })
  emitBufferedOutput('mutation merge', output, code, environment)
  writeOutputs(environment, { exit_code: String(code) })
  if (code !== 0) return code
  copyFileSync(merged, join(home, MUTATION_CACHE_ROOT, 'latest-ledger.json'))
  return 0
}

/** Run one logged gate command (floors or drift) and return its exit code. */
function loggedCommand({ environment, command, args, cwd, logName, spawn = spawnSync } = {}) {
  const { output, code } = captureLoggedCommand({ environment, command, args, cwd, logName, spawn })
  emitBufferedOutput(logName.replace(/\.log$/u, ''), output, code, environment)
  return code
}

/** Publish the merged cache to the baseline branch via the publisher script. */
export function publishBaseline({ environment = process.env, home = homeOf(environment), runDir, cwd = process.cwd(), spawn = spawnSync } = {}) {
  const result = spawn(process.execPath, [
    'scripts/ci/publish-mutation-baseline.mjs',
    '--ledger', join(runDir, 'merged.json'),
    '--cache-dir', join(home, MUTATION_CACHE_ROOT),
    '--sha', String(environment.GITHUB_SHA ?? ''),
    '--run-id', String(environment.GITHUB_RUN_ID ?? ''),
  ], { cwd, env: environment, stdio: 'inherit' })
  if (result.error !== undefined) throw result.error
  return typeof result.status === 'number' ? result.status : 1
}

/** Render shard status with missing reasons when the run drop is readable. */
function shardReport(runDir, shards) {
  if (runDir === '' || !existsSync(runDir)) return { markdown: '', failures: [], statuses: [] }
  try {
    const statuses = shardStatuses({ runDir, shards: Number(shards) })
    return { ...renderShardStatus(statuses), statuses }
  } catch {
    return { markdown: '', failures: [], statuses: [] }
  }
}

/** The cache drift failure line, or null when the report shows zero drift. */
function driftFailure(runDir, environment) {
  const missing = `cache check: no drift report (${String(environment.DRIFT_OUTCOME || 'unknown')})`
  const path = join(runDir, 'drift.json')
  if (!existsSync(path)) return missing
  try {
    const drift = JSON.parse(readFileSync(path, 'utf8')).drift
    return String(drift) === '0' ? null : `cache drift: ${String(drift)} verdict(s) differ from the pre-run cache`
  } catch {
    return missing
  }
}

/** Merge, drift, and floors failures, ordered after the shard rows. */
function gateFailures(environment, runDir) {
  const mergeExit = String(environment.MERGE_EXIT ?? '')
  if (mergeExit !== '0') return [`merge: exit ${mergeExit === '' ? 'none' : mergeExit}`]
  const failures = [driftFailure(runDir, environment)].filter((failure) => failure !== null)
  if (environment.FLOORS_OUTCOME !== 'success') failures.push(`floors: ${String(environment.FLOORS_OUTCOME || 'unknown')}`)
  return failures
}

/** The ordered failure lines for the nightly issue and summary. */
function collectFailureLines(environment, runDir, report) {
  const failures = []
  if (environment.PLAN_RESULT !== 'success') failures.push(`plan job: ${String(environment.PLAN_RESULT ?? '')}`)
  failures.push(...report.failures)
  if (environment.SHARD_RESULT !== 'success') failures.push(`shard jobs: ${String(environment.SHARD_RESULT ?? '')}`)
  failures.push(...gateFailures(environment, runDir))
  if (environment.PUBLISH_OUTCOME !== 'success') failures.push(`baseline publish: ${String(environment.PUBLISH_OUTCOME ?? '')}`)
  return failures
}

/** The drift verdict count from drift.json, or null when unreadable. */
function driftCountOf(runDir) {
  const report = readJsonOrNull(join(runDir, 'drift.json'))
  if (report === null || report.drift === undefined) return null
  const value = Number(report.drift)
  return Number.isFinite(value) ? value : null
}

/** Read the folded log tails for merge, floors, and drift. */
function collectLogs(tempDir) {
  const logs = {}
  for (const name of ['merge', 'floors', 'drift']) {
    logs[name] = tailOfFile(join(tempDir, `${name}.log`))
  }
  return logs
}

/** List files in the run drop for the summary detail. */
function runDropFilesOf(runDir) {
  try {
    return readdirSync(runDir).sort()
  } catch {
    return []
  }
}

/** Build the collect summary model from the workflow environment and run drop. */
function collectSummaryModel({ environment, runDir, tempDir, report, failures }) {
  return {
    event: envOr(environment, 'GITHUB_EVENT_NAME', 'schedule'),
    head: envOr(environment, 'GITHUB_SHA'),
    runUrl: envOr(environment, 'RUN_URL'),
    peer: envOr(environment, 'PEER_HOST'),
    shards: envOr(environment, 'SHARDS', '6'),
    planResult: environment.PLAN_RESULT,
    planPeer: environment.PLAN_PEER,
    shardResult: environment.SHARD_RESULT,
    syncOutcome: environment.SYNC_OUTCOME,
    mergeExit: environment.MERGE_EXIT,
    floorsOutcome: environment.FLOORS_OUTCOME,
    driftOutcome: environment.DRIFT_OUTCOME,
    driftCount: driftCountOf(runDir),
    publishOutcome: environment.PUBLISH_OUTCOME,
    statuses: report.statuses,
    failures,
    shardMarkdown: report.markdown,
    logs: collectLogs(tempDir),
    runDropFiles: runDropFilesOf(runDir),
  }
}

/** Compose the nightly summary, write failure lines, and return the gate code. */
export function composeSummary({ environment = process.env, home = homeOf(environment) } = {}) {
  const runDir = String(environment.RUN_DIR ?? '')
  const tempDir = runnerTempOf(environment)
  const report = shardReport(runDir, envOr(environment, 'SHARDS', '6'))
  const failures = collectFailureLines(environment, runDir, report)
  mkdirSync(tempDir, { recursive: true })
  const marker = failures.length === 0 ? '' : `${failures.join('\n')}\n`
  writeFileSync(join(tempDir, 'nightly-failures.txt'), marker, 'utf8')
  const summary = renderMutationCollectSummary(collectSummaryModel({ environment, runDir, tempDir, report, failures }))
  writeFileSync(join(tempDir, 'nightly-summary.md'), summary, 'utf8')
  writeJobSummary(summary, { environment })
  return failures.length > 0 ? 1 : 0
}

/** The shard count from the environment, falling back to the workflow default. */
function shardCountOf(environment) {
  const value = Number(environment.SHARDS ?? DEFAULT_SHARDS)
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_SHARDS
}

/** The run drop directory used for the issue report. */
function issueRunDirOf(environment, home) {
  const explicit = String(environment.RUN_DIR ?? '').trim()
  return explicit === '' ? runDirOf(environment, home) : explicit
}

/** Map shard status rows to gate entries, marking missing ledgers as faults. */
function shardGateEntries(statuses, shards) {
  return statuses.filter((status) => status.failure !== null).map((status) => {
    const missing = status.ledger === 'missing' || status.ledger === 'unreadable'
    const statusKind = status.ledger === 'partial' ? 'interrupted' : 'failed'
    const fault = missing || /timeout|signal|exited 2\b/u.test(status.failure)
    return { id: `shard ${String(status.shard)}/${String(shards)}`, status: statusKind, reason: status.failure, fault }
  })
}

/** Gate entries for plan and shard job results not already explained by shards. */
function jobGateEntries(environment, statuses) {
  const entries = []
  if (environment.PLAN_RESULT !== undefined && environment.PLAN_RESULT !== 'success') {
    entries.push({ id: 'plan job', status: 'failed', reason: `plan job: ${String(environment.PLAN_RESULT)}`, fault: false })
  }
  const shardFailed = environment.SHARD_RESULT !== undefined && environment.SHARD_RESULT !== 'success'
  if (shardFailed && !statuses.some((status) => status.failure !== null)) {
    entries.push({ id: 'shard jobs', status: 'failed', reason: `shard jobs: ${String(environment.SHARD_RESULT)}`, fault: false })
  }
  return entries
}

/** The reason line for a failed floors check, using the merged ledger when readable. */
function floorsFailureReason(environment, runDir, workspace) {
  const fallback = `floors: ${String(environment.FLOORS_OUTCOME || 'unknown')}`
  const merged = readJsonOrNull(join(runDir, 'merged.json'))
  if (merged === null || typeof merged.perFile !== 'object' || merged.perFile === null) return fallback
  try {
    const baseline = readMutationBaseline(join(workspace, 'tools', 'mutation-baseline.json'))
    const problems = mutationGateProblems({ baseline, perFile: merged.perFile })
    return problems.length > 0 ? problems.join('; ') : fallback
  } catch {
    return fallback
  }
}

/** Gate entries for the merge and floors checks. */
function floorGateEntries(environment, runDir, workspace) {
  const entries = []
  const mergeExit = String(environment.MERGE_EXIT ?? '')
  if (mergeExit !== '' && mergeExit !== '0') {
    entries.push({ id: 'merge', status: 'failed', reason: `merge: exit ${mergeExit}`, fault: false })
  }
  if (!environment.FLOORS_OUTCOME || environment.FLOORS_OUTCOME === 'success') return entries
  const reason = floorsFailureReason(environment, runDir, workspace)
  entries.push({ id: 'floors', status: 'failed', reason, fault: false })
  return entries
}

/** Gate entries for the cache drift check. */
function driftGateEntries(environment, runDir) {
  if (environment.DRIFT_OUTCOME === undefined || environment.DRIFT_OUTCOME === 'success') return []
  const reason = driftFailure(runDir, environment) ?? `cache check: ${String(environment.DRIFT_OUTCOME)}`
  return [{ id: 'cache drift', status: 'failed', reason, fault: false }]
}

/** Build gate entries and ledger availability for the mutation-nightly issue. */
function mutationIssueData({ environment, home }) {
  const runDir = issueRunDirOf(environment, home)
  const shards = shardCountOf(environment)
  const hasRunDir = existsSync(runDir)
  let statuses = []
  if (hasRunDir) {
    try {
      statuses = shardStatuses({ runDir, shards })
    } catch {
      statuses = []
    }
  }
  const gates = [
    ...shardGateEntries(statuses, shards),
    ...jobGateEntries(environment, statuses),
    ...floorGateEntries(environment, runDir, workspaceOf(environment)),
    ...driftGateEntries(environment, runDir),
  ]
  const ledgerStatus = hasRunDir
    ? { state: 'ok' }
    : { state: 'missing', reason: `run drop ${runDir} is missing` }
  const merged = readJsonOrNull(join(runDir, 'merged.json'))
  const startedAt = typeof merged?.startedAt === 'string' ? merged.startedAt : ''
  return { gates, ledgerStatus, startedAt }
}

/** Open/update or close the mutation-nightly issue through the shared template. */
export function issueCommand({ environment = process.env, home = homeOf(environment), log } = {}) {
  const data = mutationIssueData({ environment, home })
  return reportNightly({
    options: { label: 'mutation-nightly', title: 'mutation-nightly: main is red', workflow: 'mutation-nightly' },
    env: environment,
    workflow: 'mutation-nightly',
    labels: COLLECT_STEP_LABELS,
    ignoredSteps: ISSUE_IGNORED_STEPS,
    gates: data.gates,
    ledgerStatus: data.ledgerStatus,
    startedAt: data.startedAt,
    extraInfrastructure: environment.PLAN_RESULT !== undefined && environment.PLAN_RESULT !== 'success',
    log,
  })
}

/** Fail the run when the composed failure marker is non-empty. */
export function requireGreen({ environment = process.env } = {}) {
  const failuresPath = join(runnerTempOf(environment), 'nightly-failures.txt')
  if (existsSync(failuresPath) && readFileSync(failuresPath, 'utf8').trim() !== '') {
    throw new Error('mutation nightly is not green; see the mutation-nightly issue and the step summary')
  }
}

/**
 * Write the unified summary for one shard matrix job.
 *
 * @param {{environment?: NodeJS.ProcessEnv, home?: string}} [input] Runtime seams.
 * @returns {boolean} Whether a summary file was written.
 */
export function writeShardSummary({ environment = process.env, home = homeOf(environment) } = {}) {
  const shard = String(environment.SHARD ?? '')
  const shards = String(environment.SHARDS ?? '6')
  const runDir = runDirOf(environment, home)
  const meta = readJsonOrNull(join(runDir, `meta-${shard}.json`))
  const document = renderMutationShardSummary({
    shard,
    shards,
    head: environment.GITHUB_SHA ?? null,
    deadline: environment.DEADLINE ?? null,
    runner: environment.RUNNER_NAME ?? null,
    planDelivery: environment.PLAN_DELIVERY ?? null,
    steps: parseStepOutcomes(environment.STEP_OUTCOMES),
    labels: SHARD_STEP_LABELS,
    meta,
    logTail: tailOfFile(join(runDir, `shard-${shard}.log`)),
    artifacts: [],
  })
  return writeJobSummary(document, { environment })
}

/**
 * Require a shard ledger after a failed shard run.
 *
 * @param {{environment?: NodeJS.ProcessEnv}} [input] Runtime seams.
 * @returns {void}
 */
export function requireShard({ environment = process.env } = {}) {
  if (environment.SHARD_OUTCOME === 'failure') throw new Error('the shard did not finish; its ledger is missing or partial')
}

/**
 * Run the per-file mutation floors check for the merged ledger.
 *
 * @param {{environment?: NodeJS.ProcessEnv, home?: string, runDir?: string, cwd?: string, spawn?: typeof spawnSync}} [input] Runtime seams.
 * @returns {number} Floors command exit code.
 */
export function runFloors({ environment = process.env, home = homeOf(environment), runDir = resolveExistingRunDir(environment, home), cwd = workspaceOf(environment), spawn = spawnSync } = {}) {
  return loggedCommand({
    environment,
    command: 'npm',
    args: ['run', 'test:mutation', '--', '--floors-from', join(runDir, 'merged.json')],
    cwd,
    logName: 'floors.log',
    spawn,
  })
}

/**
 * Compare the merged ledger with the pre-run cache snapshot.
 *
 * @param {{environment?: NodeJS.ProcessEnv, home?: string, runDir?: string, cwd?: string, spawn?: typeof spawnSync}} [input] Runtime seams.
 * @returns {number} Drift check exit code.
 */
export function runDrift({ environment = process.env, home = homeOf(environment), runDir = resolveExistingRunDir(environment, home), cwd = workspaceOf(environment), spawn = spawnSync } = {}) {
  return loggedCommand({
    environment,
    command: process.execPath,
    args: ['scripts/evidence/mutation-cache.mjs', 'verify', '--ledger', join(runDir, 'merged.json'), '--snapshot', join(runDir, 'snapshot.json'), '--out', join(runDir, 'drift.json')],
    cwd,
    logName: 'drift.log',
    spawn,
  })
}

const COMMAND_HANDLERS = Object.freeze({
  'resolve-paths': ({ argv, environment }) => { resolvePaths({ environment, prune: argv.includes('--prune') }) },
  'stage-worktree': ({ environment }) => { stageWorktree({ environment }) },
  'stage-peer': ({ environment }) => { stagePeer({ environment }) },
  'copy-worktree': ({ argv, environment }) => { copyWorktree({ environment, role: optionValue(argv, '--role', 'shards') }) },
  'verify-node': ({ environment }) => { verifyNodeVersion({ cwd: workspaceOf(environment) }) },
  'configure-npm-cache': ({ environment }) => { configureNpmCache({ cwd: workspaceOf(environment), env: environment }) },
  'resolve-deadline': ({ environment }) => { resolveDeadlineCommand({ environment }) },
  'build-plan': ({ environment, home }) => { buildPlan({ environment, home, runDir: resolveExistingRunDir(environment, home) }) },
  'deliver-plan': ({ environment, home }) => { deliverPlan({ environment, home, runDir: resolveExistingRunDir(environment, home) }) },
  'summarize-plan': ({ environment, home }) => { summarizePlan({ environment, home }) },
  shard: ({ argv, environment, home }) => runShardCommand({
    environment,
    home,
    shard: optionValue(argv, '--shard'),
    planDelivery: optionValue(argv, '--plan-delivery', 'unknown'),
    deadline: optionValue(argv, '--deadline'),
    cwd: workspaceOf(environment),
  }),
  'require-shard': ({ environment }) => { requireShard({ environment }) },
  'collect-ledgers': ({ environment, home }) => collectLedgers({ environment, runDir: resolveExistingRunDir(environment, home) }),
  merge: ({ environment, home }) => mergeCommand({ environment, home, runDir: resolveExistingRunDir(environment, home) }),
  floors: ({ environment, home }) => runFloors({ environment, home }),
  drift: ({ environment, home }) => runDrift({ environment, home }),
  publish: ({ environment, home }) => publishBaseline({ environment, home, runDir: resolveExistingRunDir(environment, home), cwd: workspaceOf(environment) }),
  'write-shard-summary': ({ environment, home }) => { writeShardSummary({ environment, home }) },
  'compose-summary': ({ environment, home }) => composeSummary({ environment, home }),
  issue: ({ environment }) => issueCommand({ environment }),
  'require-green': ({ environment }) => { requireGreen({ environment }) },
})

/**
 * Dispatch one mutation-nightly command.
 *
 * @param {string[]} argv Arguments after the script path.
 * @param {{environment?: NodeJS.ProcessEnv}} [input] Runtime seams.
 * @returns {Promise<number|void>} Exit code for commands that return one.
 */
export async function main(argv = process.argv.slice(2), input = {}) {
  const environment = input.environment ?? process.env
  const home = homeOf(environment)
  const handler = COMMAND_HANDLERS[argv[0]]
  if (typeof handler !== 'function') throw new Error(`unknown command ${String(argv[0])}`)
  return handler({ argv, environment, home })
}

/** Resolve the run directory from GITHUB_OUTPUT-less context: env RUN_DIR or computed path. */
function resolveExistingRunDir(environment, home) {
  const fromEnv = String(environment.RUN_DIR ?? '').trim()
  return fromEnv !== '' ? fromEnv : runDirOf(environment, home)
}

runCli(import.meta.url, () => main())
