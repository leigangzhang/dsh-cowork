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
import { shardStatuses, renderShardStatus } from '../lanes/mutation-cache.mjs'
import { mutationGateProblems, readMutationBaseline } from '../lanes/mutation/baseline.mjs'
import { reportNightly } from './nightly-issue.mjs'
import { workflowStepLabels } from './workflow-steps.mjs'
import { writeJobSummary } from '../lib/job-summary.mjs'
import {
  renderMutationCollectSummary,
  renderMutationPlanSummary,
  renderMutationShardSummary,
} from './mutation-nightly-summary.mjs'
import {
  MUTATION_CACHE_ROOT,
  MUTATION_NPM_CACHE_NAME,
  MUTATION_STAGE_REPO,
  configureNpmCache,
  parseStepOutcomes,
} from './nightly-common.mjs'
import {
  checkedRun,
  copyStagedWorktree,
  runCli,
  runRaw,
  verifyNodeVersion,
} from '../lib/nightly-support.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const RUN_RETENTION_MS = 30 * DAY_MS
const FAIL_LINE_PREFIX = 'FAIL test:mutation'
const REASON_LIMIT = 300
const TAIL_LINES = 40
const TAIL_MAX_BYTES = 64 * 1024
const TAIL_LINE_MAX = 2000
const DEFAULT_SHARDS = 6

const MUTATION_WORKFLOW = 'mutation-nightly.yml'
const JOB_STEP_EXCLUSIONS = Object.freeze({
  plan: new Set(['summarize']),
  shards: new Set(['summary']),
  collect: new Set(),
})

/**
 * Step id -> display name for one mutation-nightly job, read from the workflow
 * YAML. `root` lets tests point at a mutated workflow copy.
 */
export function mutationStepLabels(job, { root } = {}) {
  const labels = workflowStepLabels({ workflow: MUTATION_WORKFLOW, job, root })
  const excluded = JOB_STEP_EXCLUSIONS[job] ?? new Set()
  return Object.fromEntries(Object.entries(labels).filter(([id]) => !excluded.has(id)))
}

/** Steps tolerated as a degraded night or used only for reporting. */
const ISSUE_IGNORED_STEPS = Object.freeze(['sync', 'summary', 'issue', 'fail'])

const PLAN_TOLERATED_STEPS = Object.freeze(['peer', 'sync', 'deliver'])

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

/** The fallback runner label list: the cache hub and plan owner. */
const HUB_RUNS_ON = '["self-hosted","mutation","mutation-hub"]'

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
  return peerOutcome === 'success' && deliverOutcome === 'success' ? READY_RUNS_ON : HUB_RUNS_ON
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
    labels: mutationStepLabels('plan'),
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
    console.error(`::warning::the peer is not ready for shards (worktree: ${String(environment.PEER_OUTCOME ?? '')}, plan: ${String(environment.DELIVER_OUTCOME ?? '')}); scheduling every shard on the mutation-hub runner`)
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
    child.on('close', (code, signal) => {
      log.end(() => {
        const status = typeof code === 'number' ? code : 1
        const output = tail.text()
        emitBufferedOutput('mutation shard', output, status, env)
        resolve({
          status,
          signal: signal ?? null,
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
function writeShardMeta(runDir, { shard, code, deadline, environment, reason, stage = 'run', signal = null }) {
  const meta = {
    shard: Number(shard),
    exitCode: typeof code === 'number' ? code : null,
    signal: signal ?? null,
    stage,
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
  let stage = 'run'
  let signal = null
  if (!existsSync(plan)) {
    stage = 'plan'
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
    signal = result.signal
    if (code !== 0 && code !== 3) {
      reason = shardFailureReason({ code, log: result.failLine || result.logTail, runner: environment.RUNNER_NAME ?? '' })
    }
  }
  writeShardMeta(runDir, { shard, code, deadline, environment, reason, stage, signal })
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

/**
 * Child-output cap for logged commands. Node's 1 MiB default is below a full
 * mutation merge report, so 16 MiB gives the report room while keeping a
 * runaway child bounded; overflow is logged as a failed command.
 */
const MAX_LOGGED_OUTPUT_BYTES = 16 * 1024 * 1024

/** Run one child, capture its output to a runner log, and return the code and signal. */
function captureLoggedCommand({ environment, command, args, cwd, logName, spawn = spawnSync, spawnOptions = {}, maxLoggedOutputBytes = MAX_LOGGED_OUTPUT_BYTES } = {}) {
  const logPath = join(runnerTempOf(environment), logName)
  const result = spawn(command, args, { cwd, env: environment, encoding: 'utf8', maxBuffer: maxLoggedOutputBytes, ...spawnOptions })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  mkdirSync(dirname(logPath), { recursive: true })
  if (result.error !== undefined) {
    if (result.error.code !== 'ENOBUFS') throw result.error
    const notice = `\n[mutation-nightly] child output exceeded the ${String(maxLoggedOutputBytes)}-byte buffer; captured output was truncated\n`
    const logged = `${output}${notice}`
    writeFileSync(logPath, logged, 'utf8')
    return { output: logged, code: 1, signal: result.signal ?? null }
  }
  writeFileSync(logPath, output, 'utf8')
  const code = typeof result.status === 'number' ? result.status : 1
  return { output, code, signal: result.signal ?? null }
}

/** Append key=value lines only when Actions configured an output file. */
function writeOptionalOutputs(environment, outputs) {
  const target = environment.GITHUB_OUTPUT
  if (typeof target !== 'string' || target === '') return
  appendFileSync(target, Object.entries(outputs).map(([key, value]) => `${key}=${String(value)}\n`).join(''), 'utf8')
}

/** Merge the shard ledgers and copy the merged ledger to the next-plan cache. */
export function mergeCommand({ environment = process.env, home = homeOf(environment), runDir, cwd = process.cwd(), spawn = spawnSync, maxLoggedOutputBytes = MAX_LOGGED_OUTPUT_BYTES } = {}) {
  const merged = join(runDir, 'merged.json')
  const plan = join(runDir, 'plan.json')
  const shardFiles = shardLedgerFiles(runDir)
  if (shardFiles.length === 0) {
    console.log('no shard ledger reached collect')
    writeOutputs(environment, { exit_code: '1', signal: '' })
    return 1
  }
  const { output, code, signal } = captureLoggedCommand({
    environment,
    command: 'npm',
    args: ['run', 'test:mutation', '--', 'merge', '--plan', plan, '--json', merged, ...shardFiles],
    cwd,
    logName: 'merge.log',
    spawn,
    spawnOptions: { stdio: ['ignore', 'pipe', 'pipe'] },
    maxLoggedOutputBytes,
  })
  emitBufferedOutput('mutation merge', output, code, environment)
  writeOutputs(environment, { exit_code: String(code), signal: signal ?? '' })
  if (code !== 0) return code
  copyFileSync(merged, join(home, MUTATION_CACHE_ROOT, 'latest-ledger.json'))
  return 0
}

/** Run one logged gate command (floors or drift) and return its exit code. */
function loggedCommand({ environment, command, args, cwd, logName, spawn = spawnSync } = {}) {
  const { output, code, signal } = captureLoggedCommand({ environment, command, args, cwd, logName, spawn })
  emitBufferedOutput(logName.replace(/\.log$/u, ''), output, code, environment)
  return { code, signal }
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

const FAILED_OUTCOMES = new Set(['failure', 'cancelled'])
const PREPARATION_STAGES = new Set(['bootstrap', 'copy', 'node', 'npm_cache', 'install'])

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

/** Read one JSON file while distinguishing absence from malformed content. */
function readJsonState(path) {
  try {
    return { state: 'ok', value: JSON.parse(readFileSync(path, 'utf8')) }
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'missing' }
    return { state: 'invalid', reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Whether a step/job outcome counts as a failure. */
function isFailedOutcome(outcome) {
  return FAILED_OUTCOMES.has(String(outcome ?? ''))
}

/** Whether an outcome was skipped rather than run or failed. */
function isSkippedOutcome(outcome) {
  const text = String(outcome ?? '')
  return text !== '' && text !== 'success' && !isFailedOutcome(text)
}

/** A non-empty structured signal value, or null. */
function structuredSignal(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** Read one shard meta as an object, or null when absent or malformed. */
function shardMetaValue(runDir, shard) {
  const state = readJsonState(join(runDir, `meta-${String(shard)}.json`))
  if (state.state !== 'ok' || state.value === null || typeof state.value !== 'object') return null
  return state.value
}

/** Whether a shard failure is a gate fault rather than infrastructure or product. */
function shardFault({ infrastructure, missingLedger, signal, exitCode }) {
  if (infrastructure) return false
  return missingLedger || structuredSignal(signal) !== null || exitCode === 2
}

/** Map one shard status to a structured gate entry. */
function shardGateEntry(status, shards, runDir) {
  const meta = shardMetaValue(runDir, status.shard)
  const stage = typeof meta?.stage === 'string' ? meta.stage : ''
  const exitCode = Number.isInteger(meta?.exitCode) ? meta.exitCode : status.exitCode
  const missingLedger = status.ledger === 'missing' || status.ledger === 'unreadable'
  const infrastructure = PREPARATION_STAGES.has(stage)
  return {
    id: `shard ${String(status.shard)}/${String(shards)}`,
    status: status.ledger === 'partial' ? 'interrupted' : 'failed',
    reason: status.failure,
    blocking: true,
    infrastructure,
    fault: shardFault({ infrastructure, missingLedger, signal: meta?.signal, exitCode }),
  }
}

/** Map shard status rows to gate entries, skipping shards that never ran. */
function shardGateEntries(statuses, shards, runDir, shardOutcome) {
  if (shardOutcome === 'skipped') return []
  return statuses.filter((status) => status.failure !== null).map((status) => shardGateEntry(status, shards, runDir))
}

/** Diagnostics and entries for plan/shard job results not explained by shards. */
function jobIssues(environment, statuses, shardOutcome) {
  const entries = []
  const diagnostics = []
  const planResult = String(environment.PLAN_RESULT ?? '')
  if (isFailedOutcome(planResult)) diagnostics.push(`plan job: ${planResult}`)
  else if (isSkippedOutcome(planResult)) diagnostics.push(`plan job did not run (${planResult})`)
  if (shardOutcome === 'skipped') {
    diagnostics.push('shard jobs did not run (skipped)')
  } else if (isFailedOutcome(shardOutcome) && !statuses.some((status) => status.failure !== null)) {
    entries.push({
      id: 'shard jobs',
      status: 'failed',
      reason: `shard jobs: ${shardOutcome}`,
      blocking: true,
      infrastructure: shardOutcome === 'cancelled',
      fault: false,
    })
  }
  return { entries, diagnostics }
}

/** Parse an exit code string/number, or null when absent. */
function numericExit(exitCode) {
  if (exitCode === undefined || exitCode === null || exitCode === '') return null
  const exit = Number(exitCode)
  return Number.isFinite(exit) ? exit : null
}

/** Classify a structured command failure from its outcome, signal, and exit code. */
function commandGateClass(outcome, signal, exit) {
  const signalFailed = structuredSignal(signal) !== null
  const infrastructure = outcome === 'cancelled' && !signalFailed
  return { infrastructure, fault: !infrastructure && (signalFailed || exit === 2) }
}

/** Build one structured command gate entry, or null when it succeeded or skipped. */
function commandGate({ id, outcome, exitCode, signal, reason }) {
  const exit = numericExit(exitCode)
  if (!isFailedOutcome(outcome) && !(exit !== null && exit !== 0)) return null
  const { infrastructure, fault } = commandGateClass(outcome, signal, exit)
  return { id, status: 'failed', reason, blocking: true, infrastructure, fault }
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

/** Gate entries and skips for the merge and floors checks. */
function floorGateEntries(environment, runDir, workspace, steps) {
  const mergeOutcome = steps?.merge?.outcome ?? ''
  const mergeExit = environment.MERGE_EXIT
  const mergeReason = `merge: exit ${String(mergeExit === undefined || mergeExit === '' ? (mergeOutcome || 'none') : mergeExit)}`
  const mergeEntry = commandGate({ id: 'merge', outcome: mergeOutcome, exitCode: mergeExit, signal: environment.MERGE_SIGNAL, reason: mergeReason })
  const floorsOutcome = environment.FLOORS_OUTCOME
  const floorsEntry = commandGate({
    id: 'floors',
    outcome: floorsOutcome,
    exitCode: environment.FLOORS_EXIT,
    signal: environment.FLOORS_SIGNAL,
    reason: floorsFailureReason(environment, runDir, workspace),
  })
  const diagnostics = []
  if (isSkippedOutcome(mergeOutcome)) diagnostics.push(`merge did not run (${mergeOutcome})`)
  if (isSkippedOutcome(floorsOutcome)) diagnostics.push(`floors did not run (${floorsOutcome})`)
  return { entries: [mergeEntry, floorsEntry].filter((entry) => entry !== null), diagnostics }
}

/** Gate entries and skips for the cache drift check. */
function driftGateEntries(environment, runDir) {
  const outcome = environment.DRIFT_OUTCOME
  const entry = commandGate({
    id: 'cache drift',
    outcome,
    exitCode: environment.DRIFT_EXIT,
    signal: environment.DRIFT_SIGNAL,
    reason: driftFailure(runDir, environment) ?? `cache check: ${String(outcome)}`,
  })
  const diagnostics = isSkippedOutcome(outcome) ? [`cache drift did not run (${outcome})`] : []
  return { entries: entry === null ? [] : [entry], diagnostics }
}

/** Check merged and shard ledgers for existence and parseability. */
function mutationLedgerStatus({ hasRunDir, runDir, statuses, shardError }) {
  if (!hasRunDir) return { state: 'missing', reason: `run drop ${runDir} is missing` }
  if (shardError !== null) return { state: 'invalid', reason: `shardStatuses failed: ${shardError}` }
  const merged = readJsonState(join(runDir, 'merged.json'))
  if (merged.state === 'invalid') return { state: 'invalid', reason: `merged ledger unparseable: ${merged.reason}` }
  if (merged.state === 'missing') return { state: 'missing', reason: `merged ledger missing at ${join(runDir, 'merged.json')}` }
  const unreadable = statuses.find((status) => status.ledger === 'unreadable')
  if (unreadable !== undefined) return { state: 'invalid', reason: `shard ${String(unreadable.shard)} ledger unparseable` }
  const missing = statuses.find((status) => status.ledger === 'missing')
  if (missing !== undefined) return { state: 'missing', reason: `shard ${String(missing.shard)} ledger missing` }
  return { state: 'ok' }
}

/** Build gate entries, diagnostics, and ledger availability for the mutation issue. */
function mutationIssueData({ environment, home }) {
  const runDir = issueRunDirOf(environment, home)
  const shards = shardCountOf(environment)
  const shardOutcome = String(environment.SHARD_RESULT ?? '')
  const hasRunDir = existsSync(runDir)
  let statuses = []
  let shardError = null
  if (hasRunDir) {
    try {
      statuses = shardStatuses({ runDir, shards })
    } catch (error) {
      shardError = error instanceof Error ? error.message : String(error)
    }
  }
  if (shardOutcome === 'skipped') statuses = []
  const steps = parseStepOutcomes(environment.STEP_OUTCOMES)
  const job = jobIssues(environment, statuses, shardOutcome)
  const floors = floorGateEntries(environment, runDir, workspaceOf(environment), steps)
  const drift = driftGateEntries(environment, runDir)
  const gates = [
    ...shardGateEntries(statuses, shards, runDir, shardOutcome),
    ...job.entries,
    ...floors.entries,
    ...drift.entries,
  ]
  const diagnostics = [...job.diagnostics, ...floors.diagnostics, ...drift.diagnostics]
  const ledgerStatus = mutationLedgerStatus({ hasRunDir, runDir, statuses, shardError })
  const merged = readJsonState(join(runDir, 'merged.json'))
  const startedAt = merged.state === 'ok' && typeof merged.value?.startedAt === 'string' ? merged.value.startedAt : ''
  return { gates, diagnostics, ledgerStatus, startedAt }
}

/** Open/update or close the mutation-nightly issue through the shared template. */
export function issueCommand({ environment = process.env, home = homeOf(environment), log } = {}) {
  const data = mutationIssueData({ environment, home })
  return reportNightly({
    options: { label: 'mutation-nightly', title: 'mutation-nightly: main is red', workflow: 'mutation-nightly' },
    env: environment,
    workflow: 'mutation-nightly',
    labels: mutationStepLabels('collect'),
    ignoredSteps: ISSUE_IGNORED_STEPS,
    gates: data.gates,
    diagnostics: data.diagnostics,
    ledgerStatus: data.ledgerStatus,
    startedAt: data.startedAt,
    extraInfrastructure: isFailedOutcome(environment.PLAN_RESULT),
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

/** The first failed or cancelled shard step in workflow order, or null. */
function failedShardStep(steps) {
  for (const id of Object.keys(mutationStepLabels('shards'))) {
    const outcome = typeof steps?.[id]?.outcome === 'string' ? steps[id].outcome : ''
    if (outcome === 'failure' || outcome === 'cancelled') return { id, outcome }
  }
  return null
}

/** Record a missing meta for a preparation failure so collect has its stage. */
function ensureShardMeta({ runDir, shard, environment, steps }) {
  if (shard === '' || existsSync(join(runDir, `meta-${shard}.json`))) return
  const failure = failedShardStep(steps)
  if (failure === null) return
  mkdirSync(runDir, { recursive: true })
  writeShardMeta(runDir, {
    shard,
    code: null,
    deadline: environment.DEADLINE ?? null,
    environment,
    reason: `shard ${failure.id} step failed (${failure.outcome})`,
    stage: failure.id,
    signal: null,
  })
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
  const steps = parseStepOutcomes(environment.STEP_OUTCOMES)
  ensureShardMeta({ runDir, shard, environment, steps })
  const meta = readJsonOrNull(join(runDir, `meta-${shard}.json`))
  const document = renderMutationShardSummary({
    shard,
    shards,
    head: environment.GITHUB_SHA ?? null,
    deadline: environment.DEADLINE ?? null,
    runner: environment.RUNNER_NAME ?? null,
    planDelivery: environment.PLAN_DELIVERY ?? null,
    steps,
    labels: mutationStepLabels('shards'),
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
  const result = loggedCommand({
    environment,
    command: 'npm',
    args: ['run', 'test:mutation', '--', '--floors-from', join(runDir, 'merged.json')],
    cwd,
    logName: 'floors.log',
    spawn,
  })
  writeOptionalOutputs(environment, { exit_code: String(result.code), signal: result.signal ?? '' })
  return result.code
}

/**
 * Compare the merged ledger with the pre-run cache snapshot.
 *
 * @param {{environment?: NodeJS.ProcessEnv, home?: string, runDir?: string, cwd?: string, spawn?: typeof spawnSync}} [input] Runtime seams.
 * @returns {number} Drift check exit code.
 */
export function runDrift({ environment = process.env, home = homeOf(environment), runDir = resolveExistingRunDir(environment, home), cwd = workspaceOf(environment), spawn = spawnSync } = {}) {
  const result = loggedCommand({
    environment,
    command: process.execPath,
    args: ['scripts/lanes/mutation-cache.mjs', 'verify', '--ledger', join(runDir, 'merged.json'), '--snapshot', join(runDir, 'snapshot.json'), '--out', join(runDir, 'drift.json')],
    cwd,
    logName: 'drift.log',
    spawn,
  })
  writeOptionalOutputs(environment, { exit_code: String(result.code), signal: result.signal ?? '' })
  return result.code
}

const COMMAND_HANDLERS = Object.freeze({
  'resolve-paths': ({ argv, environment }) => { resolvePaths({ environment, prune: argv.includes('--prune') }) },
  'stage-worktree': ({ environment }) => { stageWorktree({ environment }) },
  'stage-peer': ({ environment }) => { stagePeer({ environment }) },
  'copy-worktree': ({ argv, environment }) => { copyWorktree({ environment, role: optionValue(argv, '--role', 'shards') }) },
  'verify-node': ({ environment }) => { verifyNodeVersion({ cwd: workspaceOf(environment) }) },
  'configure-npm-cache': ({ environment }) =>
    configureNpmCache({ cwd: workspaceOf(environment), env: environment, cacheName: MUTATION_NPM_CACHE_NAME }),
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
