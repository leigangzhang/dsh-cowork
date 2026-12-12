import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Guards for the two-machine mutation nightly workflow.
 *
 * The workflow runs repository code on the maintainer's two machines, so its
 * trigger set, job placement, and the single writer of the baseline branch are
 * security and correctness contracts, not style. The heavy-nightly schedule is
 * pinned here too: the mutation window is the one slot where the machines must
 * stay free.
 */

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (rel) => readFileSync(resolve(root, rel), 'utf8')

/** The lines of one top-level job block. */
function jobBlock(source, job) {
  const lines = source.split('\n')
  const start = lines.findIndex((line) => line === `  ${job}:`)
  assert.notEqual(start, -1, `workflow has no ${job} job`)
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z-]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

/** The lines of the `on:` block. */
function triggerBlock(source) {
  const lines = source.split('\n')
  const start = lines.indexOf('on:')
  assert.notEqual(start, -1, 'workflow has no on: block')
  const end = lines.findIndex((line, index) => index > start && /^[a-z]+:$/u.test(line))
  return lines.slice(start, end === -1 ? lines.length : end).join('\n')
}

/** Step names in workflow order. */
function stepNames(source) {
  return [...source.matchAll(/^      - name: (.+)$/gmu)].map((match) => match[1].trim())
}

/** Assert one ordered subsequence of step names. */
function assertOrder(names, expected) {
  const indices = expected.map((name) => {
    const index = names.indexOf(name)
    assert.notEqual(index, -1, `workflow has no step: ${name}`)
    return index
  })
  assert.deepEqual([...indices].sort((left, right) => left - right), indices, `step order is not ${expected.join(' -> ')}`)
}

/** Parse one UTC cron `M H * * *` into minutes after midnight. */
function cronMinutes(expression) {
  const match = /^(\d{1,2}) (\d{1,2}) \* \* \*$/u.exec(expression.trim())
  assert.notEqual(match, null, `not a daily UTC cron: ${expression}`)
  return Number(match[2]) * 60 + Number(match[1])
}

const workflow = read('.github/workflows/mutation-nightly.yml')

test('the mutation nightly is triggered only by schedule and workflow_dispatch', () => {
  const triggers = triggerBlock(workflow)
  assert.match(triggers, /^  schedule:$/mu)
  assert.match(triggers, /- cron: '5 10 \* \* \*'/u)
  assert.match(triggers, /^  workflow_dispatch:$/mu)
  for (const forbidden of ['pull_request', 'pull_request_target', 'workflow_run', 'push:', 'repository_dispatch']) {
    assert.ok(!triggers.includes(forbidden), `a self-hosted workflow must not react to ${forbidden}`)
  }
  assert.ok(!/^\s+- uses:/mu.test(workflow), 'the runner clones with git; no action download runs on the self-hosted machines')
})

test('plan and collect stay on mac-mini and the shards fan out on both machines', () => {
  const plan = jobBlock(workflow, 'plan')
  assert.match(plan, /runs-on: \[self-hosted, mutation, heavy\]/u)
  assert.ok(plan.includes('deadline: ${{ steps.deadline.outputs.deadline }}'), 'the plan job publishes the night deadline')
  // One absolute deadline for the night, computed where the plan is built.
  assert.ok(plan.includes('setHours(5, 45, 0, 0)'), 'the plan fixes the next local 05:45')
  const shards = jobBlock(workflow, 'shards')
  assert.match(shards, /runs-on: \[self-hosted, mutation\]/u)
  assert.match(shards, /needs: plan/u)
  assert.match(shards, /max-parallel: 2/u)
  const collect = jobBlock(workflow, 'collect')
  assert.match(collect, /runs-on: \[self-hosted, mutation, heavy\]/u)
  assert.match(collect, /if: always\(\)/u)
  assert.match(collect, /needs: \[plan, shards\]/u)
})

test('the matrix splits the sweep into six slices with the two-machine fan-out', () => {
  const shards = jobBlock(workflow, 'shards')
  const matrix = /matrix:\n\s+shard: \[([^\]]+)\]/u.exec(shards)
  assert.notEqual(matrix, null, 'the shards job declares a shard matrix')
  const slices = matrix[1].split(',').map((value) => value.trim())
  assert.deepEqual(slices, ['1', '2', '3', '4', '5', '6'])
  assert.match(shards, /--shard "\$\{\{ matrix\.shard \}\}\/\$SHARDS"/u)
  assert.match(shards, /--no-cache-read/u, 'a nightly slice is a cold run')
  assert.match(shards, /--deadline-at "\$\{\{ needs\.plan\.outputs\.deadline \}\}"/u)
  assert.equal((shards.match(/continue-on-error: true/gu) ?? []).length, 1, 'only the mutation run tolerates a non-zero exit')
  assert.match(shards, /if: steps\.run\.outcome == 'failure'/u, 'a crashed slice still fails the job')
})

test('the peer staging step reports its own outcome and prunes the peer run drops', () => {
  const plan = jobBlock(workflow, 'plan')
  assert.match(plan, /- name: Stage the worktree on the peer\n        id: peer\n/u, 'the peer step carries an id so the summary can name its outcome')
  assert.ok(plan.includes('steps.peer.outcome'), 'the summary reports the peer staging outcome, not the local stage')
  assert.ok(!plan.includes('steps.stage.conclusion'), 'the local stage conclusion is not the peer staging outcome')
  assert.match(plan, /find \.cache\/dsh-cowork\/mutation\/nightly -mindepth 1 -maxdepth 1 -type d -mtime \+30/u, 'the peer keeps the same 30-day window')
})

test('a green night leaves no failure marker, so it files no issue and fails nothing', () => {
  // The summary step truncates the marker file on every run; both consumers
  // must test its size, not its existence, or every green night would open an
  // issue and fail itself.
  assert.ok(!workflow.includes('-f "$RUNNER_TEMP/nightly-failures.txt"'), 'existence is true on a green night')
  assert.equal((workflow.match(/-s "\$RUNNER_TEMP\/nightly-failures\.txt"/gu) ?? []).length, 2, 'the issue step and the final step both test size')
})

test('a failing floors step fails the night and the envHash check cannot be skipped', () => {
  const collect = jobBlock(workflow, 'collect')
  assert.match(collect, /FLOORS_OUTCOME/u, 'the floors outcome is declared and consumed')
  assert.match(collect, /fail "floors: \$\{FLOORS_OUTCOME/u, 'a failed floors step is part of the night verdict')
  assert.match(collect, /if \[ "\$\{MERGE_EXIT:-1\}" = "0" \]; then\n            if \[ ! -s "\$run_dir\/drift\.json" \]/u, 'the cache check is gated on a successful merge')
  assert.match(collect, /no drift report \(\$\{DRIFT_OUTCOME:-unknown\}\)/u, 'a missing report names the drift step outcome')
})

test('the run worktree is staged from the local checkout over the LAN, never fetched from GitHub', () => {
  const plan = jobBlock(workflow, 'plan')
  assert.match(plan, /LOCAL_REPO/u, 'plan reads the local checkout named by repo_path')
  assert.ok(plan.includes('git clone --no-hardlinks --quiet "$LOCAL_REPO" "$stage"'), 'the stage is a local clone')
  assert.ok(plan.includes('cat-file -e "$GITHUB_SHA^{commit}"'), 'the fetch is skipped when the commit is already local')
  assert.ok(plan.includes('rsync -a --delete'), 'the worktree reaches macbook over rsync/SSH')
  assert.ok(plan.includes('"$PEER_HOST:.cache/dsh-cowork/mutation/repo/"'), 'the peer stage lives beside the cache')
  assert.ok(!/git clone [^\n]*github\.com/u.test(workflow), 'no job clones the repository from GitHub')
  for (const job of ['shards', 'collect']) {
    assert.match(jobBlock(workflow, job), /Copy the staged worktree into this job/u)
    assert.match(jobBlock(workflow, job), /the run worktree (?:did not reach|is missing)/u)
  }
})

test('a slice needs the plan the plan job delivers over SSH', () => {
  const plan = jobBlock(workflow, 'plan')
  assert.ok(plan.includes('scp -q'), 'the plan reaches macbook over SSH')
  assert.ok(plan.includes('plan.json'), 'the delivered file is the shard plan')
  assert.match(plan, /--shards "\$SHARDS"/u)
  const shards = jobBlock(workflow, 'shards')
  assert.match(shards, /plan="\$run_dir\/plan\.json"/u)
  assert.match(shards, /the shard plan did not reach this runner/u)
})

test('only collect writes the baseline branch, and it reports before failing', () => {
  for (const other of ['heavy.yml', 'heavy-nightly.yml', 'ci.yml', 'pre-merge.yml']) {
    assert.ok(!read(`.github/workflows/${other}`).includes('baseline/mutation'), `${other} must not write the baseline branch`)
  }
  const collect = jobBlock(workflow, 'collect')
  assert.match(collect, /contents: write/u, 'pushing the orphan branch needs a write token')
  assert.match(collect, /publish-mutation-baseline\.mjs/u)
  assert.match(collect, /mutation:cache -- sync/u)
  assert.match(collect, /npm run test:mutation -- merge/u)
  assert.match(collect, /mutation-cache\.mjs verify/u)
  assert.match(collect, /gh issue create/u)
  assert.match(collect, /gh issue close/u)
  const names = stepNames(collect)
  assertOrder(names, [
    'Sync the peer cache after the run',
    'Merge the shard ledgers and check the floors',
    'Compare the merged ledger with the committed floors',
    'Compare the cold ledger with the pre-run cache',
    'Publish the cache to the baseline branch',
    'Open, update, or close the mutation-nightly issue',
    'Fail the run when the night is not green',
  ])
  const publish = collect.indexOf('- name: Publish the cache to the baseline branch')
  const issue = collect.indexOf('- name: Open, update, or close the mutation-nightly issue')
  assert.ok(publish < issue, 'the issue body is composed before the run fails')
  assert.equal((workflow.match(/contents: write/gu) ?? []).length, 1, 'only collect may write contents')
})

test('heavy-nightly no longer overlaps the local 02:00-06:00 mutation window', () => {
  const source = read('.github/workflows/heavy-nightly.yml')
  const cron = /- cron: '([^']+)'/u.exec(source)
  assert.notEqual(cron, null)
  const start = cronMinutes(cron[1])
  const timeout = Number(/timeout-minutes: (\d+)/u.exec(source)[1])
  // 02:00-06:00 local spans 09:00-14:00 UTC in the widest PST/PDT reading.
  const windowStart = 9 * 60
  const windowEnd = 14 * 60
  const end = start + timeout
  assert.ok(start >= windowEnd || end <= windowStart, `heavy-nightly ${cron[1]} (+${String(timeout)} min) overlaps the mutation window`)
  assert.notEqual(start, 10 * 60 + 5, 'the two nightlies must not start together')
  assert.ok(!source.split('on:')[0].includes('mutation-full'), 'the heavy nightly comment does not claim the mutation sweep')
  const heavyJob = jobBlock(source, 'heavy-nightly')
  assert.ok(!heavyJob.includes('test:mutation') && !heavyJob.includes('mutation-full'), 'the heavy nightly job runs no mutation gate')
})
