import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildPlan,
  collectLedgers,
  composeSummary,
  createTailBuffer,
  deadlineFrom,
  deliverPlan,
  issueCommand,
  main,
  mergeCommand,
  missingPlanReason,
  mutationStepLabels,
  publishBaseline,
  requireGreen,
  requireShard,
  resolveDeadlineCommand,
  resolvePaths,
  runDrift,
  runFloors,
  runShardCommand,
  stagePeer,
  stageWorktree,
  shardArgs,
  shardFailureReason,
  shardRunsOn,
  summarizePlan,
  writeShardSummary,
} from '../../scripts/ci/mutation-nightly.mjs'
import { main as reportMain, renderShardStatus, shardStatuses } from '../../scripts/lanes/mutation-cache.mjs'

function tempDir(prefix = 'cowork-mutation-nightly-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function stubSpawn(handler) {
  const calls = []
  const spawn = (command, args, options) => {
    calls.push({ command, args, options })
    return handler(command, args, options)
  }
  return { calls, spawn }
}

function okResult(stdout = '') {
  return { status: 0, stdout, stderr: '' }
}

function failedResult() {
  return { status: 1, stdout: '', stderr: '' }
}

function gitStageResult(args, localRepo, sha, state) {
  const isLocal = args[1] === localRepo
  if (args.includes('cat-file')) return isLocal && state.hasCommit ? okResult() : failedResult()
  if (args.includes('fetch') && isLocal) {
    state.hasCommit = true
    return okResult()
  }
  if (args.includes('rev-parse') && args.includes('HEAD')) return okResult(`${sha}\n`)
  return okResult()
}

function stageSpawn(calls, localRepo, sha, state) {
  return (command, args) => {
    calls.push(`${command} ${args.join(' ')}`)
    return command === 'git' ? gitStageResult(args, localRepo, sha, state) : okResult()
  }
}

test('resolvePaths creates and exports the run drop, prunes only old drops, and requires GITHUB_OUTPUT', () => {
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const output = join(dir, 'github-output')
    writeFileSync(output, '')
    const env = { HOME: home, GITHUB_RUN_ID: '42', GITHUB_OUTPUT: output }
    const nightly = join(home, '.cache/dsh-cowork/mutation/nightly')
    mkdirSync(join(nightly, 'old'), { recursive: true })
    mkdirSync(join(nightly, 'fresh'), { recursive: true })
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(join(nightly, 'old'), old, old)
    const runDir = resolvePaths({ environment: env, prune: true, home })
    assert.equal(runDir, join(nightly, '42'))
    assert.equal(existsSync(runDir), true)
    assert.equal(existsSync(join(nightly, 'old')), false)
    assert.equal(existsSync(join(nightly, 'fresh')), true)
    assert.match(readFileSync(output, 'utf8'), new RegExp(`^run_dir=${runDir.replaceAll('/', '\\/')}$`, 'm'))
    assert.throws(
      () => resolvePaths({ environment: { HOME: home, GITHUB_RUN_ID: '43' }, home }),
      /GITHUB_OUTPUT is not set/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deadlineFrom returns the next local 05:45 and the deadline command exports it', () => {
  const before = new Date(2026, 0, 2, 5, 44, 0)
  assert.equal(deadlineFrom(before), new Date(2026, 0, 2, 5, 45, 0, 0).toISOString())
  const atBoundary = new Date(2026, 0, 2, 5, 45, 0)
  assert.equal(deadlineFrom(atBoundary), new Date(2026, 0, 3, 5, 45, 0, 0).toISOString())
  const dir = tempDir()
  try {
    const output = join(dir, 'github-output')
    const summary = join(dir, 'summary.md')
    writeFileSync(output, '')
    const environment = { GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }
    const expected = new Date(2026, 0, 2, 5, 45, 0, 0).toISOString()
    resolveDeadlineCommand({ environment, now: before })
    assert.match(readFileSync(output, 'utf8'), new RegExp(`^deadline=${expected.replaceAll('.', '\\.')}$`, 'm'))
    assert.equal(existsSync(summary), false, 'the deadline reaches the unified summary, not a hand-written block')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shardRunsOn keeps both machines only when peer staging and plan delivery succeed', () => {
  assert.equal(shardRunsOn({ peerOutcome: 'success', deliverOutcome: 'success' }), '["self-hosted","mutation"]')
  assert.equal(shardRunsOn({ peerOutcome: 'failure', deliverOutcome: 'success' }), '["self-hosted","mutation","heavy"]')
  assert.equal(shardRunsOn({ peerOutcome: 'success', deliverOutcome: 'failure' }), '["self-hosted","mutation","heavy"]')
  const dir = tempDir()
  try {
    const output = join(dir, 'github-output')
    const summary = join(dir, 'summary.md')
    writeFileSync(output, '')
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    writeFileSync(join(runDir, 'plan.json'), JSON.stringify({
      shards: [{ index: 0, files: ['a.ts'], mutants: [{}, {}], estimatedDurationMs: 60_000 }],
    }))
    const originalError = console.error
    const errors = []
    console.error = (line) => errors.push(String(line))
    try {
      summarizePlan({
        environment: {
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: summary,
          GITHUB_EVENT_NAME: 'schedule',
          GITHUB_SHA: 'a'.repeat(40),
          GITHUB_REPOSITORY: 'owner/repo',
          GITHUB_RUN_ID: '7',
          RUN_DIR: runDir,
          LOCAL_REPO: '/local/repo',
          PEER_HOST: 'macbook',
          PEER_OUTCOME: 'failure',
          SYNC_OUTCOME: 'success',
          DELIVER_OUTCOME: 'success',
          DEADLINE: '2026-01-02T05:45:00.000Z',
          STEP_OUTCOMES: JSON.stringify({
            paths: { outcome: 'success' },
            peer: { outcome: 'failure' },
            deliver: { outcome: 'success' },
          }),
          SHARDS: '6',
        },
      })
    } finally {
      console.error = originalError
    }
    assert.match(readFileSync(output, 'utf8'), /^shards_runs_on=\["self-hosted","mutation","heavy"\]$/m)
    assert.match(errors.join('\n'), /::warning::the peer is not ready for shards/u)
    const document = readFileSync(summary, 'utf8')
    assert.match(document, /^## Plan the mutation shards$/m)
    assert.match(document, /^⚠️ degraded — peer not ready for shards/m)
    assert.match(document, /^- deadline: 2026-01-02T05:45:00\.000Z$/m)
    assert.match(document, /<details><summary>Shard plan \(1 shards\)<\/summary>/u)
    assert.match(document, /<details><summary>Shard placement<\/summary>/u)
    assert.match(document, /### Artifacts\n\n- none/u)

    const failedSummary = join(dir, 'failed-summary.md')
    summarizePlan({
      environment: {
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: failedSummary,
        GITHUB_SHA: 'a'.repeat(40),
        GITHUB_RUN_ID: '7',
        RUN_DIR: runDir,
        STEP_OUTCOMES: JSON.stringify({ stage: { outcome: 'failure' } }),
        SHARDS: '6',
      },
    })
    assert.match(readFileSync(failedSummary, 'utf8'), /^❌ failed — Prepare run worktree \(failure\)$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mutation nightly step labels come from the workflow YAML and match the helper', () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const workflowSource = readFileSync(join(root, '.github/workflows/mutation-nightly.yml'), 'utf8')
  const reporting = { plan: new Set(['summarize']), shards: new Set(['summary']), collect: new Set() }
  for (const job of ['plan', 'shards', 'collect']) {
    const start = workflowSource.split('\n').findIndex((line) => line === `  ${job}:`)
    const lines = workflowSource.split('\n')
    const end = lines.findIndex((line, index) => index > start && /^  [a-z][a-z0-9-]*:$/u.test(line))
    const block = lines.slice(start, end === -1 ? lines.length : end).join('\n')
    const entries = [...block.matchAll(/^      - name: (.+)\n((?:        .*\n)*)/gmu)]
      .map((match) => ({ name: match[1].trim(), id: /^        id: (\S+)$/mu.exec(match[2])?.[1] }))
      .filter((entry) => entry.id !== undefined && !reporting[job].has(entry.id))
    const expected = Object.fromEntries(entries.map((entry) => [entry.id, entry.name]))
    assert.deepEqual(mutationStepLabels(job), expected, `${job} labels must match the workflow YAML`)
  }
  assert.throws(() => {
    const stale = mutationStepLabels('plan')
    stale.plan = 'Prepare shard plan (stale)'
    assert.deepEqual(stale, mutationStepLabels('plan'))
  }, 'a stale hand-written label must turn the step-list guard red')
})

test('deliverPlan verifies the peer hash and rejects a missing plan or mismatched copy', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    const plan = join(runDir, 'plan.json')
    writeFileSync(plan, '{"shards":6}\n')
    const expected = createHash('sha256').update(readFileSync(plan)).digest('hex')
    const environment = { PEER_HOST: 'macbook', GITHUB_RUN_ID: '9' }

    const matching = stubSpawn((command, args) => command === 'ssh' && args[1].startsWith('shasum')
      ? { status: 0, stdout: `${expected}  remote\n`, stderr: '' }
      : { status: 0, stdout: '', stderr: '' })
    deliverPlan({ environment, home: dir, runDir, spawn: matching.spawn })
    assert.deepEqual(matching.calls.map((call) => call.command), ['ssh', 'scp', 'ssh'])

    const mismatch = stubSpawn((command, args) => command === 'ssh' && args[1].startsWith('shasum')
      ? { status: 0, stdout: `${'0'.repeat(64)}  remote\n`, stderr: '' }
      : { status: 0, stdout: '', stderr: '' })
    assert.throws(
      () => deliverPlan({ environment, home: dir, runDir, spawn: mismatch.spawn }),
      /the peer plan hash does not match/,
    )
    assert.throws(
      () => deliverPlan({ environment, home: dir, runDir: join(dir, 'empty'), spawn: mismatch.spawn }),
      /the shard plan is missing on this machine/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildPlan adds the previous ledger only when present and surfaces a failed plan', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    const home = join(dir, 'home')
    mkdirSync(join(home, '.cache/dsh-cowork/mutation'), { recursive: true })
    const environment = { SHARDS: '6', HOME: home }
    const first = stubSpawn(() => ({ status: 0, stdout: '', stderr: '' }))
    buildPlan({ environment, home, runDir, cwd: dir, spawn: first.spawn })
    assert.ok(first.calls[0].args.includes('--shards'))
    assert.ok(!first.calls[0].args.includes('--from'), 'the first night weights by mutant count')

    const previous = join(home, '.cache/dsh-cowork/mutation/latest-ledger.json')
    writeFileSync(previous, '{}\n')
    const second = stubSpawn(() => ({ status: 0, stdout: '', stderr: '' }))
    buildPlan({ environment, home, runDir, cwd: dir, spawn: second.spawn })
    assert.ok(second.calls[0].args.includes('--from'))
    assert.ok(second.calls[0].args.includes(previous))

    const failed = stubSpawn(() => ({ status: 4, stdout: '', stderr: 'boom' }))
    assert.throws(
      () => buildPlan({ environment, home, runDir, cwd: dir, spawn: failed.spawn }),
      /npm run test:mutation plan failed \(exit 4\)/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('shardFailureReason, missingPlanReason, and requireGreen describe failures', () => {
  assert.equal(shardFailureReason({ code: 0, log: 'FAIL test:mutation: x' }), '')
  assert.equal(shardFailureReason({ code: 3, log: 'FAIL test:mutation: x' }), '')
  assert.equal(
    shardFailureReason({ code: 1, log: 'noise\nFAIL test:mutation: first\nFAIL test:mutation: last\n' }),
    'FAIL test:mutation: last',
  )
  assert.match(
    shardFailureReason({ code: 2, log: 'noise\n', runner: 'mac-mini' }),
    /shard exited with code 2; see the shard log on mac-mini/,
  )
  const long = `FAIL test:mutation: ${'x'.repeat(400)}`
  assert.equal(shardFailureReason({ code: 1, log: long }).length, 300)
  assert.match(
    missingPlanReason({ plan: '/tmp/plan.json', delivery: 'failure' }),
    /the shard plan did not reach this runner \(\/tmp\/plan\.json\); the plan job's peer delivery was failure/,
  )
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'nightly-failures.txt'), 'shard 1/6: failed\n')
    assert.throws(
      () => requireGreen({ environment: { RUNNER_TEMP: dir } }),
      /mutation nightly is not green/,
    )
    writeFileSync(join(dir, 'nightly-failures.txt'), '')
    assert.doesNotThrow(() => requireGreen({ environment: { RUNNER_TEMP: dir } }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runShardCommand writes meta and the exit output even when the plan never arrived', async () => {
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const output = join(dir, 'github-output')
    const summary = join(dir, 'summary.md')
    writeFileSync(output, '')
    const environment = {
      HOME: home,
      GITHUB_RUN_ID: '11',
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_SHA: 'b'.repeat(40),
      RUNNER_NAME: 'macbook-mutation',
      SHARDS: '6',
    }
    const code = await runShardCommand({
      environment,
      home,
      shard: 2,
      planDelivery: 'failure',
      deadline: '2026-01-02T05:45:00.000Z',
      cwd: dir,
    })
    assert.equal(code, 1)
    const runDir = join(home, '.cache/dsh-cowork/mutation/nightly/11')
    const meta = JSON.parse(readFileSync(join(runDir, 'meta-2.json'), 'utf8'))
    assert.equal(meta.shard, 2)
    assert.equal(meta.exitCode, 1)
    assert.match(meta.reason, /the shard plan did not reach this runner/u)
    assert.match(readFileSync(output, 'utf8'), /^exit_code=1$/m)
    assert.equal(existsSync(summary), false, 'the shard run no longer writes a hand-written summary')
    writeShardSummary({
      environment: {
        ...environment,
        GITHUB_STEP_SUMMARY: summary,
        SHARD: '2',
        DEADLINE: '2026-01-02T05:45:00.000Z',
        PLAN_DELIVERY: 'failure',
        STEP_OUTCOMES: JSON.stringify({
          copy: { outcome: 'success' },
          run: { outcome: 'failure' },
          require: { outcome: 'success' },
        }),
      },
      home,
    })
    const document = readFileSync(summary, 'utf8')
    assert.match(document, /^## Run mutation shard 2 of 6$/m)
    assert.match(document, /^❌ failed — /m)
    assert.match(document, /the shard plan did not reach this runner/u)
    assert.match(document, /^### Inputs$/m)
    assert.match(document, /^### Results$/m)
    assert.match(document, /^### Artifacts$/m)
    assert.match(document, /\| shard ledger \| failed \|/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('collectLedgers warns when the peer drop is unreadable and merge writes a failed ledger marker', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    const environment = { PEER_HOST: 'macbook', GITHUB_RUN_ID: '12' }
    const originalError = console.error
    const errors = []
    console.error = (line) => errors.push(String(line))
    try {
      const failed = stubSpawn((command) => command === 'rsync'
        ? { status: 1, stdout: '', stderr: 'offline\n' }
        : { status: 0, stdout: 'total 0\n', stderr: '' })
      assert.equal(collectLedgers({ environment, runDir, spawn: failed.spawn }), 0)
    } finally {
      console.error = originalError
    }
    assert.match(errors.join('\n'), /::warning::could not read the peer drop; using this machine's ledgers/)

    const output = join(dir, 'github-output')
    writeFileSync(output, '')
    const mergeEnv = { ...environment, GITHUB_OUTPUT: output, HOME: dir, RUNNER_TEMP: dir }
    assert.equal(mergeCommand({ environment: mergeEnv, home: dir, runDir, cwd: dir }), 1)
    assert.match(readFileSync(output, 'utf8'), /^exit_code=1$/m)

    mkdirSync(join(dir, '.cache/dsh-cowork/mutation'), { recursive: true })
    writeFileSync(join(runDir, 'shard-1.json'), '{}\n')
    writeFileSync(join(runDir, 'plan.json'), '{}\n')
    const mergedPath = join(runDir, 'merged.json')
    const mergeSpawn = stubSpawn((command, args) => {
      if (command === 'npm') {
        writeFileSync(mergedPath, '{"merged":true}\n')
        return { status: 0, stdout: 'merge ok\n', stderr: '' }
      }
      return { status: 0, stdout: '', stderr: '' }
    })
    assert.equal(mergeCommand({ environment: mergeEnv, home: dir, runDir, cwd: dir, spawn: mergeSpawn.spawn }), 0)
    assert.equal(existsSync(join(dir, '.cache/dsh-cowork/mutation/latest-ledger.json')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('merge keeps output above 1 MiB on disk and preserves the child exit code', () => {
  const dir = tempDir()
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const npm = join(bin, 'npm')
    writeFileSync(npm, [
      `#!${process.execPath}`,
      "const { writeSync } = require('node:fs')",
      "writeSync(1, 'x'.repeat(1100000) + '\\n')",
      "writeSync(2, 'merge failed tail\\n')",
      'process.exit(7)',
      '',
    ].join('\n'))
    chmodSync(npm, 0o755)
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    writeFileSync(join(runDir, 'plan.json'), '{}\n')
    writeFileSync(join(runDir, 'shard-1.json'), '{}\n')
    const output = join(dir, 'github-output')
    writeFileSync(output, '')
    const environment = {
      ...process.env,
      HOME: dir,
      GITHUB_RUN_ID: '14',
      GITHUB_OUTPUT: output,
      RUNNER_TEMP: dir,
      PATH: `${bin}:${process.env.PATH ?? ''}`,
    }
    const originalWrite = process.stdout.write
    process.stdout.write = () => true
    let code
    try {
      code = mergeCommand({ environment, home: dir, runDir, cwd: dir })
    } finally {
      process.stdout.write = originalWrite
    }
    assert.equal(code, 7)
    const log = readFileSync(join(dir, 'merge.log'), 'utf8')
    assert.ok(log.length > 1_000_000, 'the merge log keeps output above the old 1 MiB buffer')
    assert.match(log, /merge failed tail/u)
    assert.match(readFileSync(output, 'utf8'), /^exit_code=7$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composeSummary reports missing shards, drift, floors, and publish failures in the marker', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    const summary = join(dir, 'job-summary.md')
    writeFileSync(summary, '')
    const environment = {
      RUN_DIR: runDir,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: summary,
      SHARDS: '6',
      GITHUB_SHA: 'c'.repeat(40),
      RUN_URL: 'https://github.com/owner/repo/actions/runs/5',
      PLAN_RESULT: 'failure',
      SHARD_RESULT: 'failure',
      MERGE_EXIT: '1',
      PUBLISH_OUTCOME: 'failure',
      SYNC_OUTCOME: 'failure',
      PLAN_PEER: 'failure',
    }
    assert.equal(composeSummary({ environment, home: dir }), 1)
    const failures = readFileSync(join(dir, 'nightly-failures.txt'), 'utf8')
    assert.match(failures, /plan job: failure/u)
    assert.match(failures, /shard jobs: failure/u)
    assert.match(failures, /merge: exit 1/u)
    assert.match(failures, /baseline publish: failure/u)
    assert.match(failures, /shard \d+\/6: no meta or ledger/u)
    const document = readFileSync(summary, 'utf8')
    assert.match(document, /^## Collect and publish the mutation results$/m)
    assert.match(document, /^❌ failed — 10 failure\(s\):/m)
    assert.match(document, /^### Inputs$/m)
    assert.match(document, /^- run: https:\/\/github\.com\/owner\/repo\/actions\/runs\/5$/m)
    assert.match(document, /^### Results$/m)
    assert.match(document, /^\| plan job \| failure \|/m)
    assert.match(document, /<details><summary>Shard status<\/summary>/u)
    assert.match(document, /^### Artifacts$/m)
    assert.equal(readFileSync(join(dir, 'nightly-summary.md'), 'utf8'), document, 'the issue body uses the unified summary')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composeSummary goes green when every shard, floor, drift, and publish succeeds', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    for (let shard = 1; shard <= 6; shard += 1) {
      writeFileSync(join(runDir, `meta-${shard}.json`), JSON.stringify({
        shard, exitCode: 0, deadline: 'd', head: 'h', runner: `runner-${shard}`, reason: '',
      }))
      writeFileSync(join(runDir, `shard-${shard}.json`), JSON.stringify({
        complete: true, durationMs: 60_000, summary: { mutants: 3 },
      }))
    }
    writeFileSync(join(runDir, 'drift.json'), '{"drift":0}\n')
    const summary = join(dir, 'job-summary.md')
    writeFileSync(summary, '')
    const environment = {
      RUN_DIR: runDir,
      RUNNER_TEMP: dir,
      GITHUB_STEP_SUMMARY: summary,
      SHARDS: '6',
      GITHUB_SHA: 'c'.repeat(40),
      RUN_URL: 'https://github.com/owner/repo/actions/runs/5',
      PLAN_RESULT: 'success',
      SHARD_RESULT: 'success',
      MERGE_EXIT: '0',
      FLOORS_OUTCOME: 'success',
      DRIFT_OUTCOME: 'success',
      PUBLISH_OUTCOME: 'success',
      SYNC_OUTCOME: 'success',
      PLAN_PEER: 'success',
    }
    assert.equal(composeSummary({ environment, home: dir }), 0)
    assert.equal(readFileSync(join(dir, 'nightly-failures.txt'), 'utf8'), '')
    const passed = readFileSync(summary, 'utf8')
    assert.match(passed, /^✅ passed — every shard completed/m)
    assert.match(passed, /^\| shard 1\/6 \| complete \|/m)
    assert.match(passed, /<details><summary>Run drop files \(13\)<\/summary>/u)

    const degradedSummary = join(dir, 'degraded.md')
    writeFileSync(degradedSummary, '')
    assert.equal(composeSummary({
      environment: { ...environment, GITHUB_STEP_SUMMARY: degradedSummary, SYNC_OUTCOME: 'failure' },
      home: dir,
    }), 0)
    const degraded = readFileSync(degradedSummary, 'utf8')
    assert.match(degraded, /^⚠️ degraded — night is green with a degraded peer \(peer cache sync: failure\)$/m)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('issueCommand opens, updates, and closes the mutation-nightly issue with the shared template', () => {
  const dir = tempDir()
  try {
    const { log, env: ghEnv } = fakeGh(dir)
    const runDir = join(dir, 'run')
    writeCompleteShards(runDir, 6)
    const greenEnv = {
      ...ghEnv,
      RUNNER_TEMP: dir,
      RUN_DIR: runDir,
      GH_REPO: 'owner/repo',
      GITHUB_SHA: 'd'.repeat(40),
      GITHUB_EVENT_NAME: 'schedule',
      RUN_URL: 'https://github.com/owner/repo/actions/runs/6',
      SHARDS: '6',
      MERGE_EXIT: '0',
      FLOORS_OUTCOME: 'success',
      DRIFT_OUTCOME: 'success',
      SHARD_RESULT: 'success',
      PLAN_RESULT: 'success',
      STEP_OUTCOMES: JSON.stringify({ floors: { outcome: 'success' } }),
    }
    const redEnv = {
      ...greenEnv,
      FLOORS_OUTCOME: 'failure',
      FLOORS_EXIT: '1',
      STEP_OUTCOMES: JSON.stringify({ floors: { outcome: 'failure' } }),
    }
    issueCommand({ environment: redEnv })
    let calls = readFileSync(log, 'utf8')
    assert.match(calls, /label create mutation-nightly --force/u)
    assert.match(calls, /issue create --title mutation-nightly: main is red/u)
    assert.match(calls, /--label mutation-nightly/u)
    assert.match(calls, /## mutation-nightly failed on main/u)
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 1 gate\(s\) failed/u)
    assert.match(calls, /### Failed steps\n- Require mutation floors \(failure\)/u)
    assert.match(calls, /floors \(failed\): floors: failure/u)

    writeFileSync(log, '')
    issueCommand({ environment: { ...redEnv, FAKE_GH_ISSUES: issueList([42]) } })
    calls = readFileSync(log, 'utf8')
    assert.match(calls, /issue edit 42 --title mutation-nightly: main is red --body /u)
    assert.match(calls, /issue comment 42 --body /u)
    assert.doesNotMatch(calls, /issue create/u)

    writeFileSync(log, '')
    issueCommand({ environment: { ...greenEnv, FAKE_GH_ISSUES: issueList([42]) } })
    calls = readFileSync(log, 'utf8')
    assert.match(calls, /issue comment 42 --body /u)
    assert.match(calls, /issue close 42 --reason completed/u)
    assert.match(calls, /Commit: dddddddddddddddddddddddddddddddddddddddd/u)
    assert.match(calls, /Run: https:\/\/github\.com\/owner\/repo\/actions\/runs\/6/u)

    writeFileSync(log, '')
    issueCommand({ environment: greenEnv })
    calls = readFileSync(log, 'utf8')
    assert.doesNotMatch(calls, /issue (?:create|edit|comment|close)/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** Build a gh issue list payload from issue numbers and one author login. */
function issueList(numbers, author = 'github-actions[bot]') {
  return JSON.stringify(numbers.map((number, index) => ({
    number,
    author: { login: author },
    createdAt: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00Z`,
  })))
}

/** Write a fake gh binary that logs calls and serves issue list JSON. */
function fakeGh(dir) {
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const gh = join(bin, 'gh')
  writeFileSync(gh, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$*" >> "$FAKE_GH_LOG"',
    'if [ -n "${FAKE_GH_FAIL:-}" ] && [ "${1:-} ${2:-}" = "$FAKE_GH_FAIL" ]; then echo boom >&2; exit 1; fi',
    'if [ "${1:-}" = "api" ] && [ "${2:-}" = "user" ]; then printf "%s" "${FAKE_GH_LOGIN:-github-actions[bot]}"; exit 0; fi',
    'if [ "${1:-}" = "issue" ] && [ "${2:-}" = "list" ]; then printf "%s" "${FAKE_GH_ISSUES:-[]}"; exit 0; fi',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(gh, 0o755)
  const log = join(dir, 'gh.log')
  writeFileSync(log, '')
  return {
    bin,
    log,
    env: {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      FAKE_GH_LOG: log,
    },
  }
}

/** Write complete shard meta and ledger files for a green run drop. */
function writeCompleteShards(runDir, shards) {
  mkdirSync(runDir, { recursive: true })
  for (let shard = 1; shard <= shards; shard += 1) {
    writeFileSync(join(runDir, `meta-${shard}.json`), JSON.stringify({
      shard, exitCode: 0, deadline: 'd', head: 'd', runner: `runner-${shard}`, reason: '', stage: 'run', signal: null,
    }))
    writeFileSync(join(runDir, `shard-${shard}.json`), JSON.stringify({
      complete: true, durationMs: 60_000, summary: { mutants: 3 },
    }))
  }
  writeFileSync(join(runDir, 'drift.json'), '{"drift":0}\n')
  writeFileSync(join(runDir, 'merged.json'), '{"startedAt":"2026-01-01T00:00:00Z","perFile":{}}\n')
}

test('publishBaseline forwards the ledger, cache, sha, and run id and returns its status', () => {
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const runDir = join(dir, 'run')
    const environment = { GITHUB_SHA: 'e'.repeat(40), GITHUB_RUN_ID: '77' }
    const ok = stubSpawn(() => ({ status: 0, stdout: '', stderr: '' }))
    assert.equal(publishBaseline({ environment, home, runDir, cwd: dir, spawn: ok.spawn }), 0)
    assert.equal(ok.calls[0].command, process.execPath)
    const args = ok.calls[0].args
    assert.equal(args[0], 'scripts/ci/publish-mutation-baseline.mjs')
    assert.equal(args[args.indexOf('--ledger') + 1], join(runDir, 'merged.json'))
    assert.equal(args[args.indexOf('--cache-dir') + 1], join(home, '.cache/dsh-cowork/mutation'))
    assert.equal(args[args.indexOf('--sha') + 1], 'e'.repeat(40))
    assert.equal(args[args.indexOf('--run-id') + 1], '77')
    const failed = stubSpawn(() => ({ status: 5, stdout: '', stderr: '' }))
    assert.equal(publishBaseline({ environment, home, runDir, cwd: dir, spawn: failed.spawn }), 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the mutation-nightly CLI rejects an unknown command', async () => {
  await assert.rejects(
    () => main(['not-a-command'], { environment: {} }),
    /unknown command not-a-command/,
  )
})

test('the shard status report brief mode logs counts and failure lines only', () => {
  const dir = tempDir()
  try {
    for (let shard = 1; shard <= 3; shard += 1) {
      writeFileSync(join(dir, `meta-${shard}.json`), JSON.stringify({
        shard, exitCode: shard === 2 ? 1 : 0, deadline: 'd', head: 'h', runner: 'r', reason: '',
      }))
      writeFileSync(join(dir, `shard-${shard}.json`), JSON.stringify({
        complete: true, durationMs: 60_000, summary: { mutants: 3 },
      }))
    }
    writeFileSync(join(dir, 'meta-3.json'), JSON.stringify({
      shard: 3, exitCode: 3, deadline: 'd', head: 'h', runner: 'r', reason: '',
    }))
    writeFileSync(join(dir, 'shard-3.json'), JSON.stringify({
      complete: false, durationMs: 60_000, summary: { mutants: 1 },
    }))
    let output = ''
    const status = reportMain(['report', '--run-dir', dir, '--shards', '3', '--brief'], {
      log: (line) => { output += `${line}\n` },
    })
    assert.equal(status, 0)
    assert.match(output, /^shard report: 3 shard\(s\): 2 complete, 1 partial, 0 missing or unreadable$/m)
    assert.match(output, /shard 2\/3: r exited 1 after writing a complete ledger/u)
    assert.match(output, /shard 3\/3: partial ledger from r/u)
    assert.doesNotMatch(output, /\| shard \| runner/, 'brief mode leaves the table to the summary')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stageWorktree clones the local checkout, fetches only when the commit is missing, and rejects an empty repo path', () => {
  assert.throws(
    () => stageWorktree({ environment: { GITHUB_SHA: 'a'.repeat(40) }, home: '/tmp', spawn: stubSpawn(() => ({ status: 0, stdout: '', stderr: '' })).spawn }),
    /LOCAL_REPO is empty; set the HEAVY_REPO_PATH repository variable or pass repo_path/,
  )
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const localRepo = join(dir, 'local')
    mkdirSync(localRepo)
    const sha = 'a'.repeat(40)
    const calls = []
    const state = { hasCommit: false }
    const spawn = stageSpawn(calls, localRepo, sha, state)
    const stage = stageWorktree({ environment: { LOCAL_REPO: localRepo, GITHUB_SHA: sha, HOME: home }, home, cwd: dir, spawn })
    assert.equal(stage, join(home, '.cache/dsh-cowork/mutation/repo'))
    assert.ok(calls.some((line) => line.startsWith(`git -C ${localRepo} fetch --no-tags origin`)))
    assert.ok(calls.some((line) => line.startsWith(`git clone --no-hardlinks --quiet ${localRepo} ${stage}`)))
    assert.ok(calls.some((line) => line.includes(`git -C ${stage} checkout --quiet --force --detach ${sha}`)))
    assert.ok(calls.some((line) => line.includes(`git -C ${stage} clean -ffdxq -e node_modules -e .dsh-cowork`)))

    const neverFetched = (command, args) => (command === 'git' && args.includes('cat-file') ? failedResult() : okResult())
    assert.throws(
      () => stageWorktree({
        environment: { LOCAL_REPO: localRepo, GITHUB_SHA: sha, HOME: home },
        home,
        cwd: dir,
        spawn: neverFetched,
      }),
      /is not in .* after the fetch/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stagePeer mirrors the stage over SSH and prunes the peer run drops', () => {
  assert.throws(
    () => stagePeer({ environment: {}, home: '/tmp', spawn: stubSpawn(() => ({ status: 0, stdout: '', stderr: '' })).spawn }),
    /PEER_HOST is not set/,
  )
  const result = stubSpawn(() => ({ status: 0, stdout: '', stderr: '' }))
  stagePeer({ environment: { PEER_HOST: 'macbook' }, home: '/home/runner', spawn: result.spawn })
  assert.deepEqual(result.calls.map((call) => call.command), ['ssh', 'rsync', 'ssh'])
  assert.match(result.calls[0].args[1], /mkdir -p \.cache\/dsh-cowork\/mutation/u)
  assert.match(result.calls[1].args.join(' '), /macbook:\.cache\/dsh-cowork\/mutation\/repo\//u)
  assert.match(result.calls[2].args[1], /mtime \+30 -exec rm -rf/u)
  const failed = stubSpawn(() => ({ status: 1, stdout: '', stderr: 'ssh refused' }))
  assert.throws(
    () => stagePeer({ environment: { PEER_HOST: 'macbook' }, home: '/home/runner', spawn: failed.spawn }),
    /ssh macbook failed: ssh refused/,
  )
})

test('shardArgs keeps the nightly slice cold and pins the plan, deadline, and ledger output', () => {
  const args = shardArgs({ shard: 2, shards: 6, plan: '/run/plan.json', deadline: '2026-01-02T05:45:00.000Z', json: '/run/shard-2.json' })
  assert.deepEqual(args, [
    'run', 'test:mutation', '--',
    '--shard', '2/6',
    '--plan', '/run/plan.json',
    '--no-cache-read',
    '--deadline-at', '2026-01-02T05:45:00.000Z',
    '--json', '/run/shard-2.json',
  ])
  assert.ok(!args.includes('--cache-read'), 'a nightly slice must never read the result cache')
})

test('requireShard rejects only a failed shard run', () => {
  assert.doesNotThrow(() => requireShard({ environment: { SHARD_OUTCOME: 'success' } }))
  assert.doesNotThrow(() => requireShard({ environment: {} }))
  assert.throws(
    () => requireShard({ environment: { SHARD_OUTCOME: 'failure' } }),
    /the shard did not finish; its ledger is missing or partial/,
  )
})

test('runFloors and runDrift run their commands, return the exit code, and capture logs', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    mkdirSync(runDir)
    const environment = { RUNNER_TEMP: dir }
    const floors = stubSpawn((command, args) => {
      assert.equal(command, 'npm')
      assert.deepEqual(args.slice(0, 4), ['run', 'test:mutation', '--', '--floors-from'])
      return { status: 1, stdout: '', stderr: 'below floor\n' }
    })
    assert.equal(runFloors({ environment, home: dir, runDir, cwd: dir, spawn: floors.spawn }), 1)
    assert.equal(floors.calls[0].args.at(-1), join(runDir, 'merged.json'))
    assert.match(readFileSync(join(dir, 'floors.log'), 'utf8'), /below floor/)

    const drift = stubSpawn((command, args) => {
      assert.equal(command, process.execPath)
      assert.equal(args[0], 'scripts/lanes/mutation-cache.mjs')
      assert.deepEqual(args.slice(1, 5), ['verify', '--ledger', join(runDir, 'merged.json'), '--snapshot'])
      return { status: 0, stdout: 'cache-check: drift 0\n', stderr: '' }
    })
    assert.equal(runDrift({ environment, home: dir, runDir, cwd: dir, spawn: drift.spawn }), 0)
    assert.equal(drift.calls[0].args[5], join(runDir, 'snapshot.json'))
    assert.equal(drift.calls[0].args[6], '--out')
    assert.equal(drift.calls[0].args[7], join(runDir, 'drift.json'))
    assert.match(readFileSync(join(dir, 'drift.log'), 'utf8'), /cache-check: drift 0/)

    const failedDrift = stubSpawn(() => ({ status: 2, stdout: '', stderr: 'drift 3\n' }))
    assert.equal(runDrift({ environment, home: dir, runDir, cwd: dir, spawn: failedDrift.spawn }), 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createTailBuffer keeps only a bounded tail of lines and line length', () => {
  const tail = createTailBuffer({ maxLines: 3, maxBytes: 100, maxLine: 10 })
  tail.push(`${'a'.repeat(20)}\nsecond\nthird\nfourth\n`)
  assert.equal(tail.text(), 'second\nthird\nfourth')
  tail.push(`${'x'.repeat(100000)}`)
  assert.ok(tail.text().split('\n').every((line) => line.length <= 10))
})

/** Build the common issueCommand environment for one test drop. */
function issueEnv(dir, runDir, overrides = {}) {
  return {
    ...fakeGh(dir).env,
    RUNNER_TEMP: dir,
    RUN_DIR: runDir,
    SHARDS: '1',
    GITHUB_SHA: 'd'.repeat(40),
    RUN_URL: 'https://github.com/owner/repo/actions/runs/6',
    PLAN_RESULT: 'success',
    SHARD_RESULT: 'failure',
    STEP_OUTCOMES: JSON.stringify({}),
    ...overrides,
  }
}

test('writeShardSummary records the preparation stage when a shard leaves no meta', () => {
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const output = join(dir, 'github-output')
    const summary = join(dir, 'summary.md')
    writeFileSync(output, '')
    writeFileSync(summary, '')
    writeShardSummary({
      environment: {
        HOME: home,
        GITHUB_RUN_ID: '21',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_SHA: 'a'.repeat(40),
        SHARD: '2',
        SHARDS: '6',
        DEADLINE: '2026-01-02T05:45:00.000Z',
        STEP_OUTCOMES: JSON.stringify({ copy: { outcome: 'success' }, install: { outcome: 'failure' } }),
      },
      home,
    })
    const meta = JSON.parse(readFileSync(join(home, '.cache/dsh-cowork/mutation/nightly/21/meta-2.json'), 'utf8'))
    assert.equal(meta.stage, 'install')
    assert.equal(meta.exitCode, null)
    assert.match(meta.reason, /install step failed/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a copy-step failure with no shard meta is recorded as stage copy and classified as infrastructure', () => {
  const dir = tempDir()
  try {
    const home = join(dir, 'home')
    const output = join(dir, 'github-output')
    const summary = join(dir, 'summary.md')
    writeFileSync(output, '')
    writeFileSync(summary, '')
    writeShardSummary({
      environment: {
        HOME: home,
        GITHUB_RUN_ID: '23',
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_SHA: 'a'.repeat(40),
        SHARD: '1',
        SHARDS: '1',
        DEADLINE: '2026-01-02T05:45:00.000Z',
        STEP_OUTCOMES: JSON.stringify({ copy: { outcome: 'failure' }, node: { outcome: 'skipped' } }),
      },
      home,
    })
    const runDir = join(home, '.cache/dsh-cowork/mutation/nightly/23')
    const meta = JSON.parse(readFileSync(join(runDir, 'meta-1.json'), 'utf8'))
    assert.equal(meta.stage, 'copy')
    assert.match(meta.reason, /copy step failed \(failure\)/u)
    writeFileSync(join(runDir, 'merged.json'), '{"perFile":{}}\n')
    const { log } = fakeGh(dir)
    issueCommand({ environment: issueEnv(dir, runDir) })
    const calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Failure class:\*\* infrastructure/u)
    assert.doesNotMatch(calls, /\*\*Failure class:\*\* gate fault/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the mutation issue keeps the fixed title and classifies a normal exit 1 shard as product', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    writeCompleteShards(runDir, 1)
    writeFileSync(join(runDir, 'meta-1.json'), JSON.stringify({
      shard: 1, exitCode: 1, signal: null, stage: 'run', deadline: 'd', head: 'h', runner: 'mac-mini', reason: `FAIL test:mutation: ${'z'.repeat(900)}`,
    }))
    const { log } = fakeGh(dir)
    issueCommand({ environment: issueEnv(dir, runDir) })
    const calls = readFileSync(log, 'utf8')
    assert.match(calls, /issue create --title mutation-nightly: main is red /u)
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 1 gate\(s\) failed/u)
    assert.match(calls, /shard 1\/1 \(failed\): shard 1\/1: mac-mini exited 1 after writing a complete ledger: FAIL test:mutation/u)
    assert.match(calls, /\*\*Failure class:\*\* product/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a shard with no ledger is a gate fault and a preparation-stage shard is infrastructure', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    writeCompleteShards(runDir, 1)
    writeFileSync(join(runDir, 'meta-1.json'), JSON.stringify({
      shard: 1, exitCode: 1, signal: null, stage: 'run', deadline: 'd', head: 'h', runner: 'mac-mini', reason: 'FAIL test:mutation: x',
    }))
    rmSync(join(runDir, 'shard-1.json'))
    const { log } = fakeGh(dir)
    issueCommand({ environment: issueEnv(dir, runDir) })
    let calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 1 gate\(s\) failed/u)
    assert.match(calls, /\*\*Failure class:\*\* gate fault/u)
    assert.match(calls, /ledger missing: shard 1 ledger missing/u)

    const prepDir = join(dir, 'prep-run')
    mkdirSync(prepDir)
    writeFileSync(join(prepDir, 'meta-1.json'), JSON.stringify({
      shard: 1, exitCode: null, signal: null, stage: 'install', deadline: 'd', head: 'h', runner: 'mac-mini', reason: 'shard install step failed (failure)',
    }))
    writeFileSync(join(prepDir, 'merged.json'), '{"perFile":{}}\n')
    writeFileSync(log, '')
    issueCommand({ environment: issueEnv(dir, prepDir) })
    calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 1 gate\(s\) failed/u)
    assert.match(calls, /\*\*Failure class:\*\* infrastructure/u)

    const signalDir = join(dir, 'signal-run')
    writeCompleteShards(signalDir, 1)
    writeFileSync(join(signalDir, 'meta-1.json'), JSON.stringify({
      shard: 1, exitCode: 1, signal: 'SIGKILL', stage: 'run', deadline: 'd', head: 'h', runner: 'mac-mini', reason: 'killed',
    }))
    writeFileSync(log, '')
    issueCommand({ environment: issueEnv(dir, signalDir) })
    calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 1 gate\(s\) failed/u)
    assert.match(calls, /\*\*Failure class:\*\* gate fault/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('skipped floors, drift, plan, and shard outcomes are diagnostics, not failed gates', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    writeCompleteShards(runDir, 1)
    const { log } = fakeGh(dir)
    issueCommand({
      environment: issueEnv(dir, runDir, {
        MERGE_EXIT: '1',
        FLOORS_OUTCOME: 'skipped',
        DRIFT_OUTCOME: 'skipped',
        SHARD_RESULT: 'success',
        STEP_OUTCOMES: JSON.stringify({ merge: { outcome: 'failure' }, floors: { outcome: 'skipped' }, drift: { outcome: 'skipped' } }),
      }),
    })
    let calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 1 step\(s\) failed, 1 gate\(s\) failed/u)
    assert.match(calls, /\*\*Failure class:\*\* product/u)
    assert.match(calls, /floors did not run \(skipped\)/u)
    assert.match(calls, /cache drift did not run \(skipped\)/u)
    assert.doesNotMatch(calls, /floors \(failed\)|cache drift \(failed\)/u)

    writeFileSync(log, '')
    issueCommand({
      environment: issueEnv(dir, runDir, {
        PLAN_RESULT: 'failure',
        SHARD_RESULT: 'skipped',
        MERGE_EXIT: '0',
        STEP_OUTCOMES: JSON.stringify({ merge: { outcome: 'skipped' } }),
      }),
    })
    calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 0 gate\(s\) failed/u)
    assert.match(calls, /\*\*Failure class:\*\* infrastructure/u)
    assert.match(calls, /plan job: failure/u)
    assert.match(calls, /shard jobs did not run \(skipped\)/u)
    assert.doesNotMatch(calls, /shard 1\/1 \(failed\)/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('command gates classify by structured exit code, signal, and cancellation', () => {
  const dir = tempDir()
  try {
    const runDir = join(dir, 'run')
    writeCompleteShards(runDir, 1)
    const { log } = fakeGh(dir)
    issueCommand({
      environment: issueEnv(dir, runDir, {
        SHARD_RESULT: 'success',
        MERGE_EXIT: '0',
        FLOORS_OUTCOME: 'failure',
        FLOORS_EXIT: '1',
        FLOORS_SIGNAL: 'SIGKILL',
        STEP_OUTCOMES: JSON.stringify({ floors: { outcome: 'failure' } }),
      }),
    })
    let calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Failure class:\*\* gate fault/u)

    writeFileSync(log, '')
    issueCommand({
      environment: issueEnv(dir, runDir, {
        SHARD_RESULT: 'success',
        MERGE_EXIT: '2',
        STEP_OUTCOMES: JSON.stringify({ merge: { outcome: 'failure' } }),
      }),
    })
    calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Failure class:\*\* gate fault/u)

    writeFileSync(log, '')
    issueCommand({
      environment: issueEnv(dir, runDir, {
        SHARD_RESULT: 'success',
        MERGE_EXIT: '0',
        DRIFT_OUTCOME: 'cancelled',
        STEP_OUTCOMES: JSON.stringify({ drift: { outcome: 'cancelled' } }),
      }),
    })
    calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Failure class:\*\* infrastructure/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the mutation issue reports missing or unparseable merged and shard ledgers', () => {
  const dir = tempDir()
  try {
    const cases = [
      ['merged missing', (runDir) => rmSync(join(runDir, 'merged.json')), /ledger missing: merged ledger missing/u],
      ['merged invalid', (runDir) => writeFileSync(join(runDir, 'merged.json'), '{bad'), /ledger unparseable: merged ledger unparseable/u],
      ['shard unreadable', (runDir) => writeFileSync(join(runDir, 'shard-1.json'), '{bad'), /shard 1\/1 \(failed\): shard 1\/1: shard-1\.json is unreadable/u],
    ]
    for (const [label, corrupt, expected] of cases) {
      const caseDir = join(dir, label.replaceAll(' ', '-'))
      mkdirSync(caseDir)
      const runDir = join(caseDir, 'run')
      writeCompleteShards(runDir, 1)
      corrupt(runDir)
      const { log } = fakeGh(caseDir)
      issueCommand({ environment: issueEnv(caseDir, runDir, { SHARD_RESULT: 'success' }) })
      const calls = readFileSync(log, 'utf8')
      assert.match(calls, expected, label)
      assert.match(calls, /\*\*Failure class:\*\* gate fault/u, label)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the mutation issue writes a diagnostic body when the run drop is missing', () => {
  const dir = tempDir()
  try {
    const { log } = fakeGh(dir)
    issueCommand({
      environment: {
        ...issueEnv(dir, join(dir, 'missing-run'), { SHARDS: '6', SHARD_RESULT: undefined }),
        STEP_OUTCOMES: JSON.stringify({ install: { outcome: 'success' } }),
      },
    })
    const calls = readFileSync(log, 'utf8')
    assert.match(calls, /\*\*Result:\*\* ❌ failed — 0 step\(s\) failed, 0 gate\(s\) failed/u)
    assert.match(calls, /\*\*Failure class:\*\* gate fault/u)
    assert.match(calls, /ledger missing: run drop .*missing-run is missing/u)
    assert.match(calls, /Step results: .*Install dependencies=success/u)
    assert.match(calls, /### Reproduce/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('issueCommand surfaces gh failures instead of hiding them', () => {
  const dir = tempDir()
  try {
    const { log, env: ghEnv } = fakeGh(dir)
    assert.throws(
      () => issueCommand({
        environment: {
          ...ghEnv,
          FAKE_GH_FAIL: 'issue create',
          RUNNER_TEMP: dir,
          RUN_DIR: join(dir, 'run'),
          GITHUB_SHA: 'd'.repeat(40),
          RUN_URL: 'https://github.com/owner/repo/actions/runs/6',
          STEP_OUTCOMES: JSON.stringify({ bootstrap: { outcome: 'failure' } }),
        },
      }),
      /gh issue failed: boom/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runShardCommand streams a large log to disk, keeps a bounded tail, and records the failure line', async () => {
  const dir = tempDir()
  try {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const npm = join(bin, 'npm')
    writeFileSync(npm, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'i=0',
      'while [ "$i" -lt 4000 ]; do echo "line $i"; i=$((i + 1)); done',
      'echo "FAIL test:mutation: boom" >&2',
      'exit 1',
      '',
    ].join('\n'))
    chmodSync(npm, 0o755)
    const home = join(dir, 'home')
    const output = join(dir, 'github-output')
    writeFileSync(output, '')
    const environment = {
      PATH: `${bin}${process.env.PATH === undefined ? '' : `:${process.env.PATH}`}`,
      HOME: home,
      GITHUB_RUN_ID: '15',
      GITHUB_OUTPUT: output,
      GITHUB_SHA: 'f'.repeat(40),
      RUNNER_NAME: 'macbook-mutation',
      SHARDS: '6',
      GITHUB_ACTIONS: 'false',
    }
    const runDir = join(home, '.cache/dsh-cowork/mutation/nightly/15')
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'plan.json'), '{"shards":[]}\n')
    const code = await runShardCommand({
      environment,
      home,
      shard: 1,
      planDelivery: 'success',
      deadline: '2026-01-02T05:45:00.000Z',
      cwd: dir,
    })
    assert.equal(code, 1)
    const meta = JSON.parse(readFileSync(join(runDir, 'meta-1.json'), 'utf8'))
    assert.equal(meta.reason, 'FAIL test:mutation: boom')
    const log = readFileSync(join(runDir, 'shard-1.log'), 'utf8')
    assert.ok(log.includes('line 3999'), 'the full shard log stays on disk')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
