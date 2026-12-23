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
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { shardStatuses, renderShardStatus } from '../evidence/mutation-cache.mjs'
import {
  MUTATION_CACHE_ROOT,
  MUTATION_STAGE_REPO,
  checkedRun,
  configureNpmCache,
  copyStagedWorktree,
  runCli,
  runRaw,
  verifyNodeVersion,
} from './nightly-common.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const RUN_RETENTION_MS = 30 * DAY_MS
const FAIL_LINE_PREFIX = 'FAIL test:mutation'
const REASON_LIMIT = 300

/** The home directory used for machine-local cache paths. */
function homeOf(environment) {
  return environment.HOME ?? homedir()
}

/** The Actions per-run temp directory. */
function runnerTempOf(environment) {
  return environment.RUNNER_TEMP ?? ''
}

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

/** Append legacy raw summary text when GITHUB_STEP_SUMMARY is set. */
function appendStepSummary(environment, text) {
  const target = environment.GITHUB_STEP_SUMMARY
  if (typeof target === 'string' && target !== '') appendFileSync(target, text, 'utf8')
}

/** Read one `--name value` CLI option. */
function optionValue(args, name, fallback = null) {
  const index = args.indexOf(name)
  if (index === -1) return fallback
  const value = args[index + 1]
  if (value === undefined) throw new Error(`${name} needs a value`)
  return value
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
  appendStepSummary(environment, `night deadline: ${deadline}\n`)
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

/** Write the plan summary outputs and legacy summary block. */
export function summarizePlan({ environment = process.env } = {}) {
  const runsOn = shardRunsOn({ peerOutcome: environment.PEER_OUTCOME, deliverOutcome: environment.DELIVER_OUTCOME })
  writeOutputs(environment, { shards_runs_on: runsOn })
  const ready = runsOn === '["self-hosted","mutation"]'
  if (!ready) {
    console.error(`::warning::the peer is not ready for shards (worktree: ${String(environment.PEER_OUTCOME ?? '')}, plan: ${String(environment.DELIVER_OUTCOME ?? '')}); scheduling every shard on mac-mini`)
  }
  const lines = [
    '### Mutation nightly plan',
    '',
    `- head: \`${String(environment.GITHUB_SHA ?? '')}\``,
    `- run: https://github.com/${String(environment.GITHUB_REPOSITORY ?? '')}/actions/runs/${String(environment.GITHUB_RUN_ID ?? '')}`,
    `- staged from: \`${String(environment.LOCAL_REPO ?? '')}\``,
    `- peer staging: \`${String(environment.PEER_OUTCOME ?? '')}\``,
    `- peer cache sync: \`${String(environment.SYNC_OUTCOME ?? '')}\``,
    `- peer plan delivery: \`${String(environment.DELIVER_OUTCOME ?? '')}\``,
    `- peer: \`${String(environment.PEER_HOST ?? '')}\``,
    '',
  ]
  appendStepSummary(environment, lines.join('\n'))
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

/** Stream one child's combined output to the job log and a shard log file. */
function runTee({ command, args, cwd, env, logPath }) {
  return new Promise((resolve, reject) => {
    const log = createWriteStream(logPath, { flags: 'w' })
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdoutLines = lineCollector()
    const stderrLines = lineCollector()
    const write = (target) => (chunk) => {
      target.write(chunk)
      log.write(chunk)
    }
    child.stdout.on('data', (chunk) => { stdoutLines.push(chunk); write(process.stdout)(chunk) })
    child.stderr.on('data', (chunk) => { stderrLines.push(chunk); write(process.stderr)(chunk) })
    child.on('error', reject)
    child.on('close', (code, signal) => {
      log.end(() => resolve({
        status: typeof code === 'number' ? code : (signal === null ? 1 : 1),
        failLine: stderrLines.failLine() || stdoutLines.failLine(),
      }))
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

/** The legacy per-shard summary block. */
function appendShardSummary(environment, { shard, shards, code, deadline }) {
  const lines = [
    `### Mutation shard ${String(shard)}/${String(shards)}`,
    '',
    `- runner: \`${String(environment.RUNNER_NAME ?? '')}\``,
    `- exit code: \`${String(code)}\` (\`3\` is a partial ledger at the deadline)`,
    `- deadline: \`${String(deadline)}\``,
    '',
  ]
  appendStepSummary(environment, lines.join('\n'))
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
      args: ['run', 'test:mutation', '--', '--shard', `${String(shard)}/${shards}`, '--plan', plan, '--no-cache-read', '--deadline-at', deadline, '--json', join(runDir, `shard-${String(shard)}.json`)],
      cwd,
      env: environment,
      logPath,
    })
    code = result.status
    if (code !== 0 && code !== 3) {
      const log = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
      reason = shardFailureReason({ code, log, runner: environment.RUNNER_NAME ?? '' })
    }
  }
  writeShardMeta(runDir, { shard, code, deadline, environment, reason })
  writeOutputs(environment, { exit_code: String(code) })
  appendShardSummary(environment, { shard, shards, code, deadline })
  return code === 0 || code === 3 ? 0 : code
}

/** Copy the peer's per-run drop into the local run directory. */
export function collectLedgers({ environment = process.env, runDir, spawn = spawnSync } = {}) {
  const peer = String(environment.PEER_HOST ?? '')
  const result = runRaw('rsync', ['-a', '--ignore-existing', `${peer}:${MUTATION_CACHE_ROOT}/nightly/${String(environment.GITHUB_RUN_ID ?? '')}/`, `${runDir}/`], { env: environment, spawn })
  if (result.status !== 0) console.error("::warning::could not read the peer drop; using this machine's ledgers")
  const listing = runRaw('ls', ['-l', runDir], { env: environment, spawn })
  if (listing.stdout !== undefined) process.stdout.write(String(listing.stdout))
  return listing.status === 0 ? 0 : 1
}

/** List shard ledger files in plan order. */
function shardLedgerFiles(runDir) {
  return readdirSync(runDir)
    .filter((name) => /^shard-\d+\.json$/u.test(name))
    .sort()
    .map((name) => join(runDir, name))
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
  const logPath = join(runnerTempOf(environment), 'merge.log')
  const result = spawn('npm', ['run', 'test:mutation', '--', 'merge', '--plan', plan, '--json', merged, ...shardFiles], {
    cwd,
    env: environment,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  })
  if (result.error !== undefined) throw result.error
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (output !== '') process.stdout.write(output)
  mkdirSync(dirname(logPath), { recursive: true })
  writeFileSync(logPath, output, 'utf8')
  const code = typeof result.status === 'number' ? result.status : 1
  writeOutputs(environment, { exit_code: String(code) })
  if (code !== 0) return code
  copyFileSync(merged, join(home, MUTATION_CACHE_ROOT, 'latest-ledger.json'))
  return 0
}

/** Run one logged gate command (floors or drift) and return its exit code. */
function loggedCommand({ environment, command, args, cwd, logName, spawn = spawnSync }) {
  const logPath = join(runnerTempOf(environment), logName)
  const result = spawn(command, args, { cwd, env: environment, encoding: 'utf8' })
  if (result.error !== undefined) throw result.error
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (output !== '') process.stdout.write(output)
  mkdirSync(dirname(logPath), { recursive: true })
  writeFileSync(logPath, output, 'utf8')
  return typeof result.status === 'number' ? result.status : 1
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
  if (runDir === '' || !existsSync(runDir)) return { markdown: '', failures: [] }
  try {
    const statuses = shardStatuses({ runDir, shards: Number(shards) })
    return renderShardStatus(statuses)
  } catch {
    return { markdown: '', failures: [] }
  }
}

/** The ordered failure lines for the nightly issue and summary. */
function collectFailureLines(environment, runDir, report) {
  const failures = []
  const fail = (line) => failures.push(line)
  if (environment.PLAN_RESULT !== 'success') fail(`plan job: ${String(environment.PLAN_RESULT ?? '')}`)
  for (const line of report.failures) fail(line)
  if (environment.SHARD_RESULT !== 'success') fail(`shard jobs: ${String(environment.SHARD_RESULT ?? '')}`)
  const mergeExit = String(environment.MERGE_EXIT ?? '')
  if (mergeExit !== '0') fail(`merge: exit ${mergeExit === '' ? 'none' : mergeExit}`)
  if (mergeExit === '0') {
    if (!existsSync(join(runDir, 'drift.json'))) {
      fail(`cache check: no drift report (${String(environment.DRIFT_OUTCOME || 'unknown')})`)
    } else {
      try {
        const drift = JSON.parse(readFileSync(join(runDir, 'drift.json'), 'utf8')).drift
        if (String(drift) !== '0') fail(`cache drift: ${String(drift)} verdict(s) differ from the pre-run cache`)
      } catch {
        fail(`cache check: no drift report (${String(environment.DRIFT_OUTCOME || 'unknown')})`)
      }
    }
    if (environment.FLOORS_OUTCOME !== 'success') fail(`floors: ${String(environment.FLOORS_OUTCOME || 'unknown')}`)
  }
  if (environment.PUBLISH_OUTCOME !== 'success') fail(`baseline publish: ${String(environment.PUBLISH_OUTCOME ?? '')}`)
  return failures
}

/** The legacy summary markdown before the job-summary migration. */
function legacySummary({ environment, runDir, report, failures, tempDir }) {
  const lines = [
    '### Mutation nightly',
    '',
    `- head: \`${String(environment.GITHUB_SHA ?? '')}\``,
    `- run: ${String(environment.RUN_URL ?? '')}`,
    `- peer sync: \`${String(environment.SYNC_OUTCOME ?? '')}\``,
    `- plan peer delivery: \`${String(environment.PLAN_PEER ?? 'unknown')}\``,
    `- shard jobs: \`${String(environment.SHARD_RESULT ?? '')}\`; merge: \`${String(environment.MERGE_EXIT || 'none')}\``,
    '',
    report.markdown,
  ]
  lines.push(...detailSections(tempDir), '')
  if (failures.length > 0) {
    lines.push('**Failures:**', ...failures.map((failure) => `- ${failure}`))
  } else {
    lines.push('**Green:** every shard completed, the merged ledger meets the floors, and the cache check found no drift.')
  }
  return `${lines.join('\n')}\n`
}

/** Fold merge/floors/drift log tails into the summary. */
function detailSections(tempDir) {
  const lines = []
  for (const log of ['merge', 'floors', 'drift']) {
    const path = join(tempDir, `${log}.log`)
    if (!existsSync(path)) continue
    const tail = readFileSync(path, 'utf8').trimEnd().split('\n').slice(-40).join('\n')
    lines.push(`<details><summary>${log}</summary>`, '', '```', tail, '```', '</details>', '')
  }
  return lines
}

/** Compose the nightly summary, write failure lines, and return the gate code. */
export function composeSummary({ environment = process.env, home = homeOf(environment) } = {}) {
  const runDir = String(environment.RUN_DIR ?? '')
  const tempDir = runnerTempOf(environment)
  const report = shardReport(runDir, environment.SHARDS ?? '6')
  const failures = collectFailureLines(environment, runDir, report)
  mkdirSync(tempDir, { recursive: true })
  writeFileSync(join(tempDir, 'nightly-failures.txt'), failures.length === 0 ? '' : `${failures.join('\n')}\n`, 'utf8')
  const summary = legacySummary({ environment, runDir, report, failures, tempDir })
  writeFileSync(join(tempDir, 'nightly-summary.md'), summary, 'utf8')
  appendStepSummary(environment, summary)
  return failures.length > 0 ? 1 : 0
}

/** Run one gh command for the issue lifecycle. */
function runGh(args, environment) {
  const result = spawnSync('gh', args, { encoding: 'utf8', env: environment })
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) throw new Error(`gh ${args[0] ?? ''} failed: ${String(result.stderr ?? '').trim()}`)
  return String(result.stdout ?? '').trim()
}

/** Open/update or close the mutation-nightly issue from the composed summary. */
export function issueCommand({ environment = process.env } = {}) {
  const tempDir = runnerTempOf(environment)
  const failuresPath = join(tempDir, 'nightly-failures.txt')
  const summaryPath = join(tempDir, 'nightly-summary.md')
  const failures = existsSync(failuresPath) ? readFileSync(failuresPath, 'utf8') : ''
  const existing = runGh(['issue', 'list', '--label', 'mutation-nightly', '--state', 'open', '--limit', '1', '--json', 'number', '--jq', '.[0].number // ""'], environment)
  if (failures.trim() !== '') {
    runRaw('gh', ['label', 'create', 'mutation-nightly', '--force', '--description', 'Mutation nightly did not finish green'], { env: environment })
    const title = `mutation-nightly: ${failures.split('\n')[0]}`
    if (existing !== '') {
      console.log(`updating mutation-nightly issue #${existing}`)
      runGh(['issue', 'comment', existing, '--body-file', summaryPath], environment)
    } else {
      console.log('creating the mutation-nightly issue')
      runGh(['issue', 'create', '--title', title, '--body-file', summaryPath, '--label', 'mutation-nightly'], environment)
    }
    return 0
  }
  if (existing === '') {
    console.log('no open mutation-nightly issue')
    return 0
  }
  const body = `Mutation nightly is green again on \`${String(environment.GITHUB_SHA ?? '')}\`.\n\nRun: ${String(environment.RUN_URL ?? '')}\nClosing; the next failure opens a new issue so an open issue always means the nightly is not green.`
  runGh(['issue', 'comment', existing, '--body', body], environment)
  runGh(['issue', 'close', existing, '--reason', 'completed'], environment)
  return 0
}

/** Fail the run when the composed failure marker is non-empty. */
export function requireGreen({ environment = process.env } = {}) {
  const failuresPath = join(runnerTempOf(environment), 'nightly-failures.txt')
  if (existsSync(failuresPath) && readFileSync(failuresPath, 'utf8').trim() !== '') {
    throw new Error('mutation nightly is not green; see the mutation-nightly issue and the step summary')
  }
}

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
  const command = argv[0]
  if (command === 'resolve-paths') {
    resolvePaths({ environment, prune: argv.includes('--prune') })
    return
  }
  if (command === 'stage-worktree') { stageWorktree({ environment }); return }
  if (command === 'stage-peer') { stagePeer({ environment }); return }
  if (command === 'copy-worktree') { copyWorktree({ environment, role: optionValue(argv, '--role', 'shards') }); return }
  if (command === 'verify-node') { verifyNodeVersion({ cwd: environment.GITHUB_WORKSPACE ?? process.cwd() }); return }
  if (command === 'configure-npm-cache') { configureNpmCache({ cwd: environment.GITHUB_WORKSPACE ?? process.cwd(), env: environment }); return }
  if (command === 'resolve-deadline') { resolveDeadlineCommand({ environment }); return }
  if (command === 'build-plan') { buildPlan({ environment, home, runDir: resolveExistingRunDir(environment, home) }); return }
  if (command === 'deliver-plan') { deliverPlan({ environment, home, runDir: resolveExistingRunDir(environment, home) }); return }
  if (command === 'summarize-plan') { summarizePlan({ environment }); return }
  if (command === 'shard') {
    return runShardCommand({
      environment,
      home,
      shard: optionValue(argv, '--shard'),
      planDelivery: optionValue(argv, '--plan-delivery', 'unknown'),
      deadline: optionValue(argv, '--deadline'),
      cwd: environment.GITHUB_WORKSPACE ?? process.cwd(),
    })
  }
  if (command === 'require-shard') {
    if (environment.SHARD_OUTCOME === 'failure') throw new Error('the shard did not finish; its ledger is missing or partial')
    return
  }
  if (command === 'collect-ledgers') { return collectLedgers({ environment, runDir: resolveExistingRunDir(environment, home) }) }
  if (command === 'merge') { return mergeCommand({ environment, home, runDir: resolveExistingRunDir(environment, home) }) }
  if (command === 'floors') {
    const runDir = resolveExistingRunDir(environment, home)
    return loggedCommand({ environment, command: 'npm', args: ['run', 'test:mutation', '--', '--floors-from', join(runDir, 'merged.json')], cwd: environment.GITHUB_WORKSPACE ?? process.cwd(), logName: 'floors.log' })
  }
  if (command === 'drift') {
    const runDir = resolveExistingRunDir(environment, home)
    return loggedCommand({
      environment,
      command: process.execPath,
      args: ['scripts/evidence/mutation-cache.mjs', 'verify', '--ledger', join(runDir, 'merged.json'), '--snapshot', join(runDir, 'snapshot.json'), '--out', join(runDir, 'drift.json')],
      cwd: environment.GITHUB_WORKSPACE ?? process.cwd(),
      logName: 'drift.log',
    })
  }
  if (command === 'publish') { return publishBaseline({ environment, home, runDir: resolveExistingRunDir(environment, home), cwd: environment.GITHUB_WORKSPACE ?? process.cwd() }) }
  if (command === 'compose-summary') { return composeSummary({ environment, home }) }
  if (command === 'issue') { return issueCommand({ environment }) }
  if (command === 'require-green') { requireGreen({ environment }); return }
  throw new Error(`unknown command ${String(command)}`)
}

/** Resolve the run directory from GITHUB_OUTPUT-less context: env RUN_DIR or computed path. */
function resolveExistingRunDir(environment, home) {
  const fromEnv = String(environment.RUN_DIR ?? '').trim()
  return fromEnv !== '' ? fromEnv : runDirOf(environment, home)
}

runCli(import.meta.url, () => main())
